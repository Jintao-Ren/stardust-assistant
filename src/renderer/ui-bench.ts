import type { AssistantState, AvatarStyle, Capabilities, Entry, LogEntry, MemoryRow, MicInfo, PersonaView, VoiceprintView, ProviderInfo, ToolStatus } from '../shared/types';
import { characterOf } from '../shared/characters';
import type { Ctx } from './bus';
import { icon, toolIcon } from './icons';
import { micHint, paintMicButton } from './mic-ui';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const STATUS: Record<ToolStatus, string> = { waiting: '等待确认', running: '运行中', done: '完成', error: '失败', denied: '已拒绝' };
const RISK: Record<string, string> = { safe: '', confirm: '需确认', danger: '高风险' };
const QUIET_AFTER_MS = 10_000;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

/**
 * 工作台：舞台 + 字幕。没有框，没有卡片。
 * - 中央：数字生命
 * - 下方：你说的（小、灰）、她说的（大、细），最近一次工具调用只留一行轻提示
 * - 需要确认：一张安静的底部面板替换字幕
 * - 右上角细线图标：聊天记录抽屉、收起为助手
 */
export function initBench(ctx: Ctx) {
  const { api } = ctx;
  let name = ctx.settings.name;
  const list: Entry[] = [];
  let state: AssistantState = 'idle';
  let activity = '';
  let quietTimer: ReturnType<typeof setTimeout> | undefined;

  // ---------- 状态行 ----------
  const WORDS: Record<AssistantState, string> = { idle: '待命', listening: '聆听中', thinking: '思考中', speaking: '说话中', acting: '执行中' };

  let mic: MicInfo = ctx.mic();
  let watching = false;
  /** 陪伴窗口：正在见面 / 道别了（窗口还开着） */
  let meeting = ctx.settings.meeting;
  function paintState() {
    const waiting = !!waitingTool();
    const parted = meeting.companion && !meeting.on;
    const word = waiting ? '等待确认' : parted ? '下次见' : mic.active ? WORDS[state] : mic.mode === 'off' ? '已静音' : '待命';
    $('b-status-text').textContent = `${name} · ${word}${watching ? ' · 在看你的屏幕' : ''}`;
    $('b-dot').dataset.s = waiting ? 'waiting' : mic.active ? state : mic.mode === 'off' || parted ? 'off' : 'standby';
    paintMicButton($('b-mic'), mic);
    $('b-hint').textContent = parted ? `她先去休息了 · 点她${mic.wakeWord ? `，或者说“${mic.wakeWord}”` : ''}再聊一会儿` : mic.active ? '' : micHint(mic);
  }
  ctx.on('mic', (m) => { mic = m; paintState(); wake(); });
  ctx.on('watching', (on) => { watching = on; paintState(); });
  ctx.on('meeting', (m) => { meeting = m; paintState(); wake(); });

  /** 字幕过一会儿就淡下去，不抢画面 */
  function wake() {
    $('b-cap').classList.remove('quiet');
    clearTimeout(quietTimer);
    quietTimer = setTimeout(() => { if (state === 'idle' || state === 'listening') $('b-cap').classList.add('quiet'); }, QUIET_AFTER_MS);
  }

  ctx.on('state', (s) => { state = s; paintState(); wake(); });
  ctx.on('activity', (t) => { activity = t; paintTrace(); });

  // ---------- 字幕 ----------
  const lastUserIdx = () => { for (let i = list.length - 1; i >= 0; i--) if (list[i].kind === 'user' && !list[i].partial) return i; return -1; };

  // 陪伴窗口：字幕只管这次打开以后的，而且她只显示最新一句（每次打开她都打个招呼，不清的话会一句句叠上去）
  const companion = document.body.dataset.companion === '1';
  const openedAt = Date.now();
  function paintCaptions() {
    const live = list.find((e) => e.id === 'live');
    const ui = lastUserIdx();
    const u = $('cap-u');
    const fresh = (e: Entry) => !companion || (e.at ?? 0) >= openedAt;
    u.textContent = live?.text ?? (ui >= 0 && fresh(list[ui]) ? list[ui].text ?? '' : '');
    u.classList.toggle('live', !!live);
    const said = list.slice(ui + 1).filter((e) => e.kind === 'assistant' && fresh(e));
    const reply = (companion ? said.slice(-1) : said).map((e) => e.text ?? '').join(' ');
    if (reply || ui < 0 || companion) $('cap-a-t').textContent = reply;
  }

  // ---------- 工具轻提示 / 确认面板 ----------
  const waitingTool = () => list.slice(lastUserIdx() + 1).find((e) => e.kind === 'tool' && e.tool?.status === 'waiting');

  function paintTrace() {
    const tools = list.slice(lastUserIdx() + 1).filter((e) => e.kind === 'tool' && e.tool);
    const t = $('cap-t');
    if (!tools.length) { t.replaceChildren(); return; }
    const running = tools.find((e) => e.tool!.status === 'running');
    const last = tools[tools.length - 1].tool!;
    const parts: (Node | string)[] = [];
    if (running) parts.push(el('span', 'spin'));
    else { const i = el('span'); i.innerHTML = toolIcon(last.name, 14); parts.push(i); }
    const text = tools.length === 1
      ? `${last.title}${last.ms !== undefined && last.status === 'done' ? ` · ${last.ms}ms` : last.status === 'error' ? ' · 失败' : last.status === 'denied' ? ' · 已拒绝' : ''}`
      : `${tools.length} 个工具 · ${tools.filter((e) => e.tool!.status === 'done').length} 个完成`;
    parts.push(activity && running ? activity : text);
    t.replaceChildren(...parts.map((p) => (typeof p === 'string' ? document.createTextNode(p) : p)));
    t.title = '查看明细';
  }

  function paintSheet() {
    const w = waitingTool();
    const bench = $('bench');
    if (!w?.tool) { delete bench.dataset.confirm; return; }
    bench.dataset.confirm = '1';
    $('sheet-q').textContent = w.tool.confirmQ ?? `要执行：${w.tool.title}，可以吗？`;
    $('sheet-d').textContent = (w.tool.confirmText ?? '').split('\n').slice(0, 4).join('\n');
    const id = w.tool.confirmId;
    $('sheet-yes').onclick = () => id && api.confirmReply(id, true);
    $('sheet-no').onclick = () => id && api.confirmReply(id, false);
  }

  // ---------- 聊天记录抽屉 ----------
  const timeline = $('b-timeline');
  const nodes = new Map<string, HTMLElement>();

  const hhmm = (t: number) => { const d = new Date(t); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
  const dayKey = (t: number) => new Date(t).toDateString();
  const dayLabel = (t: number) => {
    const d = new Date(t), today = new Date(), yest = new Date(today.getTime() - 86_400_000);
    if (d.toDateString() === today.toDateString()) return '今天';
    if (d.toDateString() === yest.toDateString()) return '昨天';
    return `${d.getFullYear() === today.getFullYear() ? '' : `${d.getFullYear()}年`}${d.getMonth() + 1}月${d.getDate()}日 ${'周日周一周二周三周四周五周六'.slice(d.getDay() * 2, d.getDay() * 2 + 2)}`;
  };

  function renderRow(e: Entry): HTMLElement {
    if (e.kind === 'tool' && e.tool) {
      const t = e.tool;
      const row = el('div', 'row tool');
      row.dataset.status = t.status;
      const head = el('button', 'trow');
      const ic = el('span'); ic.innerHTML = toolIcon(t.name, 15);
      const st = t.ms !== undefined && t.status !== 'waiting' ? `${STATUS[t.status]} · ${t.ms}ms` : STATUS[t.status];
      head.append(ic, el('span', 'ttl', t.title), el('span', 'st', [hhmm(e.at), RISK[t.risk], st].filter(Boolean).join(' · ')));
      const detail = el('div', 'tdetail');
      if (t.args) detail.append(el('pre', '', `参数\n${t.args}`));
      if (t.result) detail.append(el('pre', '', `结果\n${t.result}`));
      if (t.status === 'waiting' && t.confirmId) {
        const id = t.confirmId;
        const acts = el('div', 'acts');
        const no = el('button', 'tbtn', '拒绝'), yes = el('button', 'pill', '允许');
        no.onclick = () => api.confirmReply(id, false);
        yes.onclick = () => api.confirmReply(id, true);
        acts.append(no, yes);
        detail.append(el('pre', '', t.confirmText ?? ''), acts);
        row.classList.add('open');
      }
      head.onclick = () => row.classList.toggle('open');
      row.append(head, detail);
      return row;
    }
    const row = el('div', `row ${e.kind}${e.partial ? ' partial' : ''}`);
    if (e.kind !== 'error') row.append(el('div', 'who', `${e.kind === 'user' ? '你' : name.toUpperCase()}${e.partial ? '' : ` · ${hhmm(e.at)}`}`));
    row.append(el('div', 't', e.text ?? ''));
    return row;
  }

  function paintRow(e: Entry) {
    const nearBottom = timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight < 90;
    const old = nodes.get(e.id);
    const fresh = renderRow(e);
    if (old) {
      if (old.classList.contains('open')) fresh.classList.add('open'); // 保留用户展开的明细
      old.replaceWith(fresh);
    } else {
      if (e.id !== 'live') {
        // 跨天了就先放一条日期分隔
        const prev = [...timeline.children].reverse().find((c) => (c as HTMLElement).dataset.day) as HTMLElement | undefined;
        if (!prev || prev.dataset.day !== dayKey(e.at)) { const sep = el('div', 'day', dayLabel(e.at)); sep.dataset.day = dayKey(e.at); timeline.append(sep); }
        fresh.dataset.day = dayKey(e.at);
      }
      timeline.append(fresh);
    }
    nodes.set(e.id, fresh);
    const live = nodes.get('live');
    if (live && e.id !== 'live') timeline.append(live); // 实时识别的内容始终在最后
    if (nearBottom || e.kind === 'user') timeline.scrollTop = timeline.scrollHeight;
  }

  function refresh() { paintCaptions(); paintTrace(); paintSheet(); paintState(); wake(); }

  function upsert(e: Entry) {
    const i = list.findIndex((x) => x.id === e.id);
    if (i >= 0) list[i] = e; else list.push(e);
    paintRow(e);
    refresh();
  }

  ctx.on('entry', upsert);
  ctx.on('entry-remove', (id) => {
    const i = list.findIndex((x) => x.id === id);
    if (i >= 0) list.splice(i, 1);
    nodes.get(id)?.remove();
    nodes.delete(id);
    for (const sep of [...timeline.querySelectorAll('.day')]) if (!sep.nextElementSibling || sep.nextElementSibling.classList.contains('day')) sep.remove(); // 日期下面没有记录了
    refresh();
  });
  void api.snapshot().then((all) => all.forEach(upsert));

  // ---------- 能力：功能开关、工具（中文名、按分组、可开关）与权限 ----------
  const toggle = (on: boolean, onChange: (on: boolean) => void, locked = false) => {
    const sw = el('label', `toggle${locked ? ' locked' : ''}`);
    const box = el('input');
    box.type = 'checkbox';
    box.checked = on;
    box.disabled = locked;
    box.addEventListener('change', () => onChange(box.checked));
    sw.append(box, el('span'));
    return sw;
  };
  function paintCapabilities(c: Capabilities) {
    const sws = $('b-switches');
    sws.replaceChildren(...c.switches.map((s) => {
      const li = el('li');
      const lbl = el('span', 'lbl');
      lbl.append(el('b', '', s.label), el('small', '', s.hint));
      li.append(lbl, toggle(s.on, (on) => api.setSwitch(s.key, on)));
      return li;
    }));
    const vp = c.switches.find((s) => s.key === 'voiceprint');
    $('vp-switch').replaceChildren(...(vp ? [toggle(vp.on, (on) => api.setSwitch('voiceprint', on))] : []));
    const box = $('b-tools');
    box.replaceChildren();
    let ul: HTMLUListElement | undefined, group = '';
    for (const t of c.tools) {
      if (t.group !== group || !ul) { group = t.group; box.append(el('h5', '', group)); ul = el('ul'); box.append(ul); }
      const li = el('li', `${t.risk}${t.enabled ? '' : ' off'}`);
      const ic = el('span'); ic.innerHTML = toolIcon(t.name, 15);
      li.append(ic, el('span', '', t.label), el('span', 'en', t.name), el('span', 'r', t.enabled ? RISK[t.risk] : '已关闭'));
      li.append(t.locked ? el('span', 'tag-locked', '必需') : toggle(t.enabled, (on) => api.setToolEnabled(t.name, on)));
      li.title = t.description;
      ul.append(li);
    }
  }
  paintCapabilities(ctx.settings);
  ctx.on('capabilities', paintCapabilities);
  $('b-roots').textContent = `可读取  ${ctx.settings.readRoots.join('、') || '—'}\n可修改  ${ctx.settings.writeRoots.join('、') || '—'}`;

  // ---------- 抽屉开关 ----------
  // ---------- 接口与余额：谁家的、怎么计费、余额多少、什么时候该充 ----------
  const provBox = $('providers');
  const money = (cur: string, v: string) => `${cur === 'CNY' ? '¥' : cur === 'USD' ? '$' : `${cur} `}${v}`;
  const provOpen = new Set<string>(); // 展开着的卡片，刷新后保持
  async function paintProviders(force = false) {
    let list: ProviderInfo[];
    try { list = await api.providers(force); } catch { return; }
    provBox.replaceChildren(...list.map((p) => {
      const card = el('div', `prov${p.active ? ' active' : ''}${provOpen.has(p.id) ? ' open' : ''}`);
      // 平时只有一行：名字、角色、余额；点开才看模型、计费和入口
      const head = el('button', 'ph');
      const left = el('span', 'pl');
      left.append(el('span', 'pn', p.name), el('span', `chip${p.active ? ' on' : ''}`, p.active ? `${p.role} · 正在用` : p.role));
      const right = el('span', `pr ${p.level && p.level !== 'ok' ? p.level : ''}`);
      const cny = p.balance?.amounts.find((a) => a.currency === 'CNY') ?? p.balance?.amounts[0];
      if (cny) right.append(el('span', 'money', money(cny.currency, cny.total)), ...(p.level === 'low' ? [el('small', '', '该充值了')] : p.level === 'empty' ? [el('small', '', '不能用了')] : []));
      else if (p.balance) right.append(el('span', '', '无余额'));
      else right.append(el('small', '', p.error ? '没查到' : '控制台查看'));
      head.append(left, right, el('span', 'chev'));
      head.onclick = () => { card.classList.toggle('open'); card.classList.contains('open') ? provOpen.add(p.id) : provOpen.delete(p.id); };

      const dl = el('dl');
      const row = (k: string, v: HTMLElement | string) => { const d = el('dd'); d.append(v); dl.append(el('dt', '', k), d); };
      row('模型', p.models);
      if (p.balance) {
        const b = el('div', p.level === 'ok' ? '' : p.level ?? '');
        for (const a of p.balance.amounts) b.append(el('div', '', `${money(a.currency, a.total)}（充值 ${a.toppedUp} · 赠送 ${a.granted}）`));
        if (p.checkedAt) b.append(el('div', 'sub', `更新于 ${new Date(p.checkedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}${p.error ? `；这次没刷新成功（${p.error}），显示的是上一次的` : ''}`));
        row('余额', b);
      } else row('余额', p.error ? `没查到：${p.error}` : p.balanceNote ?? '—');
      row('计费', p.billing);
      const acts = el('div', 'pa');
      for (const l of p.links) { const b = el('button', 'tbtn', l.label); b.title = l.url; b.onclick = () => api.openUrl(l.url); acts.append(b); }
      if (p.id === 'deepseek') { const r = el('button', 'tbtn', '刷新余额'); r.onclick = () => { r.textContent = '查询中…'; void paintProviders(true); }; acts.append(r); }
      const detail = el('div', 'pd');
      detail.append(dl, acts);
      card.append(head, detail);
      return card;
    }));
  }
  ctx.on('brain', () => void paintProviders());
  void paintProviders();

  // ---------- 人设：当前角色的提示词，可以看、可以改 ----------
  const personaBox = $<HTMLTextAreaElement>('persona-text');
  const personaWrap = $('persona-wrap');
  const personaSave = $<HTMLButtonElement>('persona-save'), personaReset = $<HTMLButtonElement>('persona-reset');
  let personaView: PersonaView | undefined;
  let personaEditing = false; // 平时只读，点“编辑”才能改
  const personaDirty = () => !!personaView && personaBox.value.trim() !== personaView.text.trim();
  const paintPersonaState = () => {
    if (!personaView) return;
    personaWrap.dataset.editing = personaEditing ? '1' : '';
    personaBox.readOnly = !personaEditing;
    $('persona-state').textContent = personaEditing ? (personaDirty() ? '有未保存的修改' : '编辑中') : personaView.customized ? '已自定义' : '默认设定';
    personaSave.disabled = !personaDirty();
    personaReset.disabled = !personaView.customized && personaBox.value.trim() === personaView.defaultText.trim();
  };
  async function paintPersona() {
    const v = await api.persona();
    if (!v) return;
    const keepEdits = personaEditing && personaView?.id === v.id && personaDirty(); // 切标签回来别冲掉没保存的修改
    if (personaView && personaView.id !== v.id) personaEditing = false; // 换了角色：回到只读
    personaView = v;
    if (!keepEdits) personaBox.value = v.text;
    paintPersonaState();
    paintRelation(v);
  }
  // 陪伴型角色（小雯）：关系和称呼
  const relSelect = $<HTMLSelectElement>('relation'), relCall = $<HTMLInputElement>('relation-call');
  function paintRelation(v: PersonaView) {
    $('relation-set').hidden = !v.relation;
    if (!v.relation) return;
    if (relSelect.options.length !== v.relation.options.length) { relSelect.innerHTML = ''; for (const o of v.relation.options) relSelect.add(new Option(o.label, o.id)); }
    relSelect.value = v.relation.id;
    if (document.activeElement !== relCall) relCall.value = v.relation.call;
  }
  const saveRelation = () => { api.setRelation({ id: relSelect.value, call: relCall.value.trim() }); setTimeout(() => void paintPersona(), 150); };
  relSelect.addEventListener('change', saveRelation);
  relCall.addEventListener('change', saveRelation);
  personaBox.addEventListener('input', paintPersonaState);
  $('persona-edit').addEventListener('click', () => { personaEditing = true; paintPersonaState(); personaBox.focus(); personaBox.setSelectionRange(0, 0); personaBox.scrollTop = 0; });
  $('persona-cancel').addEventListener('click', () => { personaEditing = false; if (personaView) personaBox.value = personaView.text; paintPersonaState(); });
  personaSave.addEventListener('click', () => { api.setPersona(personaBox.value); personaEditing = false; void paintPersona(); });
  personaReset.addEventListener('click', () => {
    if (!personaView?.customized) { personaBox.value = personaView?.defaultText ?? ''; paintPersonaState(); return; } // 本来就是默认：只是放弃当前的改动
    api.setPersona(null); personaEditing = false; void paintPersona();
  });
  ctx.on('character', () => void paintPersona());

  // ---- 声纹：已注册的人、注册进度、入口 ----
  const vpStart = $<HTMLButtonElement>('vp-start'), vpCancel = $<HTMLButtonElement>('vp-cancel'), vpName = $<HTMLInputElement>('vp-name');
  function paintVoiceprint(v: VoiceprintView) {
    const en = v.enrolling;
    $('vp-state').textContent = !v.available ? '没有声纹模型' : en ? `正在认识 ${en.name}…` : v.people.length ? `已注册 ${v.people.length} 人` : '还没人注册';
    const box = $('vp-people');
    if (!box.contains(document.activeElement)) { // 正在改名时别刷新掉输入框
      box.replaceChildren(...v.people.map((p) => {
        const row = el('div', 'vp-person');
        const nm = el('span', 'nm', p.name);
        nm.append(el('span', 'sub', `  ${p.samples} 个样本`));
        const rename = el('button', 'tbtn', '改名');
        rename.onclick = () => {
          const input = el('input'); input.value = p.name; input.maxLength = 12;
          const done = (save: boolean) => { if (save && input.value.trim() && input.value.trim() !== p.name) api.renameVoiceprint(p.id, input.value.trim()); refreshVoiceprint(); };
          input.onkeydown = (e) => { if (e.key === 'Enter') done(true); if (e.key === 'Escape') done(false); };
          input.onblur = () => done(true);
          nm.replaceWith(input); rename.remove(); input.focus(); input.select();
        };
        const redo = el('button', 'tbtn', '重录');
        redo.onclick = () => api.enrollVoiceprint(p.name);
        const del = el('button', 'tbtn', '删除');
        del.onclick = () => { if (confirm(`确定删掉她记住的${p.name}的声音吗？`)) api.removeVoiceprint(p.id); };
        row.append(nm, rename, redo, del);
        return row;
      }));
    }
    $('vp-steps').classList.toggle('on', !!en);
    if (en) {
      $('vp-prog').textContent = en.stage === 'prompts' ? `${en.name} · 第 ${en.index + 1} / ${en.total} 句 · 等她念完，再把下面这句话念出来` : `${en.name} · 最后一步 · 随便说一句话，我来试试认不认得`;
      $('vp-prompt').textContent = en.stage === 'prompts' ? en.prompt : '想说什么都行';
      $('vp-heard').textContent = en.heard ? `听到：${en.heard}` : '';
      $('vp-note').textContent = en.hint ?? '';
    }
    $('vp-result').textContent = en ? '' : v.available ? (v.result?.text ?? '') : '需要先运行 npm run setup:speaker 下载声纹模型。';
    vpStart.style.display = en ? 'none' : '';
    vpName.style.display = en ? 'none' : '';
    vpStart.disabled = !v.available;
    vpCancel.style.display = en ? '' : 'none';
  }
  const refreshVoiceprint = () => void api.voiceprint().then(paintVoiceprint);
  ctx.on('voiceprint', (v) => { paintVoiceprint(v); if (v.enrolling && (pane !== 'settings' || !drawer.classList.contains('open'))) { setDrawer(true); tab('settings'); } });
  const startEnroll = () => { const n = vpName.value.trim(); if (!n) { vpName.focus(); return; } api.enrollVoiceprint(n); vpName.value = ''; };
  vpStart.addEventListener('click', startEnroll);
  vpName.addEventListener('keydown', (e) => { if (e.key === 'Enter') startEnroll(); });
  vpCancel.addEventListener('click', () => api.cancelVoiceprint());
  refreshVoiceprint();
  void paintPersona();

  // ---------- 记忆：当前角色记得的关系、心情、事实和经历 ----------
  const memBox = $('d-memory');
  const when = (t: number) => `${dayLabel(t)} ${hhmm(t)}`;
  async function paintMemory() {
    const v = await api.memories();
    if (!v) return;
    const sum = el('div', 'm-sum');
    const mood = v.mood.dims.length ? `（${v.mood.dims.map((d) => d.name).join('、')}）` : '';
    sum.innerHTML = `${v.name}和你认识的第 <b>${v.days}</b> 天 · 第一次见面 ${dayLabel(v.firstMetAt)}<br>上次聊天 <b>${v.lastInteractionAt ? when(v.lastInteractionAt) : '还没聊过'}</b><br>此刻心情 <b>${v.mood.value}</b> / 100${mood}`;
    const REASON = { fade: '淡忘了', merged: '已合并进概括', retracted: '被判断为说错了', trivia: '整理时当作琐事' } as const;
    const btn = (label: string, title: string, on: () => void) => { const b = el('button', 'act', label); b.title = title; b.onclick = on; return b; };
    const row = (m: MemoryRow, fact: boolean, archived = false) => {
      const r = el('div', `mem${m.pinned ? ' pinned' : ''}`);
      const meta = el('div', 'meta');
      if (archived) meta.append(el('span', '', `${REASON[m.archivedBy ?? 'fade']} · ${m.archivedAt ? when(m.archivedAt) : ''}`));
      else if (fact) meta.append(el('span', '', m.key ?? ''));
      else {
        const bar = el('span', 'bar'), fill = el('i');
        fill.style.width = `${Math.round(m.vividness * 100)}%`;
        bar.append(fill);
        meta.append(el('span', '', when(m.at)), bar);
      }
      if (m.who) meta.append(el('span', 'badge', m.who));
      if (m.pinned) meta.append(el('span', 'badge', '置顶'));
      if (m.mergedCount) meta.append(el('span', 'badge', `合并自 ${m.mergedCount} 条`));
      if (m.edited) meta.append(el('span', 'badge', '你改过'));
      if (m.tags.length) meta.append(el('span', '', m.tags.join(' · ')));
      const tx = el('div', 'tx', m.text);
      const acts = el('div', 'acts');
      if (archived) {
        acts.append(btn('恢复', '重新记起来', () => { api.restoreMemory(m.id); void paintMemory(); }), btn('删除', '彻底删掉', () => { api.forgetMemory(m.id); r.remove(); }));
      } else {
        const edit = () => {
          const ta = el('textarea', 'edit') as HTMLTextAreaElement;
          ta.value = m.text; ta.rows = Math.max(2, Math.ceil(m.text.length / 22));
          let done = false;
          const finish = (save: boolean) => {
            if (done) return; done = true;
            const text = ta.value.trim();
            if (save && text && text !== m.text) { m.text = text; m.edited = true; api.editMemory(m.id, { text }); void paintMemory(); } else ta.replaceWith(tx);
          };
          ta.onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); finish(true); } else if (e.key === 'Escape') finish(false); };
          ta.onblur = () => finish(true);
          tx.replaceWith(ta); ta.focus();
        };
        acts.append(
          btn(m.pinned ? '取消置顶' : '置顶', m.pinned ? '让它重新随时间淡忘' : '永远记得，不淡忘、不被自动覆盖', () => { api.editMemory(m.id, { pinned: !m.pinned }); void paintMemory(); }),
          btn('编辑', '改写这条记忆', edit),
          btn('忘掉', '让她忘掉这条', () => { api.forgetMemory(m.id); r.remove(); }),
        );
      }
      r.append(tx, acts, meta);
      return r;
    };
    const section = (title: string, rows: MemoryRow[], fact: boolean, none: string) => {
      const s = el('div'), h = el('h4', '', `${title} · ${rows.length}`);
      s.append(h, ...(rows.length ? rows.map((m) => row(m, fact)) : [el('div', 'empty', none)]));
      return s;
    };
    const diary = el('div');
    diary.append(el('h4', '', `相处日记 · ${v.diary.length}`), ...(v.diary.length ? v.diary.slice(0, 30).map((d) => { const r = el('div', 'mem'); r.append(el('div', 'tx', d.text), el('div', 'meta', d.day)); return r; }) : [el('div', 'empty', '还没有。每过一天，她会把那天聊的整理成一两句。')]));
    const parts: HTMLElement[] = [sum, section('关于她自己', v.self, true, '还没有。你们给她起的昵称、定下的生日和设定会记在这里，不会淡忘。'), section('她记得的事', v.facts, true, '还没有。聊得多了，她会记住称呼、城市、喜好这些稳定的事。'), section('一起经历的事', v.events, false, '还没有。重要的事她会记下来，时间久了会慢慢淡忘。'), diary];
    if (v.archived.length) {
      const d = document.createElement('details'), sm = document.createElement('summary');
      d.className = 'm-archived';
      sm.textContent = `已收起 · ${v.archived.length}（淡忘、合并或说错了的，过一阵会清掉）`;
      d.append(sm, ...v.archived.map((m) => row(m, m.key !== undefined, true)));
      parts.push(d);
    }
    memBox.replaceChildren(...parts);
  }
  ctx.on('character', () => { if (pane === 'memory') void paintMemory(); });

  const drawer = $('b-drawer');
  const setDrawer = (open: boolean) => {
    drawer.classList.toggle('open', open);
    $('b-history').classList.toggle('on', open);
    if (open) timeline.scrollTop = timeline.scrollHeight;
  };
  type Pane = 'log' | 'memory' | 'about' | 'logs' | 'settings';
  let pane: Pane = 'log';
  const tab = (p: Pane) => {
    pane = p;
    for (const k of ['log', 'memory', 'about', 'logs', 'settings'] as const) $(`tab-${k}`).classList.toggle('on', k === p);
    timeline.style.display = p === 'log' ? '' : 'none';
    $('d-compose').style.display = p === 'log' ? '' : 'none';
    $('d-memory').style.display = p === 'memory' ? 'block' : 'none';
    if (p === 'memory') void paintMemory();
    if (p === 'settings') { refreshVoiceprint(); void paintPersona(); void paintProviders(); }
    $('d-about').style.display = p === 'about' ? 'block' : 'none';
    $('d-settings').style.display = p === 'settings' ? 'block' : 'none';
    $('d-logs').style.display = p === 'logs' ? 'flex' : 'none';
    if (p === 'logs') $('tab-logs').classList.remove('alert');
    if (p === 'log') timeline.scrollTop = timeline.scrollHeight;
  };
  $('b-history').addEventListener('click', () => setDrawer(!drawer.classList.contains('open')));
  $('tab-settings').addEventListener('click', () => tab('settings'));
  const paintOpacity = (layout: { opacity: number }) => {
    $<HTMLInputElement>('avatar-opacity').value = String(Math.round(layout.opacity * 100));
    $('opacity-value').textContent = `${Math.round(layout.opacity * 100)}%`;
  };
  const characterSelect = $<HTMLSelectElement>('character');
  for (const c of ctx.settings.characters) characterSelect.add(new Option(c.name, c.id));
  characterSelect.value = ctx.settings.character;
  characterSelect.addEventListener('change', () => api.setCharacter(characterSelect.value as typeof ctx.settings.character));
  $('settings-quit').textContent = `退出${name}`;
  ctx.on('character', (c) => { name = c.name; characterSelect.value = c.id; $('settings-quit').textContent = `退出${name}`; paintState(); });
  const styleSelect = $<HTMLSelectElement>('avatar-style');
  // 真人形象的角色（小雯）不用选形象
  const paintStyle = (id: string) => { const real = !!characterOf(id).portrait; styleSelect.disabled = real; $('style-hint').hidden = !real; };
  paintStyle(ctx.settings.character);
  ctx.on('character', (c) => paintStyle(c.id));
  styleSelect.value = ctx.settings.avatarStyle ?? 'anime';
  api.on('avatar-style', style => { styleSelect.value = style; });
  styleSelect.addEventListener('change', () => api.setAvatarStyle(styleSelect.value as AvatarStyle));
  if (ctx.settings.compact) paintOpacity(ctx.settings.compact);
  api.on('compact-layout', paintOpacity);
  $('avatar-opacity').addEventListener('input', e => api.setCompactOpacity(Number((e.target as HTMLInputElement).value) / 100));
  $('to-compact').addEventListener('click', () => api.switchMode('compact'));
  $('settings-quit').addEventListener('click', () => api.quit());
  $('d-close').addEventListener('click', () => setDrawer(false));
  $('tab-log').addEventListener('click', () => tab('log'));
  $('tab-memory').addEventListener('click', () => tab('memory'));
  $('tab-about').addEventListener('click', () => tab('about'));
  $('tab-logs').addEventListener('click', () => tab('logs'));
  $('cap-t').addEventListener('click', () => { setDrawer(true); tab('log'); });

  // ---------- 大脑（模型） ----------
  const brainSelect = $<HTMLSelectElement>('brain');
  for (const b of ctx.settings.brains) brainSelect.add(new Option(b.label, b.id));
  brainSelect.value = ctx.settings.brain;
  brainSelect.disabled = ctx.settings.brains.length < 2;
  brainSelect.addEventListener('change', () => api.setBrain(brainSelect.value));
  ctx.on('brain', (id) => { brainSelect.value = id; });

  // ---------- 日志：新的在上面；有新的出错且没在看日志时，标签上亮个红点 ----------
  const LEVEL: Record<LogEntry['level'], string> = { error: '错误', warn: '提醒', info: '信息', debug: '明细' };
  const logList = $('logs-list');
  const logFilter = $<HTMLSelectElement>('logs-filter');
  let logCount = 0;
  const shown = (e: LogEntry) => {
    const f = logFilter.value;
    return f === 'all' || (f === 'issues' ? e.level === 'error' || e.level === 'warn' : e.source === f);
  };
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = (t: number) => { const d = new Date(t); return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`; };
  const paintLogCount = () => {
    const visible = logList.querySelectorAll('.log:not([hidden])').length;
    $('logs-count').textContent = logCount ? (visible === logCount ? `${logCount} 条` : `${visible} / ${logCount} 条`) : '';
    logList.querySelector('.empty')?.remove();
    if (!visible) logList.append(el('div', 'empty', logCount ? '没有符合筛选的日志。' : '还没有日志。出错、切到备用模型、换模型，以及每次请求的耗时和用量都会记在这里。'));
  };
  const logRows = new WeakMap<HTMLElement, LogEntry>();
  const addLog = (e: LogEntry) => {
    const row = el('div', `log ${e.level}`);
    const time = el('time', '', stamp(e.at));
    time.title = new Date(e.at).toLocaleString();
    const tx = el('span', 'tx');
    if (e.source) tx.append(el('span', 'src', e.source));
    tx.append(e.text);
    row.append(time, el('span', 'lv', LEVEL[e.level] ?? e.level), tx);
    if (e.detail) {
      row.classList.add('has-detail');
      const pre = el('pre', '', e.detail);
      pre.addEventListener('click', (ev) => ev.stopPropagation()); // 选中复制明细时不收起
      row.append(pre);
      row.addEventListener('click', () => { if (!getSelection()?.toString()) row.classList.toggle('open'); });
    }
    row.hidden = !shown(e);
    logRows.set(row, e);
    logList.prepend(row);
    logCount++;
  };
  logFilter.addEventListener('change', () => {
    for (const row of logList.querySelectorAll<HTMLElement>('.log')) row.hidden = !shown(logRows.get(row)!);
    paintLogCount();
  });
  void api.logs().then((all) => { all.forEach(addLog); paintLogCount(); });
  ctx.on('log', (e) => {
    addLog(e);
    paintLogCount();
    if (e.level === 'error' && (pane !== 'logs' || !drawer.classList.contains('open'))) $('tab-logs').classList.add('alert');
  });
  $('logs-clear').addEventListener('click', () => { api.clearLogs(); logCount = 0; logList.replaceChildren(); paintLogCount(); });
  addEventListener('keydown', (e) => { if (e.key === 'Escape') setDrawer(false); });

  // ---------- 文字输入（默认收起在抽屉底部） ----------
  const input = $<HTMLTextAreaElement>('b-input');
  $('d-kbd').addEventListener('click', () => {
    const c = $('d-compose');
    c.classList.toggle('open');
    if (c.classList.contains('open')) input.focus();
  });
  const send = () => {
    const text = input.value.trim();
    if (!text) return;
    api.sendText(text, $<HTMLInputElement>('b-speak').checked);
    input.value = '';
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); send(); }
  });
  $('b-send').addEventListener('click', send);

  // ---------- 语音与窗口 ----------
  $('b-mic').addEventListener('click', () => api.toggleMic());
  setInterval(() => $('b-mic').style.setProperty('--lv', String(ctx.level())), 50);
  $('bench').addEventListener('click', e => { if ((e.target as HTMLElement).id === 'avatar-b') api.toggle(); });
  $('b-collapse').addEventListener('click', () => api.switchMode('compact'));
  $('b-companion').addEventListener('click', () => api.switchMode('companion'));
  $('b-assistant').addEventListener('click', () => api.switchMode('assistant'));
  void icon; // 图标由 hydrateIcons 填充
  tab('log');
  refresh();
}
