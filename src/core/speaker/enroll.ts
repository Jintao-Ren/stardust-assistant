import { clipFraction, estimateSnr, rms, trimSpeech, RATE } from './audio';
import { cosine, normalizedMean, SpeakerEncoder } from './encoder';
import type { Profile } from './profiles';

export { ENROLL_PROMPTS } from './prompts';
import { ENROLL_PROMPTS } from './prompts';

export const MIN_ENROLL_SEC = 1.8;
const MIN_SNR_DB = 15;
const MIN_RMS = 0.008;
const MAX_CLIP = 0.01;
const MIN_CONSISTENCY = 0.45;
const MIN_LOO = 0.5;

export type Check = { ok: true; emb: Float32Array; speechSec: number } | { ok: false; hint: string };

export class Enroller {
  readonly embs: Float32Array[] = [];
  constructor(private enc: SpeakerEncoder, readonly prompts: string[] = ENROLL_PROMPTS) {}

  get index() { return this.embs.length; }
  get done() { return this.embs.length >= this.prompts.length; }
  get current() { return this.prompts[this.embs.length]; }

  /** 检查一句话的质量；合格就返回嵌入（调用 accept 才算入库） */
  check(window: Float32Array): Check {
    const snr = estimateSnr(window);
    const speech = trimSpeech(window);
    const sec = speech.length / RATE;
    if (sec < MIN_ENROLL_SEC) return { ok: false, hint: '这一句有点短，再完整念一遍吧。' };
    if (clipFraction(speech) > MAX_CLIP) return { ok: false, hint: '声音有点太大了，离话筒远一点再试一次。' };
    if (rms(speech) < MIN_RMS) return { ok: false, hint: '声音有点小，靠近一点再念一遍。' };
    if (snr !== undefined && snr < MIN_SNR_DB) return { ok: false, hint: '周围有点吵，换个安静一点的地方，我们再念一遍。' };
    const emb = this.enc.embed(speech);
    if (this.embs.length >= 2 && cosine(emb, normalizedMean(this.embs)) < MIN_CONSISTENCY) return { ok: false, hint: '这一句听起来和前面不太像是同一个人，请只由一个人来念哦。' };
    return { ok: true, emb, speechSec: sec };
  }

  accept(emb: Float32Array) { this.embs.push(emb); }

  /** 留一验证：每个样本与其余样本的中心比对。平均分低说明环境太吵或念得不稳定 */
  finish(name: string, id = 'owner'): { profile: Profile; looMean: number; noisy: boolean } {
    const loo = this.embs.map((e, i) => cosine(e, normalizedMean(this.embs.filter((_, j) => j !== i))));
    const looMean = loo.reduce((a, b) => a + b, 0) / Math.max(1, loo.length);
    const now = Date.now();
    return { profile: { id, name, role: 'member', embeddings: this.embs.map((e) => Array.from(e)), createdAt: now, updatedAt: now }, looMean, noisy: looMean < MIN_LOO };
  }
}
