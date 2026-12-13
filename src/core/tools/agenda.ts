import { fmtMinute, parseLocal, type Agenda, type CalEvent, type CalendarHelper, type Reminder } from '../calendar/helper';
import type { Tool } from './types';

/** 提醒事项与日历：给模型的工具，以及把日程说成人话（纯函数，便于测试） */

const WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const addDays = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n, d.getHours(), d.getMinutes());
const hm = (d: Date) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;

/** “今天 / 明天 / 11月3日（周二）” */
export function dayLabel(d: Date, now: Date): string {
  const diff = Math.round((startOfDay(d).getTime() - startOfDay(now).getTime()) / 86_400_000);
  const named: Record<number, string> = { [-2]: '前天', [-1]: '昨天', 0: '今天', 1: '明天', 2: '后天' };
  return named[diff] ?? `${d.getMonth() + 1}月${d.getDate()}日（${WEEK[d.getDay()]}）`;
}

/** 提醒时间说成“今天 15:00” / “明天”（只有日期） */
export function whenText(due: string | undefined, now: Date): string {
  const d = parseLocal(due);
  if (!d) return '没有日期';
  return /\d{2}:\d{2}$/.test(due!) ? `${dayLabel(d, now)} ${hm(d)}` : dayLabel(d, now);
}

const idTag = (id: string) => `〔id:${id}〕`;

function eventLine(e: CalEvent, now: Date, multiDay: boolean): string {
  const s = parseLocal(e.start)!, t = parseLocal(e.end)!;
  const day = multiDay ? `${dayLabel(s, now)} ` : '';
  const time = e.allDay ? '全天' : `${hm(s)}–${hm(t)}`;
  return `- ${day}${time} ${e.title}${e.location ? `（${e.location}）` : ''} ${idTag(e.id)}`;
}

const reminderLine = (r: Reminder, now: Date) => `- ${whenText(r.due, now)} ${r.title}${r.list ? `［${r.list}］` : ''} ${idTag(r.id)}`;

/** 把一段时间的日程和待办写成给模型看的文字 */
export function formatAgenda(a: Agenda, now: Date, label: string, multiDay = false): string {
  const parts: string[] = [];
  if (a.events?.length) parts.push(`${label}的日程：`, ...a.events.map((e) => eventLine(e, now, multiDay)));
  if (a.reminders?.length) parts.push(`${label}到期的待办：`, ...a.reminders.map((r) => reminderLine(r, now)));
  if (a.overdue?.length) parts.push('之前到期还没完成的：', ...a.overdue.map((r) => reminderLine(r, now)));
  if (a.undated?.length) parts.push('没有日期的待办：', ...a.undated.slice(0, 10).map((r) => reminderLine(r, now)));
  if (!parts.length) return `${label}没有日程，也没有到期的待办。`;
  return `${parts.join('\n')}\n（〔id:…〕是给工具用的，不要念出来）`;
}

/** 时间范围：today / tomorrow / week（今天起 7 天）/ 某一天 */
export function rangeOf(range: string | undefined, date: string | undefined, now: Date): { from: Date; to: Date; label: string; multiDay: boolean } {
  const d = parseLocal(date);
  if (d) return { from: startOfDay(d), to: addDays(startOfDay(d), 1), label: dayLabel(d, now), multiDay: false };
  const today = startOfDay(now);
  if (range === 'tomorrow') return { from: addDays(today, 1), to: addDays(today, 2), label: '明天', multiDay: false };
  if (range === 'week') return { from: today, to: addDays(today, 7), label: '接下来 7 天', multiDay: true };
  return { from: today, to: addDays(today, 1), label: '今天', multiDay: false };
}

export function agendaTools(cal: CalendarHelper, opts: { now?: () => Date; onChange?: () => void } = {}): Tool[] {
  const now = opts.now ?? (() => new Date());
  const changed = <T>(x: T) => { opts.onChange?.(); return x; };
  const TIME = '时间用本地时间 "yyyy-MM-dd HH:mm"（只有日期就 "yyyy-MM-dd"），按背景里的当前日期推算“明天下午三点”“周五”这类说法。';

  const agenda: Tool = {
    name: 'agenda',
    description: '查看用户的日程（系统日历）和待办（系统提醒事项）。用户问“今天有什么安排 / 明天要做什么 / 这周忙不忙 / 还有哪些事没做”时使用。今天的查询会附带逾期没完成的和没有日期的待办。',
    parameters: {
      type: 'object',
      properties: {
        range: { type: 'string', enum: ['today', 'tomorrow', 'week'], description: '今天 / 明天 / 接下来 7 天' },
        date: { type: 'string', description: '查某一天，"yyyy-MM-dd"，给了就忽略 range' },
      },
    },
    risk: 'safe',
    title: (a) => (a.date ? `查看 ${a.date} 的安排` : a.range === 'tomorrow' ? '查看明天的安排' : a.range === 'week' ? '查看本周安排' : '查看今天的安排'),
    async run(a) {
      const n = now(), r = rangeOf(a.range, a.date, n);
      const isToday = r.label === '今天';
      return formatAgenda(await cal.agenda(r.from, r.to, { overdue: isToday, undated: isToday }), n, r.label, r.multiDay);
    },
  };

  const addReminder: Tool = {
    name: 'add_reminder',
    description: `新建一条待办 / 提醒（写进系统「提醒事项」，会同步到用户的手机，到点手机和电脑都会通知，你也会出声提醒）。用户说“提醒我……”“记一下……要做”“明天要……”时使用；一次说了好几件事就逐条建。${TIME}没说时间的待办可以不给 due。建好后用一句话复述内容和时间。`,
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '简短的待办内容，如“交周报”“给妈妈买生日礼物”' },
        due: { type: 'string', description: '提醒时间 "yyyy-MM-dd HH:mm"，或只有日期 "yyyy-MM-dd"' },
        notes: { type: 'string', description: '补充说明（可选）' },
        list: { type: 'string', description: '放进哪个列表（可选，默认列表）' },
      },
      required: ['title'],
    },
    risk: 'safe',
    title: (a) => `新建提醒：${a.title ?? ''}`,
    async run(a) {
      const r = changed(await cal.call<Reminder>('add-reminder', { title: a.title, due: a.due, notes: a.notes, list: a.list }));
      return `已建好提醒“${r.title}”，${r.due ? `${whenText(r.due, now())}提醒` : '没有设时间'}（列表：${r.list}）。${idTag(r.id)}`;
    },
  };

  const updateReminder: Tool = {
    name: 'update_reminder',
    description: `修改一条提醒：改内容、改时间、推迟、标记完成。用户说“推迟十分钟 / 改到明天 / 做完了 / 那个不用提醒了”时使用（“不用提醒了”通常是标记完成，不是删除）。snooze_minutes 表示从现在起推迟多少分钟。${TIME}id 从 agenda / find_reminders / 刚才的提醒里取。`,
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        title: { type: 'string' },
        due: { type: 'string', description: '新的提醒时间；空字符串表示去掉时间' },
        snooze_minutes: { type: 'number', description: '从现在起推迟多少分钟' },
        completed: { type: 'boolean', description: 'true 标记完成' },
      },
      required: ['id'],
    },
    risk: 'safe',
    title: (a) => (a.completed ? '标记完成' : a.snooze_minutes ? `推迟 ${a.snooze_minutes} 分钟` : '修改提醒'),
    async run(a) {
      const due = typeof a.snooze_minutes === 'number' && a.snooze_minutes > 0 ? fmtMinute(new Date(now().getTime() + a.snooze_minutes * 60_000)) : a.due;
      const r = changed(await cal.call<Reminder>('update-reminder', { id: a.id, title: a.title, due, completed: a.completed }));
      if (r.completed) return `已把“${r.title}”标记为完成。`;
      return `已更新“${r.title}”：${r.due ? `${whenText(r.due, now())}提醒` : '没有设时间'}。`;
    },
  };

  const findReminders: Tool = {
    name: 'find_reminders',
    description: '按关键词找还没完成的待办（拿到 id 之后才能修改、完成或删除）。query 为空时列出全部未完成的。',
    parameters: { type: 'object', properties: { query: { type: 'string' } } },
    risk: 'safe',
    title: (a) => `查找待办“${a.query ?? ''}”`,
    async run(a) {
      const list = await cal.call<Reminder[]>('search-reminders', { query: a.query ?? '' });
      if (!list.length) return a.query ? `没有找到包含“${a.query}”的未完成待办。` : '没有未完成的待办。';
      return `${list.map((r) => reminderLine(r, now())).join('\n')}\n（〔id:…〕是给工具用的，不要念出来）`;
    },
  };

  const deleteReminder: Tool = {
    name: 'delete_reminder',
    description: '删除一条提醒（用户明确说“删掉”时才用；做完了请用 update_reminder 标记完成）。',
    parameters: { type: 'object', properties: { id: { type: 'string' }, title: { type: 'string', description: '这条提醒的内容（用于向用户确认）' } }, required: ['id'] },
    risk: 'confirm',
    title: (a) => `删除提醒：${a.title ?? ''}`,
    confirmation: (a) => ({ speech: `要删掉“${a.title ?? '这条提醒'}”吗？`, detail: `删除提醒事项：${a.title ?? a.id}` }),
    async run(a) {
      const r = changed(await cal.call<Reminder>('delete-reminder', { id: a.id }));
      return `已删除“${r.title}”。`;
    },
  };

  const addEvent: Tool = {
    name: 'add_event',
    description: `往系统日历里加一个日程（有明确开始时间的会议、约会、活动）。只是要做的事用 add_reminder。${TIME}没说结束时间默认一小时；alert_minutes 是提前多少分钟提醒（默认 10）。建好后复述时间和内容。`,
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        start: { type: 'string', description: '"yyyy-MM-dd HH:mm"；全天的给 "yyyy-MM-dd"' },
        end: { type: 'string' },
        duration_minutes: { type: 'number' },
        location: { type: 'string' },
        notes: { type: 'string' },
        alert_minutes: { type: 'number' },
      },
      required: ['title', 'start'],
    },
    risk: 'safe',
    title: (a) => `新建日程：${a.title ?? ''}`,
    async run(a) {
      const e = changed(await cal.call<CalEvent>('add-event', { title: a.title, start: a.start, end: a.end, durationMinutes: a.duration_minutes, location: a.location, notes: a.notes, alertMinutes: a.alert_minutes ?? 10 }));
      const s = parseLocal(e.start)!;
      return `已加到日历“${e.calendar}”：${dayLabel(s, now())} ${e.allDay ? '全天' : `${hm(s)}–${hm(parseLocal(e.end)!)}`} ${e.title}${e.location ? `（${e.location}）` : ''}。${idTag(e.id)}`;
    },
  };

  const deleteEvent: Tool = {
    name: 'delete_event',
    description: '删除一个日程（用户明确要取消时）。id 从 agenda 结果里取。',
    parameters: { type: 'object', properties: { id: { type: 'string' }, title: { type: 'string', description: '日程名（用于向用户确认）' } }, required: ['id'] },
    risk: 'confirm',
    title: (a) => `删除日程：${a.title ?? ''}`,
    confirmation: (a) => ({ speech: `要把“${a.title ?? '这个日程'}”从日历里删掉吗？`, detail: `删除日程：${a.title ?? a.id}` }),
    async run(a) {
      const e = changed(await cal.call<CalEvent>('delete-event', { id: a.id }));
      return `已删除日程“${e.title}”。`;
    },
  };

  return [agenda, addReminder, updateReminder, findReminders, deleteReminder, addEvent, deleteEvent];
}
