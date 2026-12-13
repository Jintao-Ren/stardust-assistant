// 唤醒词验证：node bench/kws.mjs
// 用 TTS 合成若干句话（含唤醒词的和不含的），送进本机 sherpa-onnx 关键词检测，统计命中与误触。
import { createRequire } from 'node:module';
import { writeFileSync, mkdirSync } from 'node:fs';
import { openTts } from './volc.mjs';

const require = createRequire(import.meta.url);
const sherpa = require('sherpa-onnx-node');
const dir = new URL('../models/sherpa-onnx-kws-zipformer-wenetspeech-3.3M-2024-01-01/', import.meta.url).pathname;

const keywords = [
  'n ǐ h ǎo ài w ēi @你好艾薇',
  'n ǐ h ǎo ài w éi @你好艾薇',
  'h ēi ài w ēi @嘿艾薇',
  'h ēi ài w éi @嘿艾薇',
].join('\n');
mkdirSync(new URL('./out/', import.meta.url), { recursive: true });
const kwFile = new URL('./out/keywords.txt', import.meta.url).pathname;
writeFileSync(kwFile, keywords + '\n');

const kws = new sherpa.KeywordSpotter({
  featConfig: { sampleRate: 16000, featureDim: 80 },
  modelConfig: {
    transducer: {
      encoder: dir + 'encoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx',
      decoder: dir + 'decoder-epoch-12-avg-2-chunk-16-left-64.onnx',
      joiner: dir + 'joiner-epoch-12-avg-2-chunk-16-left-64.int8.onnx',
    },
    tokens: dir + 'tokens.txt',
    numThreads: 1,
    provider: 'cpu',
    debug: 0,
  },
  keywordsFile: kwFile,
  keywordsThreshold: Number(process.env.KWS_THRESHOLD ?? 0.25),
  keywordsScore: Number(process.env.KWS_SCORE ?? 1.5),
});

const cases = [
  ['你好艾薇', true], ['嘿，艾薇', true], ['你好艾薇，帮我看看桌面上有什么。', true], ['Ivy，你好', false],
  ['你好，今天天气怎么样？', false], ['我来了来了，马上到。', false], ['这个方案挺好的，我们明天再讨论。', false],
  ['你好呀，我是小王。', false], ['诺言是很重要的东西。', false], ['我刚才买了一个新娃娃。', false],
];

const tts = await openTts(16000);
let hit = 0, miss = 0, falseHit = 0;
for (const [text, expect] of cases) {
  const { pcm } = await tts.synth([text]);
  const i16 = new Int16Array(pcm.buffer, pcm.byteOffset, pcm.byteLength / 2);
  const f = new Float32Array(i16.length + 16000); // 末尾补 1 秒静音
  for (let i = 0; i < i16.length; i++) f[i] = i16[i] / 32768;
  const stream = kws.createStream();
  const found = [];
  const t0 = performance.now();
  for (let o = 0; o < f.length; o += 1600) { // 每 100ms 一包，模拟实时
    stream.acceptWaveform({ samples: f.subarray(o, o + 1600), sampleRate: 16000 });
    while (kws.isReady(stream)) {
      kws.decode(stream);
      const r = kws.getResult(stream);
      if (r.keyword) { found.push(`${r.keyword}@${(o / 16000).toFixed(1)}s`); kws.reset(stream); }
    }
  }
  const cpu = performance.now() - t0;
  const ok = found.length > 0;
  if (expect && ok) hit++; else if (expect) miss++; else if (ok) falseHit++;
  console.log(`${ok === expect ? '✓' : '✗'} ${expect ? '应唤醒' : '不应唤醒'} | ${found.join(',') || '—'} | ${text} | 处理 ${(f.length / 16).toFixed(0)}ms 音频用 ${cpu.toFixed(0)}ms`);
}
tts.close();
console.log(`\n命中 ${hit}/${hit + miss}，误触 ${falseHit}/${cases.filter((c) => !c[1]).length}`);
