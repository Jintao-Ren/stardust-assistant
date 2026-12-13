import { estimateSnr, trimSpeech, RATE } from './audio';
import { decide, type Thresholds, type Who } from './decide';
import { Enroller } from './enroll';
import { SpeakerEncoder } from './encoder';
import { ProfileStore } from './profiles';

/** 真人校准的分析：用本人各种条件下的录音和“冒认者”录音，求出真实的分数分布和推荐阈值 */
export interface Clip {
  id: string;
  role: 'owner' | 'other' | 'tv';
  condition: string;
  kind: 'enroll' | 'sentence' | 'wake' | 'tvonly';
  who?: string;
  samples: Float32Array;
}

/** 补充的冒认者音频（合成音色、公开录音），没有真人冒认者时用来兜底 */
export interface ExtraImpostors { name: string; windows: Float32Array[] }

interface Row { group: string; kind: 'sentence' | 'wake'; score: number; snr?: number; sec: number }
export interface Dist { n: number; mean: number; sd: number; min: number; p1: number; p5: number; p50: number; max: number }
export interface Result {
  recommended: Required<Pick<Thresholds, 'hi' | 'lo' | 'hiMid' | 'loMid' | 'hiLow' | 'loLow' | 'wakeLo'>>;
  warnings: string[];
  owner: Record<string, Dist>;
  impostors: Record<string, Dist>;
  report: string;
}

export const quantile = (a: number[], q: number) => {
  if (!a.length) return NaN;
  const s = [...a].sort((x, y) => x - y), i = (s.length - 1) * q, lo = Math.floor(i), hi = Math.ceil(i);
  return s[lo] + (s[hi] - s[lo]) * (i - lo);
};
export function dist(a: number[]): Dist {
  const n = a.length, mean = a.reduce((x, y) => x + y, 0) / Math.max(1, n);
  const sd = Math.sqrt(a.reduce((x, y) => x + (y - mean) ** 2, 0) / Math.max(1, n));
  return { n, mean, sd, min: Math.min(...a), p1: quantile(a, 0.01), p5: quantile(a, 0.05), p50: quantile(a, 0.5), max: Math.max(...a) };
}
const f2 = (v: number) => (Number.isFinite(v) ? v.toFixed(2) : '—');
const pct = (n: number, d: number) => (d ? `${((n / d) * 100).toFixed(0)}%` : '—');
const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));
const bin = (snr?: number): 'high' | 'mid' | 'low' => (snr === undefined || snr >= 15 ? 'high' : snr >= 8 ? 'mid' : 'low');
const DEFAULT_THR = { hi: 0.6, lo: 0.4 };

export function analyze(clips: Clip[], enc: SpeakerEncoder, extras: ExtraImpostors[] = []): Result {
  const warnings: string[] = [];

  // ---- 1. 用注册句子建主人声纹（与应用里的注册流程一致）----
  const en = clips.filter((c) => c.kind === 'enroll');
  if (en.length < 3) throw new Error(`注册句子只有 ${en.length} 句，至少需要 3 句`);
  const enroller = new Enroller(enc);
  en.forEach((c, i) => {
    const r = enroller.check(c.samples);
    if (r.ok) enroller.accept(r.emb);
    else { warnings.push(`注册第 ${i + 1} 句在应用里会被要求重念（${r.hint}）；校准里仍然使用它`); enroller.accept(enc.embed(trimSpeech(c.samples))); }
  });
  const { profile, looMean } = enroller.finish('calibration');
  if (looMean < 0.6) warnings.push(`注册句子之间的一致性偏低（留一 ${looMean.toFixed(2)}），建议在更安静的环境重录`);
  const store = new ProfileStore();
  store.put(profile);

  const scoreOf = (x: Float32Array): { score: number; snr?: number; sec: number } | undefined => {
    const sp = trimSpeech(x);
    if (sp.length < 0.3 * RATE) return undefined;
    return { score: store.score(profile, enc.embed(sp)), snr: estimateSnr(x), sec: sp.length / RATE };
  };

  // ---- 2. 给所有录音打分 ----
  const own: Row[] = [], imp: Row[] = [];
  for (const c of clips) {
    if (c.kind === 'enroll') continue;
    if (c.kind === 'tvonly') {
      const W = 3 * RATE; // 把每段电视录音切成 3 秒的窗口，像一句话那样去比
      for (let o = 0; o + 1.5 * RATE <= c.samples.length; o += W) { const r = scoreOf(c.samples.slice(o, o + W)); if (r) imp.push({ group: '只有电视', kind: 'sentence', ...r }); }
      continue;
    }
    const r = scoreOf(c.samples);
    if (!r) { warnings.push(`${c.id} 太短或没有声音，已忽略`); continue; }
    (c.role === 'owner' ? own : imp).push({ group: c.role === 'owner' ? c.condition : `${c.condition}${c.who ? `（${c.who}）` : ''}`, kind: c.kind === 'wake' ? 'wake' : 'sentence', ...r });
  }
  const realImp = imp.length;
  for (const e of extras) for (const w of e.windows) { const r = scoreOf(w); if (r) imp.push({ group: e.name, kind: 'sentence', ...r }); }
  const realOther = imp.filter((r) => r.group.startsWith('他人')).length;
  if (!realOther) warnings.push('没有录“另一个人”的冒认数据：hi 只由电视人声和合成/公开录音决定，对真人冒认的把握不足。找家人或同事录一组会更可靠');
  if (!realImp) warnings.push('没有任何真实的冒认录音');

  const ownS = own.filter((r) => r.kind === 'sentence'), ownW = own.filter((r) => r.kind === 'wake');
  if (ownS.length < 15) warnings.push(`本人普通语句只有 ${ownS.length} 条，分布估计会比较粗`);

  // ---- 3. 求阈值 ----
  // lo：本人的分数几乎不会低于它（只留 ~1% 的误判为他人）；hi：高于所有冒认者分数再加 0.03 的余量
  const lowQ = (rows: Row[]) => (rows.length >= 30 ? quantile(rows.map((r) => r.score), 0.01) : Math.min(...rows.map((r) => r.score)));
  const lo = clamp(lowQ(ownS) - 0.03, 0.15, 0.45);
  const maxImp = (rows: Row[]) => (rows.length ? Math.max(...rows.map((r) => r.score)) : -Infinity);
  const hi = Math.max(maxImp(imp) + 0.03, lo + 0.1);
  if (hi > quantile(ownS.map((r) => r.score), 0.5)) warnings.push(`冒认者的最高分（${f2(maxImp(imp))}）接近本人的中位数（${f2(quantile(ownS.map((r) => r.score), 0.5))}）：这套设置下很难既不被冒认又让本人顺畅通过，需要更好的麦克风/环境或更多注册样本`);

  const med = (rows: Row[]) => quantile(rows.map((r) => r.score), 0.5);
  const byBin = (rows: Row[], b: ReturnType<typeof bin>) => rows.filter((r) => bin(r.snr) === b);
  const shiftFor = (b: 'mid' | 'low', fallback: number) => {
    const o = byBin(ownS, b), h = byBin(ownS, 'high');
    return o.length >= 4 && h.length >= 4 ? clamp(med(o) - med(h), -0.3, 0) : fallback;
  };
  const binThr = (b: 'mid' | 'low') => {
    const o = byBin(ownS, b), i = byBin(imp, b);
    const sh = shiftFor(b, b === 'mid' ? -0.08 : -0.15);
    const loB = o.length >= 4 ? clamp(lowQ(o) - 0.03, 0.1, lo) : clamp(lo + sh * 0.5, 0.1, lo);
    const hiB = i.length >= 3 ? Math.max(maxImp(i) + 0.03, loB + 0.08) : Math.max(hi + sh, loB + 0.08);
    return { hi: Math.min(hiB, hi), lo: loB };
  };
  const mid = binThr('mid'), low = binThr('low');
  const wakeLo = ownW.length >= 4 ? clamp(lowQ(ownW) - 0.03, 0.1, lo) : lo;
  if (ownW.length < 4) warnings.push('唤醒词录音太少，唤醒词校验沿用 lo');
  const rec = { hi: +hi.toFixed(2), lo: +lo.toFixed(2), hiMid: +mid.hi.toFixed(2), loMid: +mid.lo.toFixed(2), hiLow: +low.hi.toFixed(2), loLow: +low.lo.toFixed(2), wakeLo: +wakeLo.toFixed(2) };

  // ---- 4. 报告 ----
  const group = (rows: Row[]) => { const m: Record<string, Row[]> = {}; for (const r of rows) (m[r.group + (r.kind === 'wake' && !r.group.includes('唤醒词') ? '·唤醒词' : '')] ??= []).push(r); return m; };
  const classify = (r: Row, t: Thresholds, wake: boolean): Who => decide(r.score, r.snr, r.sec, wake && t.wakeLo !== undefined ? { ...t, lo: t.wakeLo, loMid: t.wakeLo, loLow: t.wakeLo } : t, wake ? 0.5 : undefined).who;
  const tally = (rows: Row[], t: Thresholds) => {
    const c = { owner: 0, unsure: 0, other: 0 };
    for (const r of rows) c[classify(r, t, r.kind === 'wake')]++;
    return c;
  };
  const ownG = group(own), impG = group(imp);
  const L: string[] = ['# 声纹真人校准报告', ''];
  if (warnings.length) L.push('## 需要注意', ...warnings.map((w) => `- ${w}`), '');
  L.push(`注册：${en.length} 句，留一一致性 ${looMean.toFixed(2)}。分数 = 与主人声纹最像的 3 个嵌入的平均余弦相似度。`, '');
  L.push('## 本人的分数分布', '', '| 条件 | 条数 | 平均±标准差 | 最低 | 5% 分位 | 中位 | 估计信噪比 | 默认阈值下：主人/不确定/他人 | 推荐阈值下 |', '|---|---|---|---|---|---|---|---|---|');
  const ownerDist: Record<string, Dist> = {};
  for (const [g, rows] of Object.entries(ownG)) {
    const d = dist(rows.map((r) => r.score)); ownerDist[g] = d;
    const snrs = rows.map((r) => r.snr).filter((v): v is number => v !== undefined);
    const a = tally(rows, DEFAULT_THR), b = tally(rows, rec);
    L.push(`| ${g} | ${d.n} | ${f2(d.mean)}±${f2(d.sd)} | ${f2(d.min)} | ${f2(d.p5)} | ${f2(d.p50)} | ${snrs.length ? `${(snrs.reduce((x, y) => x + y, 0) / snrs.length).toFixed(0)} dB` : '—'} | ${a.owner}/${a.unsure}/${a.other} | ${b.owner}/${b.unsure}/${b.other} |`);
  }
  L.push('', '## 冒认者（别人 / 电视 / 合成）', '', '| 来源 | 条数 | 平均 | 最高 | 默认阈值下：被当成主人/不确定/他人 | 推荐阈值下 |', '|---|---|---|---|---|---|');
  const impDist: Record<string, Dist> = {};
  for (const [g, rows] of Object.entries(impG)) {
    const d = dist(rows.map((r) => r.score)); impDist[g] = d;
    const a = tally(rows, DEFAULT_THR), b = tally(rows, rec);
    L.push(`| ${g} | ${d.n} | ${f2(d.mean)} | ${f2(d.max)} | ${a.owner}/${a.unsure}/${a.other} | ${b.owner}/${b.unsure}/${b.other} |`);
  }
  const allImp = tally(imp, rec), allOwnS = tally(ownS, rec);
  L.push('', '## 推荐阈值', '', '```json', JSON.stringify({ speaker: rec }, null, 2), '```', '',
    `- 本人普通语句（${ownS.length} 条）：直接判主人 ${pct(allOwnS.owner, ownS.length)}，不确定 ${pct(allOwnS.unsure, ownS.length)}，**误判为他人 ${pct(allOwnS.other, ownS.length)}**。`,
    `- 冒认者（${imp.length} 条）：**被当成主人 ${allImp.owner} 条**（${pct(allImp.owner, imp.length)}；按“三法则”，零误认时 95% 置信的上限约 ${imp.length ? `${(300 / imp.length).toFixed(1)}%` : '—'}），不确定 ${pct(allImp.unsure, imp.length)}，判为他人 ${pct(allImp.other, imp.length)}。`,
    `- 不确定区间不是错误：应用里“不确定”按上下文处理（对话中沿用主人），高风险操作要求按钮确认。`,
    `- 唤醒词（${ownW.length} 条）：本人 ${tally(ownW, rec).other} 条会被拦（wakeLo=${rec.wakeLo}）。`, '',
    '依据：lo = 本人分数 1% 分位 − 0.03；hi = 全部冒认者最高分 + 0.03（且至少比 lo 高 0.10）；信噪比 8–15 dB / <8 dB 两档用该档内的实测分布单独求，样本不足时按本人分数的下移量推算。样本越少，余量应越大。');
  return { recommended: rec, warnings, owner: ownerDist, impostors: impDist, report: L.join('\n') };
}

/** 把推荐阈值写进配置文件的 speaker 段（保留其他字段，先备份） */
export function applyThresholds(fs: { readFileSync(p: string, e: 'utf8'): string; writeFileSync(p: string, d: string): void }, file: string, rec: Result['recommended']) {
  const raw = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(`${file}.bak`, raw);
  const cfg = JSON.parse(raw);
  cfg.speaker = { ...(cfg.speaker ?? {}), ...rec };
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + '\n');
}
