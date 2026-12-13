import path from 'node:path';
import { estimateSnr, RATE, trimSpeech } from './audio';
import { decide, type Thresholds, type Verdict } from './decide';
import { Enroller } from './enroll';
import { SpeakerEncoder } from './encoder';
import { ProfileStore, type Profile } from './profiles';

/** 最像的两个人分数差小于它就拿不准（两人同时说话、声音相近时会这样） */
export const AMBIGUOUS_MARGIN = 0.05;

export { AudioRing, RATE } from './audio';
export { decide, withContext, type Verdict, type Who } from './decide';
export { Enroller, ENROLL_PROMPTS } from './enroll';

export const DEFAULT_SPEAKER_MODEL = 'models/speaker/3dspeaker_speech_eres2net_base_200k_sv_zh-cn_16k-common.onnx';

/** 在线适应：分数明显高于认定阈值的主人语句才补进档案，且每天有上限，防止被他人语音带偏 */
const ADAPT_MARGIN = 0.08;
const ADAPT_PER_DAY = 5;

export interface SpeakerOptions {
  modelPath: string;
  /** 数据目录（voiceprints.json）；不给就只在内存里 */
  dir?: string;
  thresholds?: Thresholds;
  now?: () => number;
}

export class SpeakerId {
  readonly enc: SpeakerEncoder;
  readonly store: ProfileStore;
  private now: () => number;

  constructor(private o: SpeakerOptions) {
    this.enc = new SpeakerEncoder(o.modelPath);
    this.store = new ProfileStore(o.dir ? path.join(o.dir, 'voiceprints.json') : undefined);
    this.now = o.now ?? Date.now;
  }

  get enrolled() { return this.store.profiles.length > 0; }

  /**
   * window：截取到的一句话（可带首尾静音）。与所有已注册的人比对，取最像的一个：
   * 达到阈值且明显高于第二名才认定是他；否则拿不准。返回判定、认出的人和（若有）嵌入
   */
  identify(window: Float32Array, opts: { minSec?: number; wake?: boolean } = {}): { verdict: Verdict; emb?: Float32Array; profile?: Profile } {
    const minSec = opts.minSec;
    const th = opts.wake && this.o.thresholds?.wakeLo !== undefined ? { ...this.o.thresholds, lo: this.o.thresholds.wakeLo, loMid: this.o.thresholds.wakeLo, loLow: this.o.thresholds.wakeLo } : this.o.thresholds;
    const speech = trimSpeech(window);
    const sec = speech.length / RATE;
    const snr = estimateSnr(window);
    if (!this.enrolled) return { verdict: { who: 'unsure', score: 0, snr, hi: 0, lo: 0, reason: '未注册' } };
    if (sec < 0.3) return { verdict: decide(0, snr, sec, th, minSec) };
    const emb = this.enc.embed(speech);
    const [best, second] = this.store.rank(emb);
    let verdict = decide(best.score, snr, sec, th, minSec);
    if (verdict.who === 'owner' && second && best.score - second.score < AMBIGUOUS_MARGIN && second.score > verdict.lo) {
      verdict = { ...verdict, who: 'unsure', reason: `和${second.profile.name}太像，拿不准` };
    }
    return { verdict, emb, profile: verdict.who === 'owner' ? best.profile : undefined };
  }

  /** 满足条件时把这句话的嵌入补进这个人的档案，返回是否补了 */
  adapt(emb: Float32Array | undefined, v: Verdict, profile: Profile | undefined = this.store.owner): boolean {
    const owner = profile;
    if (!owner || !emb || v.who !== 'owner' || v.score < v.hi + ADAPT_MARGIN) return false;
    const day = new Date(this.now()).toDateString();
    if (owner.adapt?.day !== day) owner.adapt = { day, n: 0 };
    if (owner.adapt.n >= ADAPT_PER_DAY) return false;
    owner.adapt.n++;
    this.store.addEmbedding(owner, emb);
    return true;
  }

  newEnroller(prompts?: string[]) { return new Enroller(this.enc, prompts); }

  saveProfile(p: Profile) { this.store.put(p); }
  clear() { this.store.clear(); }
}
