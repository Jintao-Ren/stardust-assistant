// ASR 延迟基准：node bench/asr.mjs
// 测试音频由 TTS 合成（16k PCM），按实时速度每 200ms 一包送入，结尾补 1.5s 静音，模拟用户说完停顿。
import { connect, openTts, asrFull, asrAudio, cfg, now, sleep, median } from './volc.mjs';

const RATE = 16000, CHUNK_MS = 200, CHUNK = (RATE * 2 * CHUNK_MS) / 1000, TAIL_MS = 1500;
const texts = ['你好，帮我打开浏览器，搜索一下今天的天气。', '明天上午九点提醒我开会，地点在三楼会议室。', '给我讲一个简短的笑话吧。'];

const tts = await openTts(RATE);
const samples = [];
for (const s of texts) samples.push({ text: s, pcm: (await tts.synth([s])).pcm });
tts.close();

async function run({ text, pcm }) {
  const conn = await connect('asr');
  conn.send(asrFull({
    user: { uid: 'bench' },
    audio: { format: 'pcm', rate: RATE, bits: 16, channel: 1, language: 'zh-CN' },
    request: { model_name: 'bigmodel', enable_punc: true, enable_itn: true, show_utterances: true, end_window_size: 400, force_to_speech_time: 1000 },
  }));
  const first = await conn.next();
  if (!first || first.type === 15) throw new Error(`握手失败: ${first && new TextDecoder().decode(first.payload)}`);

  const speechMs = (pcm.length / 2 / RATE) * 1000;
  const total = new Uint8Array(pcm.length + (RATE * 2 * TAIL_MS) / 1000);
  total.set(pcm);
  const tStart = now();
  let tFirstText = 0, tDefinite = 0, finalText = '';
  const reader = (async () => {
    for (;;) {
      const m = await conn.next();
      if (!m) return;
      if (m.type === 15) throw new Error(new TextDecoder().decode(m.payload));
      const j = m.json();
      const txt = j.result?.text;
      if (txt && !tFirstText) tFirstText = m.at - tStart;
      if (txt) finalText = txt;
      if (j.result?.utterances?.some((u) => u.definite) && !tDefinite) { tDefinite = m.at - tStart; }
      if (m.flag === 3) return; // 最后一包的响应
    }
  })();
  for (let off = 0; off < total.length; off += CHUNK) {
    const slice = total.slice(off, off + CHUNK);
    conn.send(asrAudio(slice, off + CHUNK >= total.length));
    await sleep(CHUNK_MS);
  }
  await Promise.race([reader, sleep(3000)]);
  conn.close();
  return { text, finalText, firstTextMs: tFirstText, speechMs, endpointMs: tDefinite ? tDefinite - speechMs : NaN };
}

const results = [];
for (const s of samples) {
  const r = await run(s);
  results.push(r);
  console.log(`音频${(r.speechMs / 1000).toFixed(1)}s | 首个文字 ${r.firstTextMs.toFixed(0)}ms（自开始送音频起） | 说完→确定句 ${Number.isNaN(r.endpointMs) ? '未收到' : r.endpointMs.toFixed(0) + 'ms'}\n  原文: ${r.text}\n  识别: ${r.finalText}`);
}
const ep = results.map((r) => r.endpointMs).filter((x) => !Number.isNaN(x));
if (ep.length) console.log(`说完→确定句 中位 ${median(ep).toFixed(0)}ms（含 end_window_size=400ms 的静音判停等待）`);
