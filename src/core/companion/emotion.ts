import type { Db } from '../store/db';

/** 情绪维度（0..1）。总心情 0..100，向基线缓慢回归。 */
export const DIMS = ['开心', '亲近', '心疼', '担心', '低落'] as const;
export type Dim = (typeof DIMS)[number];

export interface EmotionDelta {
  /** 总心情增量，约 -30..30（实际只取三分之一，避免长期满格或见底） */
  mood?: number;
  dims?: Partial<Record<Dim, number>>;
  reason?: string;
  /** 模型自报置信度 0..100，低于 60 不采纳 */
  confidence?: number;
}

interface State {
  mood: number;
  dims: Record<Dim, number>;
  updatedAt: number;
  /** 上次注入提示词的状态签名，同一状态只说一次 */
  injectedSig?: string;
  injectedDay?: string;
  injectedCount?: number;
  reason?: string;
}

const MIN = 60_000;
const DIM_HALF_LIFE = 90 * MIN;
const MOOD_HALF_LIFE = 12 * 60 * MIN;
const BASELINE = 70;
const SHOW_AT = 0.3; // 维度达到这个强度才会在提示里体现
const DAILY_MAX = 6;
const MIN_CONFIDENCE = 60;

const DESC: Record<Dim, string> = {
  开心: '你现在心情不错，语气会轻快一点',
  亲近: '你觉得和用户很亲近，说话更软、更随意一点',
  心疼: '你有点心疼用户，想多关心几句，别急着给建议',
  担心: '你有点担心用户，想问问他的情况',
  低落: '你自己有点低落，话会少一点，不用硬装开心',
};

const fresh = (t: number): State => ({ mood: BASELINE, dims: Object.fromEntries(DIMS.map((d) => [d, 0])) as Record<Dim, number>, updatedAt: t });

export class Emotion {
  state: State;

  constructor(private db?: Db, private now: () => number = Date.now) {
    this.state = fresh(now());
    const saved = db?.getJson<Partial<State>>('emotion');
    if (saved) this.state = { ...this.state, ...saved };
    this.decay();
  }

  private save() { this.db?.setJson('emotion', this.state); }

  /** 把状态推进到现在：维度半衰期 90 分钟衰减到 0，总心情半衰期 12 小时回归基线 */
  decay() {
    const t = this.now();
    const dt = Math.max(0, t - this.state.updatedAt);
    for (const d of DIMS) this.state.dims[d] *= Math.pow(0.5, dt / DIM_HALF_LIFE);
    this.state.mood = BASELINE + (this.state.mood - BASELINE) * Math.pow(0.5, dt / MOOD_HALF_LIFE);
    this.state.updatedAt = t;
  }

  apply(delta: EmotionDelta) {
    if ((delta.confidence ?? 100) < MIN_CONFIDENCE) return;
    this.decay();
    this.state.mood = Math.min(100, Math.max(0, this.state.mood + Math.round((delta.mood ?? 0) / 3)));
    for (const d of DIMS) {
      const v = delta.dims?.[d];
      if (typeof v === 'number' && Number.isFinite(v)) this.state.dims[d] = Math.min(1, Math.max(0, this.state.dims[d] + Math.min(0.6, Math.max(-0.6, v))));
    }
    if (delta.reason) this.state.reason = delta.reason.slice(0, 60);
    this.save();
  }

  /** 当前显著的情绪，强度从高到低 */
  notable(): { dim: Dim; v: number }[] {
    this.decay();
    return DIMS.map((dim) => ({ dim, v: this.state.dims[dim] })).filter((x) => x.v >= SHOW_AT).sort((a, b) => b.v - a.v);
  }

  /**
   * 要不要告诉模型她现在的心情：状态变了才说（同一状态只说一次），每天最多 6 次。
   * 文案允许她随新话题改变反应，不把角色钉死。
   */
  describe(): string | undefined {
    const top = this.notable().slice(0, 2);
    const low = this.state.mood < 50;
    if (!top.length && !low) { this.state.injectedSig = undefined; return undefined; }
    const sig = top.map((x) => x.dim).join('+') + (low ? '|低' : '');
    if (sig === this.state.injectedSig) return undefined;
    const day = new Date(this.now()).toDateString();
    if (this.state.injectedDay !== day) { this.state.injectedDay = day; this.state.injectedCount = 0; }
    if ((this.state.injectedCount ?? 0) >= DAILY_MAX) return undefined;
    this.state.injectedSig = sig;
    this.state.injectedCount = (this.state.injectedCount ?? 0) + 1;
    this.save();
    const parts = top.map((x) => DESC[x.dim]);
    if (low && !top.some((x) => x.dim === '低落')) parts.push('你整体情绪偏低，不用硬撑着热情');
    const why = this.state.reason ? `（起因：${this.state.reason}）` : '';
    return `你此刻的心情：${parts.join('；')}${why}。这只是底色，遇到新话题可以自然地变化，别每句都提。`;
  }

  /** 给界面用的粗略心情，-1..1 */
  valence(): number {
    this.decay();
    return Math.max(-1, Math.min(1, (this.state.mood - BASELINE) / 30 + this.state.dims.开心 * 0.5 - this.state.dims.低落 * 0.5));
  }
}
