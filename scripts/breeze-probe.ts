/**
 * Breeze TTS 2 探针：按 config 里的 tts.breeze 连服务，像大模型出字那样一小段一小段喂文字，
 * 量首包延迟和实时率，存成 wav 并（macOS 上）播放。
 * 用法：npm run e2e breeze-probe（PROBE_TEXT=... 换句子，NO_PLAY=1 不播放）
 */
import { writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { loadConfig } from '../src/core/config';
import { BreezeTtsClient } from '../src/core/breeze/tts';
import { TTS_RATE } from '../src/core/volc/tts';

const cfg = loadConfig('config/volc.local.json');
if (!cfg.tts.breeze?.url) throw new Error('配置里没有 tts.breeze.url');
const text = process.env.PROBE_TEXT ?? '嗯，我在呢。今天过得怎么样？要是累了，就先歇一会儿，我陪你聊聊天。';

// PROBE_STREAM=grow/16 换流式分块，PROBE_PREBUFFER=0 关起播缓冲（对比用）
const [policy, frames] = (process.env.PROBE_STREAM ?? '').split('/');
const client = new BreezeTtsClient({ ...cfg.tts.breeze, ...(policy ? { stream: { policy: policy as 'grow' | 'fixed', framesPerEvent: Number(frames) } } : {}), ...(process.env.PROBE_PREBUFFER ? { prebufferMs: Number(process.env.PROBE_PREBUFFER) } : {}), ...(process.env.PROBE_MODEL ? { model: process.env.PROBE_MODEL } : {}) });
await client.warm();
await client.voicesReady;
const chunks: Uint8Array[] = [];
const t0 = performance.now();
let first = 0, playStart = 0, received = 0, gaps = 0, worst = 0;
await new Promise<void>((resolve, reject) => {
  const s = client.newSession();
  s.onAudio = (pcm) => {
    const now = performance.now();
    if (!first) { first = now - t0; playStart = now; }
    // 模拟播放器：第一块到了就开始播，之后手里的语音放完了下一块还没来就是断音
    const lead = (received / 2 / TTS_RATE) * 1000 - (now - playStart);
    if (received && lead < 0) { gaps++; worst = Math.min(worst, lead); }
    received += pcm.length;
    chunks.push(pcm);
  };
  s.onEnd = resolve;
  s.onError = reject;
  // 模拟大模型流式出字：每 40ms 来 3 个字
  let i = 0;
  const tick = setInterval(() => {
    s.sendText(text.slice(i, i + 3));
    i += 3;
    if (i >= text.length) { clearInterval(tick); s.finish(); }
  }, 40);
});
const total = performance.now() - t0;
const bytes = chunks.reduce((n, c) => n + c.length, 0);
const secs = bytes / 2 / TTS_RATE;
console.log(`首包 ${first.toFixed(0)} ms，${secs.toFixed(1)} 秒语音用了 ${(total / 1000).toFixed(1)} 秒（实时率 ${(total / 1000 / secs).toFixed(2)}），断音 ${gaps} 次${gaps ? `，最长 ${(-worst).toFixed(0)} ms` : ''}`);

const pcm = Buffer.concat(chunks);
const hdr = Buffer.alloc(44);
hdr.write('RIFF', 0); hdr.writeUInt32LE(36 + pcm.length, 4); hdr.write('WAVEfmt ', 8);
hdr.writeUInt32LE(16, 16); hdr.writeUInt16LE(1, 20); hdr.writeUInt16LE(1, 22);
hdr.writeUInt32LE(TTS_RATE, 24); hdr.writeUInt32LE(TTS_RATE * 2, 28); hdr.writeUInt16LE(2, 32); hdr.writeUInt16LE(16, 34);
hdr.write('data', 36); hdr.writeUInt32LE(pcm.length, 40);
const out = '/tmp/breeze-probe.wav';
writeFileSync(out, Buffer.concat([hdr, pcm]));
console.log(`已存 ${out}`);
if (process.platform === 'darwin' && !process.env.NO_PLAY) execFileSync('afplay', [out]);
