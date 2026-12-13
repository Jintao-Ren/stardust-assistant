/** 三档判定：不是二分。起步阈值来自离线原型（docs/SPEAKER.md），需用真人校准后替换。 */
export type Who = 'owner' | 'unsure' | 'other';

export interface Thresholds {
  /** ≥ hi 认定为主人（干净环境，信噪比 ≥15 dB） */
  hi?: number;
  /** ≤ lo 认定为非主人 */
  lo?: number;
  /** 信噪比 8–15 dB 时的阈值；不给就按 hi/lo 的默认下移 */
  hiMid?: number;
  loMid?: number;
  /** 信噪比 <8 dB 时的阈值 */
  hiLow?: number;
  loLow?: number;
  /** 唤醒词校验的“非主人”线（唤醒词只有 1 秒，分数分布和普通句子不同）；不给就用 lo */
  wakeLo?: number;
}

export interface Verdict { who: Who; score: number; snr?: number; hi: number; lo: number; reason?: string }

export const MIN_SPEECH_SEC = 0.8;

export function decide(score: number, snr: number | undefined, speechSec: number, t: Thresholds = {}, minSec = MIN_SPEECH_SEC): Verdict {
  let hi = t.hi ?? 0.6, lo = t.lo ?? 0.4;
  // 噪声下整体分数下移，阈值跟着放宽
  if (snr !== undefined) {
    if (snr < 8) { hi = t.hiLow ?? Math.min(hi, 0.45); lo = t.loLow ?? lo - 0.08; }
    else if (snr < 15) { hi = t.hiMid ?? Math.min(hi, 0.52); lo = t.loMid ?? lo - 0.05; }
  }
  if (speechSec < minSec) return { who: 'unsure', score, snr, hi, lo, reason: '太短，不判' };
  return { who: score >= hi ? 'owner' : score <= lo ? 'other' : 'unsure', score, snr, hi, lo };
}

/**
 * 上下文加权：对话进行中，“不确定”沿用上一句的判断（人没换）；
 * 一旦出现明确的“非主人”就立刻换人。
 */
export function withContext(v: Verdict, prev: { who: Who; at: number } | undefined, now: number, windowMs = 60_000): Who {
  if (v.who !== 'unsure') return v.who;
  if (prev && prev.who === 'owner' && now - prev.at < windowMs) return 'owner';
  return 'unsure';
}
