/**
 * 音色库体检：一个目录里的 wav（24k/16k 单声道 16 位），用声纹模型算两两相似度（越高越难分清），再估平均音高。
 * 用法：VOICES_DIR=~/Music/breeze-tts2/voicelib npm run e2e voice-lib（VOICES_JSON=out.json 另存结果）
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SpeakerEncoder } from '../src/core/speaker/encoder';
import { DEFAULT_SPEAKER_MODEL } from '../src/core/speaker';
import { trimSpeech } from '../src/core/speaker/audio';

const dir = (process.env.VOICES_DIR ?? '').replace(/^~\//, os.homedir() + '/');
if (!dir) throw new Error('要给 VOICES_DIR');

function readWav(file: string): { rate: number; x: Float32Array } {
  const b = readFileSync(file);
  let p = 12, rate = 24000, data: Buffer | undefined;
  while (p + 8 <= b.length) {
    const id = b.toString('ascii', p, p + 4), n = b.readUInt32LE(p + 4);
    if (id === 'fmt ') rate = b.readUInt32LE(p + 12);
    if (id === 'data') { data = b.subarray(p + 8, p + 8 + n); break; }
    p += 8 + n + (n & 1);
  }
  if (!data) throw new Error(`${file} 没有 data 段`);
  const x = new Float32Array(data.length >> 1);
  for (let i = 0; i < x.length; i++) x[i] = data.readInt16LE(i * 2) / 32768;
  return { rate, x };
}

const to16k = (x: Float32Array, rate: number) => {
  if (rate === 16000) return x;
  const n = Math.floor((x.length * 16000) / rate), y = new Float32Array(n), k = rate / 16000;
  for (let i = 0; i < n; i++) { const t = i * k, j = Math.floor(t), f = t - j; y[i] = x[j] * (1 - f) + (x[j + 1] ?? x[j]) * f; }
  return y;
};

/** 平均音高：40ms 一帧做自相关，取有声帧的中位数（Hz） */
function pitch(x: Float32Array, rate = 16000): number {
  const win = Math.round(rate * 0.04), lo = Math.round(rate / 500), hi = Math.round(rate / 60), f0: number[] = [];
  for (let s = 0; s + win + hi < x.length; s += win) {
    let e = 0;
    for (let i = 0; i < win; i++) e += x[s + i] * x[s + i];
    if (e / win < 1e-4) continue;
    let best = 0, lag = 0;
    for (let L = lo; L <= hi; L++) {
      let c = 0;
      for (let i = 0; i < win; i++) c += x[s + i] * x[s + i + L];
      if (c > best) { best = c; lag = L; }
    }
    if (best / e > 0.5 && lag) f0.push(rate / lag);
  }
  f0.sort((a, b) => a - b);
  return f0.length ? f0[f0.length >> 1] : 0;
}

const enc = new SpeakerEncoder(path.join(process.cwd(), DEFAULT_SPEAKER_MODEL));
const files = readdirSync(dir).filter((f) => f.endsWith('.wav')).sort();
const items = files.map((f) => {
  const { rate, x } = readWav(path.join(dir, f));
  const y = to16k(x, rate);
  return { name: f.replace(/\.wav$/, ''), emb: enc.embed(trimSpeech(y)), f0: pitch(y), sec: y.length / 16000 };
});
const cos = (a: Float32Array, b: Float32Array) => { let d = 0, na = 0, nb = 0; for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; } return d / Math.sqrt(na * nb); };

const w = Math.max(...items.map((i) => i.name.length));
console.log(`${''.padEnd(w)}  音高   ${items.map((i) => i.name.slice(0, 6).padStart(7)).join('')}`);
for (const a of items) console.log(`${a.name.padEnd(w)}  ${a.f0.toFixed(0).padStart(3)}Hz ${items.map((b) => (a === b ? '     - ' : cos(a.emb, b.emb).toFixed(2).padStart(7))).join('')}`);
const pairs = items.flatMap((a, i) => items.slice(i + 1).map((b) => ({ a: a.name, b: b.name, s: cos(a.emb, b.emb) }))).sort((x, y) => y.s - x.s);
console.log('\n最难分清的几对：' + pairs.slice(0, 5).map((p) => `${p.a}/${p.b} ${p.s.toFixed(2)}`).join('，'));
if (process.env.VOICES_JSON) writeFileSync(process.env.VOICES_JSON, JSON.stringify({ items: items.map(({ name, f0, sec }) => ({ name, f0, sec })), pairs }, null, 2));
