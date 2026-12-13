/** 主动开口的节制规则：纯函数，便于测试。语音里主动说话比弹消息更打扰，所以条件很严。 */
export interface ProactiveConfig {
  enabled?: boolean;
  /** 勿扰时段（小时，含起不含止），默认 23 点到 8 点 */
  quietFrom?: number;
  quietTo?: number;
  /** 距上次互动至少多少分钟，默认 40 */
  minSinceInteractionMin?: number;
  /** 两次主动开口至少间隔多少小时，默认 3 */
  minGapHours?: number;
  /** 每天最多几次，默认 3 */
  dailyMax?: number;
  /** 用户在电脑前的判据：系统空闲秒数小于它，默认 300 */
  presentWithinSec?: number;
  /** 每次检查（约 30 秒）的触发概率，默认 0.03 */
  chance?: number;
}

export interface ProactiveInput {
  now: Date;
  /** 系统空闲秒数；未知（拿不到）时不主动开口 */
  idleSec?: number;
  micOff: boolean;
  /** 正在对话、说话、执行工具或等待确认 */
  busy: boolean;
  sinceInteractionMs: number;
  sinceProactiveMs: number;
  todayCount: number;
  /** 连续几次主动开口没有得到回应 */
  unanswered: number;
  rand: number;
  /** 用户开启了免打扰 */
  dnd?: boolean;
  /** 外部勿扰信号（会议、正在播放声音等） */
  quiet?: boolean;
}

export function decideProactive(i: ProactiveInput, c: ProactiveConfig = {}): { fire: boolean; why: string } {
  if (c.enabled === false) return { fire: false, why: '已关闭' };
  if (i.micOff) return { fire: false, why: '话筒关闭' };
  if (i.busy) return { fire: false, why: '正忙' };
  if (i.dnd) return { fire: false, why: '免打扰' };
  if (i.quiet) return { fire: false, why: '外部勿扰' };
  const h = i.now.getHours();
  const from = c.quietFrom ?? 23, to = c.quietTo ?? 8;
  const inQuiet = from > to ? h >= from || h < to : h >= from && h < to;
  if (inQuiet) return { fire: false, why: '勿扰时段' };
  if (i.idleSec === undefined || i.idleSec > (c.presentWithinSec ?? 300)) return { fire: false, why: '用户不在电脑前' };
  if (i.todayCount >= (c.dailyMax ?? 3)) return { fire: false, why: '今天说够了' };
  if (i.sinceInteractionMs < (c.minSinceInteractionMin ?? 40) * 60_000) return { fire: false, why: '刚聊过' };
  // 连续没人理就退让：每多一次无回应，间隔翻倍
  const gap = (c.minGapHours ?? 3) * 3_600_000 * Math.pow(2, Math.min(3, i.unanswered));
  if (i.sinceProactiveMs < gap) return { fire: false, why: '距上次主动开口太近' };
  if (i.rand >= (c.chance ?? 0.03)) return { fire: false, why: '这次没抽中' };
  return { fire: true, why: '触发' };
}
