/**
 * 见面中的冷场：安静了多久、她该做什么。纯函数，便于测试。
 *
 * | 安静了多久 | 她做什么 |
 * | < 8 秒    | 正常停顿，等 |
 * | 8–20 秒   | 接一句：追问刚才的话、补一句感想（大模型觉得不合适就[沉默]） |
 * | 20–60 秒  | 换个话题 |
 * | > 1 分钟  | 问一句“在忙吗？”，然后安静陪着 |
 *
 * “安静”从最后一个人出声算起（他说完、或者她说完）。一次冷场（他上次说话之后）里每一档最多一次、只往上走；
 * 连续几次开口他都没接，就不再找话说，等他开口。
 */
export interface SilenceConfig {
  /** 默认开 */
  enabled?: boolean;
  /** 安静多少秒后可以接一句，默认 8 */
  followupSec?: number;
  /** 安静多少秒后换个话题，默认 20 */
  topicSec?: number;
  /** 安静多少秒后问一句在忙吗，默认 60 */
  checkinSec?: number;
  /** 连续几次开口没回应就不再说，默认 2 */
  maxUnanswered?: number;
  /** 他像在想事情、或者刚说了一大段时，上面的时间乘这个数，默认 2 */
  thinkingStretch?: number;
}

export type SilenceTier = 'followup' | 'topic' | 'checkin';
const ORDER: SilenceTier[] = ['followup', 'topic', 'checkin'];

export interface SilenceInput {
  /** 安静了多少毫秒 */
  quietMs: number;
  /** 这次冷场里已经做过的最高一档 */
  lastTier?: SilenceTier;
  /** 这次冷场里她开口了几次（他都没接） */
  unanswered: number;
  /** 他像在想事情 / 刚说了一大段 */
  thinking: boolean;
}

export interface SilenceDecision { tier?: SilenceTier; why: string }

export function silenceThresholds(cfg: SilenceConfig = {}, thinking = false): Record<SilenceTier, number> {
  const k = thinking ? cfg.thinkingStretch ?? 2 : 1;
  return {
    followup: (cfg.followupSec ?? 8) * 1000 * k,
    topic: (cfg.topicSec ?? 20) * 1000 * k,
    checkin: (cfg.checkinSec ?? 60) * 1000 * k,
  };
}

export function decideSilence(i: SilenceInput, cfg: SilenceConfig = {}): SilenceDecision {
  if (cfg.enabled === false) return { why: '冷场时不主动说话（已关闭）' };
  if (i.lastTier === 'checkin') return { why: '问过在不在忙了，安静陪着' };
  if (i.unanswered >= (cfg.maxUnanswered ?? 2)) return { why: `连续 ${i.unanswered} 次没接话，等他开口` };
  const th = silenceThresholds(cfg, i.thinking);
  const done = i.lastTier ? ORDER.indexOf(i.lastTier) : -1;
  // 安静够久的最高一档；做过的不再做（错过了低的一档就直接做高的）
  for (let k = ORDER.length - 1; k > done; k--) {
    if (i.quietMs >= th[ORDER[k]]) return { tier: ORDER[k], why: `安静了 ${Math.round(i.quietMs / 1000)} 秒` };
  }
  return { why: '正常停顿' };
}

/** 他像是在想事情（“让我想想”“嗯……”），或者刚说了一大段（可能还没说完、或者在等她消化）：冷场的时间放宽 */
export function looksThinking(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  if (/让我想想|我想想|想一下|想一想|等一下|等等|稍等|我在想|怎么说呢|不知道怎么说/.test(t)) return true;
  if (/^(嗯|呃|额|唔|这个|那个)+[…。.，,～~]*$/.test(t) || /(嗯|呃|额)+[…～~]+$/.test(t)) return true;
  return (t.match(/[\p{L}\p{N}]/gu) ?? []).length >= 40;
}

const PREFIX = '【内部触发，不是用户说的话】你们在陪伴窗口里面对面聊天，';

/** 每一档让她怎么开口（都可以回“[沉默]”，问在忙吗那一档除外） */
export const SILENCE_PROMPTS: Record<SilenceTier, string> = {
  followup: PREFIX + '他有一小会儿没说话了。可以顺着刚才的话接一句：追问他刚才说的某个具体的点，或者冒出一句你自己的感想，一句就好；别换话题、别连着问好几个，别用他的称呼开头。' +
    '如果刚才的话已经自然聊完了、或者他像是在想事情，只回复“[沉默]”。',
  topic: PREFIX + '他安静了二十来秒，刚才的话题像是聊得差不多了。换个轻松的话题：接上你记得的他最近的事、问一个你还不太了解他的小问题，或者说说你自己此刻的想法。' +
    '一到两句，自然一点，别像查户口，不要说“我们换个话题吧”。如果觉得他现在更想安静，只回复“[沉默]”。',
  checkin: PREFIX + '他已经一分多钟没说话了，可能在忙别的。用你自己的话随口问一句他在干嘛，最好接上刚才聊的、或者现在的时间（很晚了、该吃饭了……），可以带点好奇或者小小的抱怨，一句就好。' +
    '别说“我就在这儿陪着你”“我不催你”“你慢慢弄”这种套话，别用他的称呼开头。说完你就安静陪着，不再找话说。',
};
