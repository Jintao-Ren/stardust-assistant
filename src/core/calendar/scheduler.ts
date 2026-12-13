import { parseLocal, type Agenda } from './helper';

/** 到点语音提醒：哪些该说了、怎么说。纯函数，便于测试 */

export interface DueItem {
  /** 去重键：同一条提醒改了时间会是新的键，会再提醒一次 */
  key: string;
  kind: 'reminder' | 'event';
  id: string;
  title: string;
  /** 该说出来的时刻（毫秒） */
  at: number;
  /** 日程的开始时间（毫秒） */
  start?: number;
}

export interface DueOptions {
  /** 日程提前几分钟说，默认 5 */
  eventLeadMin?: number;
  /** 错过多久以内还补说，默认 30 分钟（电脑刚醒、正在说别的话） */
  graceMin?: number;
}

export function dueItems(a: Agenda, now: number, announced: Set<string>, o: DueOptions = {}): DueItem[] {
  const lead = (o.eventLeadMin ?? 5) * 60_000, grace = (o.graceMin ?? 30) * 60_000;
  const out: DueItem[] = [];
  for (const r of a.reminders ?? []) {
    if (r.completed || !r.due || !/\d{2}:\d{2}$/.test(r.due)) continue; // 只有日期的待办不到点提醒，交给每日简报
    const at = parseLocal(r.due)!.getTime();
    if (at <= now && now - at <= grace) out.push({ key: `r:${r.id}@${r.due}`, kind: 'reminder', id: r.id, title: r.title, at });
  }
  for (const e of a.events ?? []) {
    if (e.allDay) continue;
    const start = parseLocal(e.start)!.getTime(), at = start - lead;
    if (at <= now && now - at <= grace && start > now - 60_000) out.push({ key: `e:${e.id}@${e.start}`, kind: 'event', id: e.id, title: e.title, at, start });
  }
  return out.filter((i) => !announced.has(i.key)).sort((x, y) => x.at - y.at);
}

const hm = (t: number) => { const d = new Date(t); return `${d.getHours()}点${d.getMinutes() ? `${String(d.getMinutes()).padStart(2, '0')}分` : ''}`; };

/** 说出来的话：短、清楚、能直接回应“推迟 / 做完了” */
export function announceText(items: DueItem[], now: number): string {
  const rs = items.filter((i) => i.kind === 'reminder'), es = items.filter((i) => i.kind === 'event');
  const parts: string[] = [];
  for (const e of es) {
    const min = Math.round((e.start! - now) / 60_000);
    parts.push(min > 0 ? `${hm(e.start!)}的“${e.title}”还有${min}分钟开始。` : `“${e.title}”已经开始了。`);
  }
  if (rs.length === 1) parts.push(`提醒你一下：${rs[0].title}。`);
  else if (rs.length > 1) parts.push(`提醒你一下，有${rs.length}件事：${rs.map((r) => r.title).join('；')}。`);
  if (rs.length) parts.push('要推迟的话跟我说一声。');
  return parts.join('');
}

/** 每日简报的触发条件 */
export interface BriefingInput {
  now: Date;
  lastDay?: string;
  idleSec?: number;
  busy: boolean;
  dnd: boolean;
  micOff: boolean;
}
export interface BriefingConfig { enabled?: boolean; fromHour?: number; untilHour?: number; presentWithinSec?: number }

export const dayKey = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** 今天第一次在电脑前（刚有键鼠操作）、在白天、没在忙、没开免打扰 → 说一次今天的安排 */
export function shouldBrief(i: BriefingInput, c: BriefingConfig = {}): { fire: boolean; why: string } {
  if (c.enabled === false) return { fire: false, why: '已关闭' };
  if (i.lastDay === dayKey(i.now)) return { fire: false, why: '今天说过了' };
  const h = i.now.getHours();
  if (h < (c.fromHour ?? 5) || h >= (c.untilHour ?? 18)) return { fire: false, why: '不在简报时段' };
  if (i.dnd) return { fire: false, why: '免打扰' };
  if (i.micOff) return { fire: false, why: '话筒关闭' };
  if (i.busy) return { fire: false, why: '正忙' };
  if (i.idleSec === undefined || i.idleSec > (c.presentWithinSec ?? 60)) return { fire: false, why: '用户不在电脑前' };
  return { fire: true, why: '触发' };
}

export const BRIEFING_PROMPT =
  '【内部触发，不是用户说的话】这是今日简报：用户今天第一次来到电脑前，你要告诉他今天要做什么。重点是背景里“今天的安排”的内容，必须说到：' +
  '按时间说今天的日程，再说今天到期的待办（时间 + 事情），逾期没完成的挑要紧的提一句；“今天的安排”说没有，就轻松地说今天挺空。' +
  '开头一句简短的招呼就够了，不要自我介绍，不要聊别的。口语化，一共不超过五六句，不要念 id，不要列清单腔。最后可以问一句要不要调整或加点什么。';
