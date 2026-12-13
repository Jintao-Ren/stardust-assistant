// 唤醒词灵敏度检查：node scripts/e2e.mjs kws-check
// 用不同音色、不同音量（模拟离麦克风远近）合成“你好艾薇”和干扰句，统计命中率与误触。
import path from 'node:path';
import { loadConfig } from '../src/core/config';
import { TtsClient } from '../src/core/volc/tts';
import { MODEL_DIR, WakeWord } from '../src/core/wake/kws';

const cfg = loadConfig(path.join(process.cwd(), 'config/volc.local.json'));
const threshold = process.env.KWS_THRESHOLD ? Number(process.env.KWS_THRESHOLD) : undefined;
const voices = ['zh_female_vv_uranus_bigtts', 'zh_male_m191_uranus_bigtts', 'zh_female_xiaohe_uranus_bigtts'];

async function synth(tts: TtsClient, text: string) {
  const s = tts.newSession();
  const bufs: Uint8Array[] = [];
  const done = new Promise<void>((res, rej) => { s.onEnd = res; s.onError = rej; });
  s.onAudio = (b) => bufs.push(b);
  s.sendText(text); s.finish();
  await done;
  const out = new Uint8Array(bufs.reduce((n, b) => n + b.length, 0));
  let o = 0; for (const b of bufs) { out.set(b, o); o += b.length; }
  return out;
}

function scaled(pcm: Uint8Array, k: number) {
  const i16 = new Int16Array(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.byteLength));
  const out = new Int16Array(i16.length + 16000);
  for (let i = 0; i < i16.length; i++) out[i] = Math.round(i16[i] * k + (Math.random() - 0.5) * 60); // 加一点底噪
  for (let i = i16.length; i < out.length; i++) out[i] = Math.round((Math.random() - 0.5) * 60);
  return new Uint8Array(out.buffer);
}

function detect(pcm: Uint8Array) {
  const w = new WakeWord(path.join(process.cwd(), MODEL_DIR), { threshold });
  for (let o = 0; o < pcm.length; o += 6400) if (w.accept(pcm.subarray(o, o + 6400))) return true;
  return false;
}

const pos = ['你好艾薇', '你好艾薇，帮我看看桌面。', '你好，艾薇'];
const neg = ['你好，今天天气怎么样？', '我来了来了，马上到。', '爱好是很重要的东西。', '我刚才买了一个新玩具。', '你好呀，我是小王。', '好的，那我们就这么定了。', '他说那个方案挺好的。', '你好，请问洗手间在哪里？'];
let hit = 0, total = 0, fp = 0, ftotal = 0;
for (const voice of voices) {
  const tts = new TtsClient({ ...cfg.tts, voice }, 16000);
  for (const text of pos) {
    const pcm = await synth(tts, text);
    for (const vol of [1, 0.3, 0.12]) { total++; const ok = detect(scaled(pcm, vol)); if (ok) hit++; else console.log(`  漏：${voice} 音量${vol} “${text}”`); }
  }
  for (const text of neg) {
    const pcm = await synth(tts, text);
    for (const vol of [1, 0.3]) { ftotal++; if (detect(scaled(pcm, vol))) { fp++; console.log(`  误触：${voice} 音量${vol} “${text}”`); } }
  }
  tts.close();
}
console.log(`阈值 ${threshold ?? '默认'}：命中 ${hit}/${total}（${Math.round((hit / total) * 100)}%），误触 ${fp}/${ftotal}`);
process.exit(0);
