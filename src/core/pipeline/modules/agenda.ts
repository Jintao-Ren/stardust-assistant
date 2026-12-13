import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Tool } from '../../tools';
import { agendaTools, formatAgenda, rangeOf } from '../../tools/agenda';
import type { Agenda, CalendarHelper } from '../../calendar/helper';
import { announceText, BRIEFING_PROMPT, dayKey, dueItems, shouldBrief, type DueItem } from '../../calendar/scheduler';
import type { SessionHost, SessionModule } from '../host';

/** 她提醒完给用户留的回应时间（“推迟十分钟”“做完了”） */
const ANNOUNCE_FOLLOWUP_MS = 40_000;

/** 日程：写进系统「提醒事项」「日历」的工具、到点出声提醒、每日简报 */
export class AgendaModule implements SessionModule {
  private timer?: ReturnType<typeof setInterval>;
  private cache?: { at: number; data: Agenda };
  private access?: { at: number; events: boolean; reminders: boolean };
  private ticking = false;
  /** 已经说过的提醒（键 → 说的时间），存盘防止重启后重复说 */
  private announced = new Map<string, number>();
  private lastAnnounced?: { at: number; items: DueItem[] };
  private briefDay?: string;
  private lastBriefWhy = '';

  /** canSpeak：此刻能不能插嘴（没在说话、思考、执行，没在注册声纹……） */
  constructor(private host: SessionHost, private cal: CalendarHelper, private canSpeak: () => boolean) {
    this.load();
    const every = host.opts.agendaTickMs ?? 20_000;
    if (every > 0) { this.timer = setInterval(() => void this.tick(), every); this.timer.unref?.(); }
  }

  tools(): Tool[] {
    return agendaTools(this.cal, { onChange: () => { this.cache = undefined; } });
  }

  status() {
    const ann = this.lastAnnounced;
    if (ann && Date.now() - ann.at < 15 * 60_000) return `你刚刚提醒过用户：${ann.items.map((i) => `${i.title}〔id:${i.id}〕`).join('、')}（用户说推迟、做完了、改时间，就用 update_reminder）`;
    return undefined;
  }

  dispose() { clearInterval(this.timer); }

  private load() {
    try {
      const f = this.host.stateFile('announced.json');
      if (f && existsSync(f)) this.announced = new Map(Object.entries(JSON.parse(readFileSync(f, 'utf8'))));
      const b = this.host.stateFile('briefing.json');
      if (b && existsSync(b)) this.briefDay = JSON.parse(readFileSync(b, 'utf8')).day;
    } catch { /* 坏了就重来 */ }
  }

  private save() {
    const f = this.host.stateFile('announced.json'), b = this.host.stateFile('briefing.json');
    if (!f || !b) return;
    try {
      mkdirSync(path.dirname(f), { recursive: true });
      const cutoff = Date.now() - 3 * 86_400_000;
      for (const [k, t] of this.announced) if (t < cutoff) this.announced.delete(k);
      writeFileSync(f, JSON.stringify(Object.fromEntries(this.announced)));
      writeFileSync(b, JSON.stringify({ day: this.briefDay }));
    } catch (e) { console.error('[agenda]', (e as Error).message); }
  }

  /** 已授权的部分（只查状态，不会弹授权框；后台检查绝不主动弹窗）。10 分钟缓存 */
  private async calendarAccess() {
    if (this.access && Date.now() - this.access.at < 10 * 60_000) return this.access;
    const st = await this.cal.status();
    this.access = { at: Date.now(), events: st.events === 'full', reminders: st.reminders === 'full' };
    if (!this.access.events && !this.access.reminders) console.log(`[agenda] 日程助手还没有授权（日历：${st.events}，提醒事项：${st.reminders}），跳过到点提醒和简报`);
    return this.access;
  }

  /** 定时检查：到点的提醒先说，没有再看要不要做每日简报 */
  async tick() {
    if (this.ticking || !this.cal.available) return;
    this.ticking = true;
    try {
      const acc = await this.calendarAccess();
      if (!acc.events && !acc.reminders) return;
      const now = Date.now();
      const fetch = () => this.cal.agenda(new Date(now - 3_600_000), new Date(now + 3_600_000), { events: acc.events, reminders: acc.reminders });
      if (!this.cache || now - this.cache.at > 5 * 60_000) this.cache = { at: now, data: await fetch() };
      const pending = () => dueItems(this.cache!.data, Date.now(), new Set(this.announced.keys()), this.host.cfg.reminders);
      if (pending().length && this.canAnnounce()) {
        this.cache = { at: Date.now(), data: await fetch() }; // 说之前再核对一次（可能刚在手机上完成了）
        const items = pending();
        if (items.length && this.canAnnounce()) { this.announce(items); return; }
      }
      await this.briefingTick();
    } catch (e) {
      console.error('[agenda]', (e as Error).message);
    } finally {
      this.ticking = false;
    }
  }

  /** 关了“到点出声提醒”、开着免打扰，或正在说话 / 思考 / 执行时不插嘴（系统通知照常弹出），等下一次检查 */
  private canAnnounce() {
    const sw = this.host.switches;
    return sw.get('reminderVoice') && !sw.get('dnd') && this.canSpeak();
  }

  private announce(items: DueItem[]) {
    const host = this.host, now = Date.now();
    for (const i of items) this.announced.set(i.key, now);
    this.save();
    this.lastAnnounced = { at: now, items };
    const text = announceText(items, now);
    console.log(`[agenda] 提醒：${text}`);
    if (host.micMode !== 'off') {
      void host.start();
      host.setFollowup(ANNOUNCE_FOLLOWUP_MS); // 给用户时间回应“推迟 / 做完了”
    }
    host.narrate(text);
    host.armFollowup();
  }

  private async briefingTick() {
    const host = this.host;
    const d = shouldBrief({
      now: new Date(), lastDay: this.briefDay, idleSec: host.opts.idleSeconds?.(),
      busy: host.isActive || host.busy || host.state !== 'idle', dnd: host.switches.get('dnd'), micOff: host.micMode === 'off',
    }, { ...host.cfg.briefing, enabled: host.switches.get('briefing') });
    if (d.why !== this.lastBriefWhy) { this.lastBriefWhy = d.why; console.log(`[briefing] ${d.why}`); }
    if (d.fire) await this.briefingNow();
  }

  /** 今日简报：读今天的日程、到期 / 逾期 / 没日期的待办，由当前角色说一段（快捷键 ⌥⇧B 可以随时试） */
  async briefingNow() {
    const host = this.host;
    if (host.busy) return;
    const now = new Date();
    this.briefDay = dayKey(now);
    this.save();
    let agenda = '';
    try {
      this.access = undefined;
      const acc = await this.calendarAccess();
      if (!acc.events && !acc.reminders) agenda = '（还没有获得日历和提醒事项的访问权限，看不到今天的安排。简短告诉用户：在系统设置 → 隐私与安全性 里给“艾薇日程助手”打开日历和提醒事项，或者跟你说一句“看看今天的安排”来触发授权。）';
      else {
        const r = rangeOf('today', undefined, now);
        agenda = formatAgenda(await this.cal.agenda(r.from, r.to, { overdue: acc.reminders, undated: acc.reminders, events: acc.events, reminders: acc.reminders }), now, '今天');
      }
    } catch (e) {
      agenda = `（读取今天的安排失败：${(e as Error).message}。如实简短告诉用户。）`;
    }
    console.log(`[briefing] 开始：${agenda.split('\n')[0]}`);
    await host.runInternalTurn(BRIEFING_PROMPT, { context: `今天的安排：\n${agenda}`, hold: false, countProactive: false });
  }
}
