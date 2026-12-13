// 声纹原型评测（离线）：比较 sherpa-onnx 的说话人嵌入模型在短句上的可靠度，并给出阈值参考。
// 运行：npm run e2e speaker-proto        （需要 models/speaker 下的模型，见 docs/SPEAKER.md；TTS 音频会缓存）
// 数据：① 豆包 TTS 的多个音色（可控、能大量生成，但同一音色高度一致，比真人乐观）
//       ② sherpa-onnx 自带的 3 位真人录音（样本极少，只做验证）
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../src/core/config';
import { TtsClient } from '../src/core/volc/tts';

const sherpa = require('sherpa-onnx-node');
const ROOT = path.join(process.cwd(), 'models/speaker');
const MODELS = (process.env.SPK_MODELS ?? '3dspeaker_speech_campplus_sv_zh-cn_16k-common,3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced,3dspeaker_speech_eres2net_base_200k_sv_zh-cn_16k-common,3dspeaker_speech_eres2netv2_sv_zh-cn_16k-common,wespeaker_zh_cnceleb_resnet34').split(',');
const VOICES = 'zh_female_vv_uranus_bigtts,zh_male_m191_uranus_bigtts,zh_female_xiaohe_uranus_bigtts,zh_female_tianmeixiaoyuan_uranus_bigtts,zh_female_sophie_uranus_bigtts,zh_male_dayi_uranus_bigtts,zh_female_mizai_uranus_bigtts,zh_female_jitangnv_uranus_bigtts,zh_female_meilinvyou_uranus_bigtts,zh_female_liuchangnv_uranus_bigtts,zh_male_ruyayichen_uranus_bigtts,zh_male_shaonianzixin_uranus_bigtts,zh_female_cancan_uranus_bigtts'.split(',');
// 前 3 句用来注册（较长），其余用来测试（长短不一）
const SENTENCES = [
  '今天天气真不错，我想下午出去走一走，顺便买点水果回来。',
  '我最近在学做饭，昨天试着做了一道红烧排骨，味道还可以。',
  '你能帮我看看桌面上有哪些文件吗，我想整理一下。',
  '现在几点了', '帮我打开浏览器', '明天提醒我开会', '你好呀，今天过得怎么样',
  '把下载文件夹里的图片整理一下', '我有点累了，想休息一会儿', '播放一首轻松的音乐', '周末我们去爬山吧', '帮我查一下明天的天气',
];
const ENROLL_N = 3;
const DURATIONS = [1, 1.5, 2, 3, 0]; // 0 = 整句
const CONDITIONS: { name: string; snr?: number; rate?: number }[] = [
  { name: '干净' }, { name: '语速+40%', rate: 40 }, { name: '噪声 15dB', snr: 15 }, { name: '噪声 5dB', snr: 5 },
];

const cfg = loadConfig(path.join(process.cwd(), 'config/volc.local.json'));

// ---------- 数据 ----------
async function synth(voice: string, text: string, rate: number): Promise<Float32Array> {
  const file = path.join(ROOT, 'tts-cache', `${voice}.${rate}.${Buffer.from(text).toString('hex').slice(0, 24)}.f32`);
  if (existsSync(file)) { const b = readFileSync(file); return new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4).slice(); }
  const tts = new TtsClient({ ...cfg.tts, voice, speechRate: rate }, 16000);
  const s = tts.newSession(); const bufs: Uint8Array[] = [];
  const done = new Promise<void>((res, rej) => { s.onEnd = res; s.onError = rej; });
  s.onAudio = (b) => bufs.push(b); s.sendText(text); s.finish(); await done; tts.close();
  const pcm = Buffer.concat(bufs);
  const i16 = new Int16Array(pcm.buffer, pcm.byteOffset, Math.floor(pcm.length / 2));
  const f = Float32Array.from(i16, (v) => v / 32768);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, Buffer.from(f.buffer));
  return f;
}

const rms = (x: Float32Array) => Math.sqrt(x.reduce((s, v) => s + v * v, 0) / Math.max(1, x.length));
/** 去掉开头静音，并截取前 sec 秒（0 = 整句） */
function crop(x: Float32Array, sec: number): Float32Array {
  const fr = 320; let peak = 0;
  for (let i = 0; i + fr <= x.length; i += fr) peak = Math.max(peak, rms(x.subarray(i, i + fr)));
  let start = 0;
  for (let i = 0; i + fr <= x.length; i += fr) if (rms(x.subarray(i, i + fr)) > peak * 0.1) { start = i; break; }
  const body = x.subarray(start);
  return sec ? body.slice(0, Math.min(body.length, Math.round(sec * 16000))) : body.slice();
}
let seed = 12345;
const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());
function noisy(x: Float32Array, snr?: number) {
  if (snr === undefined) return x;
  const sigma = rms(x) / 10 ** (snr / 20);
  return Float32Array.from(x, (v) => v + gauss() * sigma);
}

// ---------- 嵌入与评分 ----------
function makeExtractor(model: string) {
  return new sherpa.SpeakerEmbeddingExtractor({ model: path.join(ROOT, `${model}.onnx`), numThreads: 2, debug: false, provider: 'cpu' });
}
function embed(ex: any, x: Float32Array): Float32Array {
  const st = ex.createStream();
  st.acceptWaveform({ sampleRate: 16000, samples: x });
  st.inputFinished();
  const e: Float32Array = ex.compute(st);
  const n = Math.sqrt(e.reduce((s, v) => s + v * v, 0)) || 1;
  return Float32Array.from(e, (v) => v / n);
}
const cos = (a: Float32Array, b: Float32Array) => a.reduce((s, v, i) => s + v * b[i], 0);
function template(embs: Float32Array[]) {
  const m = new Float32Array(embs[0].length);
  for (const e of embs) for (let i = 0; i < m.length; i++) m[i] += e[i];
  const n = Math.sqrt(m.reduce((s, v) => s + v * v, 0)) || 1;
  return m.map((v) => v / n);
}

interface Stat { eer: number; thr: number; gen: number; imp: number; frrAt1: number; thrAt1: number; nG: number; nI: number }
function stats(gen: number[], imp: number[]): Stat {
  const all = [...new Set([...gen, ...imp])].sort((a, b) => a - b);
  let best = { d: 2, eer: 1, thr: 0 }; let frrAt1 = 1, thrAt1 = 1;
  for (const t of all) {
    const frr = gen.filter((s) => s < t).length / gen.length, far = imp.filter((s) => s >= t).length / imp.length;
    if (Math.abs(frr - far) < best.d) best = { d: Math.abs(frr - far), eer: (frr + far) / 2, thr: t };
    if (far <= 0.01 && frr < frrAt1) { frrAt1 = frr; thrAt1 = t; }
  }
  const mean = (a: number[]) => a.reduce((s, v) => s + v, 0) / a.length;
  return { eer: best.eer, thr: best.thr, gen: mean(gen), imp: mean(imp), frrAt1, thrAt1, nG: gen.length, nI: imp.length };
}
const pct = (v: number) => `${(v * 100).toFixed(1)}%`;

async function main() {
  // 1) 生成/读取 TTS 数据（并行 4 路）
  const rates = [0, 40];
  const data = new Map<string, Float32Array>(); // `${voice}|${rate}|${i}`
  const jobs = VOICES.flatMap((v) => rates.flatMap((r) => SENTENCES.map((_, i) => ({ v, r, i }))));
  let next = 0, failed = new Set<string>();
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (next < jobs.length) {
      const j = jobs[next++];
      try { data.set(`${j.v}|${j.r}|${j.i}`, await synth(j.v, SENTENCES[j.i], j.r)); } catch { failed.add(j.v); }
    }
  }));
  const voices = VOICES.filter((v) => !failed.has(v));
  console.log(`TTS 音色 ${voices.length} 个可用（失败：${[...failed].join(',') || '无'}）`);

  const real: Record<string, { enroll: Float32Array[]; test: Float32Array[] }> = {};
  for (const [name, n] of [['fangjun', [3, 2]], ['leijun', [2, 3]], ['liudehua', [2, 2]]] as const) {
    const rd = (f: string) => Float32Array.from(sherpa.readWave(path.join(ROOT, 'wav', f)).samples as Float32Array);
    real[name] = { enroll: Array.from({ length: n[0] }, (_, i) => rd(`${name}-sr-${i + 1}.wav`)), test: Array.from({ length: n[1] }, (_, i) => rd(`${name}-test-sr-${i + 1}.wav`)) };
  }

  const lines: string[] = [];
  const out = (s = '') => { console.log(s); lines.push(s); };

  for (const model of MODELS) {
    if (!existsSync(path.join(ROOT, `${model}.onnx`))) { out(`（跳过 ${model}：模型文件不存在）`); continue; }
    const ex = makeExtractor(model);
    const t0 = performance.now(); embed(ex, crop(data.get(`${voices[0]}|0|0`)!, 3)); embed(ex, crop(data.get(`${voices[0]}|0|1`)!, 3));
    const ms = (performance.now() - t0) / 2;

    // 去重：不同音色名可能回落到同一个声音
    const first = new Map(voices.map((v) => [v, embed(ex, crop(data.get(`${v}|0|3`)!, 0))]));
    const keep: string[] = [];
    for (const v of voices) if (!keep.some((k) => cos(first.get(k)!, first.get(v)!) > 0.9)) keep.push(v);

    out(`\n### ${model}（维度 ${ex.dim}，单次嵌入约 ${ms.toFixed(0)} ms；去重后 ${keep.length}/${voices.length} 个不同音色）`);
    const tmpl = new Map(keep.map((v) => [v, template(Array.from({ length: ENROLL_N }, (_, i) => embed(ex, crop(data.get(`${v}|0|${i}`)!, 0))))]));

    out('| 条件 | 时长 | EER | EER 阈值 | 本人均分 | 他人均分 | FAR≤1% 时拒绝本人 | 对应阈值 |');
    out('|---|---|---|---|---|---|---|---|');
    for (const c of CONDITIONS) for (const d of DURATIONS) {
      const gen: number[] = [], imp: number[] = [];
      for (const v of keep) for (let i = ENROLL_N; i < SENTENCES.length; i++) {
        const x = noisy(crop(data.get(`${v}|${c.rate ?? 0}|${i}`)!, d), c.snr);
        if (x.length < 8000) continue; // 不足 0.5 秒的不测
        const e = embed(ex, x);
        for (const u of keep) (u === v ? gen : imp).push(cos(e, tmpl.get(u)!));
      }
      const s = stats(gen, imp);
      out(`| ${c.name} | ${d ? `${d}s` : '整句'} | ${pct(s.eer)} | ${s.thr.toFixed(2)} | ${s.gen.toFixed(2)} | ${s.imp.toFixed(2)} | ${pct(s.frrAt1)} | ${s.thrAt1.toFixed(2)} |`);
    }

    // 真人（3 人，极少）
    const rt = new Map(Object.entries(real).map(([n, r]) => [n, template(r.enroll.map((x) => embed(ex, crop(x, 0))))]));
    out('\n真人 3 位（sherpa-onnx 自带的公开测试录音，样本极少，只作验证）：');
    out('| 时长 | EER | EER 阈值 | 本人均分 | 他人均分 | 本人最低 | 他人最高 |');
    out('|---|---|---|---|---|---|---|');
    for (const d of [1, 2, 3, 0]) {
      const gen: number[] = [], imp: number[] = [];
      for (const [n, r] of Object.entries(real)) for (const t of r.test) {
        const e = embed(ex, crop(t, d));
        for (const [u, tp] of rt) (u === n ? gen : imp).push(cos(e, tp));
      }
      const s = stats(gen, imp);
      out(`| ${d ? `${d}s` : '整句'} | ${pct(s.eer)} | ${s.thr.toFixed(2)} | ${s.gen.toFixed(2)} | ${s.imp.toFixed(2)} | ${Math.min(...gen).toFixed(2)} | ${Math.max(...imp).toFixed(2)} |`);
    }
  }
  writeFileSync(path.join(ROOT, 'proto-results.md'), lines.join('\n'));
}
main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
