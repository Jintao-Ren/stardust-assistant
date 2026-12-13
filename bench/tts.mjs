// TTS 首包延迟基准：node bench/tts.mjs
import { mkdirSync, writeFileSync } from 'node:fs';
import { openTts, wav, median } from './volc.mjs';

const RATE = 24000;
const sentences = ['你好呀，我是你的桌面助手，今天想聊点什么？', '好的，我这就帮你看一下，请稍等。', '今天天气不错，很适合出去走走，记得带上外套。'];
const split = (s, n) => s.match(new RegExp(`.{1,${n}}`, 'g')); // 模拟 LLM 每次吐 n 个字

const t = await openTts(RATE);
console.log(`建立 WebSocket ${t.wsMs.toFixed(0)}ms，StartConnection 完成 ${t.connectMs.toFixed(0)}ms（这部分可在启动时预热，不计入每轮延迟）`);

const rows = { 整句一次发送: [], 模拟LLM流式_每4字30ms: [] };
let last;
for (let i = 0; i < sentences.length * 2; i++) {
  const s = sentences[i % sentences.length];
  for (const [name, chunks, gap] of [['整句一次发送', [s], 0], ['模拟LLM流式_每4字30ms', split(s, 4), 30]]) {
    const r = await t.synth(chunks, gap);
    rows[name].push(r.firstMs);
    last = r;
    console.log(`${name.padEnd(14)} StartSession ${r.sessionMs.toFixed(0)}ms | 首包 ${r.firstMs.toFixed(0)}ms | 合成总计 ${r.totalMs.toFixed(0)}ms | 音频 ${(r.audioMs / 1000).toFixed(1)}s | ${s.slice(0, 12)}…`);
  }
}
for (const [k, v] of Object.entries(rows)) console.log(`${k} 首包中位 ${median(v).toFixed(0)}ms 最小 ${Math.min(...v).toFixed(0)}ms 最大 ${Math.max(...v).toFixed(0)}ms`);
mkdirSync(new URL('./out/', import.meta.url), { recursive: true });
writeFileSync(new URL('./out/tts-last.wav', import.meta.url), wav(last.pcm, RATE));
t.close();
console.log('最后一段音频已保存到 bench/out/tts-last.wav，可以听听音质。');
