// 校准分析流水线的自测：用 TTS 缓存音频合成一份“假的校准录音”（本人 A；他人 B/C；电视背景用 C+B 混音），跑完整分析。
// npm run e2e calibrate-selftest（需要先跑过 speaker-proto 生成 TTS 缓存）
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { applyThresholds, analyze, type Clip } from '../src/core/speaker/calibrate';
import { STAGES } from '../src/core/speaker/calibration-plan';
import { trimSpeech } from '../src/core/speaker/audio';
import { SpeakerEncoder } from '../src/core/speaker/encoder';
import { DEFAULT_SPEAKER_MODEL } from '../src/core/speaker';
import { decide } from '../src/core/speaker/decide';

let failed = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? '✓' : '✗'} ${msg}`); if (!ok) failed++; };
const ROOT = path.join(process.cwd(), 'models/speaker');
if (!existsSync(path.join(ROOT, 'tts-cache'))) { console.log('缺少 TTS 缓存，先跑 npm run e2e speaker-proto'); process.exit(0); }

const SENT = [
  '今天天气真不错，我想下午出去走一走，顺便买点水果回来。', '我最近在学做饭，昨天试着做了一道红烧排骨，味道还可以。', '你能帮我看看桌面上有哪些文件吗，我想整理一下。',
  '现在几点了', '帮我打开浏览器', '明天提醒我开会', '你好呀，今天过得怎么样', '把下载文件夹里的图片整理一下', '我有点累了，想休息一会儿', '播放一首轻松的音乐', '周末我们去爬山吧', '帮我查一下明天的天气',
];
const A = 'zh_female_vv_uranus_bigtts', B = 'zh_male_m191_uranus_bigtts', C = 'zh_female_xiaohe_uranus_bigtts';
const load = (v: string, i: number) => { const b = readFileSync(path.join(ROOT, 'tts-cache', `${v}.0.${Buffer.from(SENT[i]).toString('hex').slice(0, 24)}.f32`)); return new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4).slice(); };
let seed = 3; const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32 - 0.5; };
const rmsOf = (x: Float32Array) => Math.sqrt(x.reduce((s, v) => s + v * v, 0) / Math.max(1, x.length));
/** 录音片段：前 0.6 秒底噪 + 说话 + 0.5 秒尾巴；可指定音量、背景（另一路音频）和噪声信噪比 */
function recording(x: Float32Array, o: { snr?: number; gain?: number; bg?: Float32Array; bgDb?: number } = {}) {
  const body = trimSpeech(x), g = o.gain ?? 1, n = 9600 + body.length + 8000, out = new Float32Array(n);
  const sigma = o.snr !== undefined ? (rmsOf(body) * g) / 10 ** (o.snr / 20) : 0.0005;
  const bgS = o.bg ? (rmsOf(o.bg) > 0 ? (rmsOf(body) * g * 10 ** ((o.bgDb ?? -6) / 20)) / rmsOf(trimSpeech(o.bg)) : 0) : 0;
  for (let i = 0; i < n; i++) out[i] = (i >= 9600 && i < 9600 + body.length ? body[i - 9600] * g : 0) + (rnd() + rnd()) * sigma * 1.7 + (o.bg ? o.bg[i % o.bg.length] * bgS : 0);
  return out;
}

const clips: Clip[] = [];
const add = (id: string, role: Clip['role'], condition: string, kind: Clip['kind'], samples: Float32Array, who?: string) => clips.push({ id, role, condition, kind, samples, who });
const tvTrack = new Float32Array([...load(C, 1), ...load(B, 2), ...load(C, 2)]);
[0, 1, 2, 7, 8].forEach((s, i) => add(`enroll-${i}`, 'owner', 'enroll', 'enroll', recording(load(A, s), { snr: 35 })));
[3, 4, 5, 6, 9, 10, 11, 3].forEach((s, i) => add(`q-${i}`, 'owner', '安静·正常', 'sentence', recording(load(A, s), { snr: 35 })));
[3, 4, 5, 6, 9, 10].forEach((s, i) => add(`far-${i}`, 'owner', '较远', 'sentence', recording(load(A, s), { gain: 0.3, snr: 18 })));
[3, 4, 5, 6, 9, 10].forEach((s, i) => add(`soft-${i}`, 'owner', '轻声', 'sentence', recording(load(A, s), { gain: 0.4, snr: 22 })));
[3, 4, 5, 6, 9, 10, 11, 3].forEach((s, i) => add(`tv-${i}`, 'owner', '电视背景', 'sentence', recording(load(A, s), { snr: 40, bg: tvTrack, bgDb: -9 })));
[3, 4, 5, 6, 9, 10].forEach((s, i) => add(`noise-${i}`, 'owner', '其他噪声', 'sentence', recording(load(A, s), { snr: 9 })));
['你好呀，今天过得怎么样', '周末我们去爬山吧', '帮我打开浏览器', '播放一首轻松的音乐', '明天提醒我开会', '现在几点了', '帮我查一下明天的天气', '我有点累了，想休息一会儿'].forEach((_, i) => add(`wake-${i}`, 'owner', '唤醒词·正常', 'wake', recording(load(A, 6).slice(0, 14000), { snr: 30 })));
for (let i = 0; i < 5; i++) add(`tvonly-${i}`, 'tv', '只有电视', 'tvonly', recording(tvTrack.slice(i * 20000, i * 20000 + 96000), { snr: 40 }));
[3, 4, 5, 6, 9, 10, 11, 3].forEach((s, i) => add(`oq-${i}`, 'other', '他人·安静', 'sentence', recording(load(i % 2 ? B : C, s), { snr: 35 }), i % 2 ? '男声' : '女声'));
[3, 4, 5, 6].forEach((s, i) => add(`otv-${i}`, 'other', '他人·电视背景', 'sentence', recording(load(B, s), { snr: 40, bg: tvTrack, bgDb: -9 }), '男声'));

const enc = new SpeakerEncoder(path.join(process.cwd(), DEFAULT_SPEAKER_MODEL));
const res = analyze(clips, enc, []);
console.log(res.report.split('\n').slice(0, 40).join('\n') + '\n…');
const r = res.recommended;
check(Object.keys(res.owner).length >= 6, `本人按条件分组：${Object.keys(res.owner).join('、')}`);
check(r.hi > r.lo + 0.09 && r.lo > 0.1 && r.lo < 0.5, `推荐阈值合理：hi=${r.hi} lo=${r.lo} hiMid=${r.hiMid} loMid=${r.loMid} hiLow=${r.hiLow} loLow=${r.loLow} wakeLo=${r.wakeLo}`);
check(r.hiLow <= r.hiMid && r.hiMid <= r.hi && r.loLow <= r.loMid && r.loMid <= r.lo, '噪声档的阈值依次放宽');
const imp = Object.values(res.impostors).map((d) => d.max);
check(imp.length >= 2 && r.hi > Math.max(...imp), `hi（${r.hi}）高于所有冒认者的最高分（${Math.max(...imp).toFixed(2)}）`);
check(/推荐阈值/.test(res.report) && /三法则/.test(res.report) && /需要注意|本人的分数分布/.test(res.report), '报告包含分布、推荐阈值与置信度说明');
check(decide(0.5, 30, 2, r).who !== undefined && decide(r.hiLow + 0.01, 5, 2, r).who === 'owner', '推荐阈值能被 decide() 使用（噪声档 hiLow 生效）');
// 应用到配置：保留其他字段并备份
const dir = mkdtempSync(path.join(tmpdir(), 'cal-'));
const cfg = path.join(dir, 'volc.local.json');
writeFileSync(cfg, JSON.stringify({ dsh: { apiKey: 'x' }, speaker: { guestWake: true } }));
applyThresholds({ readFileSync: (p, e) => readFileSync(p, e), writeFileSync }, cfg, r);
const out = JSON.parse(readFileSync(cfg, 'utf8'));
check(out.dsh.apiKey === 'x' && out.speaker.guestWake === true && out.speaker.hi === r.hi && existsSync(cfg + '.bak'), '写入配置：保留其他字段、合并 speaker 段、生成备份');
// 计划自检
check(STAGES.every((s) => s.prompts.length > 0) && new Set(STAGES.map((s) => s.id)).size === STAGES.length, `录音计划共 ${STAGES.length} 组、${STAGES.reduce((n, s) => n + s.prompts.length, 0)} 段，id 不重复`);
console.log(failed ? `\n${failed} 项失败` : '\n全部通过');
process.exit(failed ? 1 : 0);
