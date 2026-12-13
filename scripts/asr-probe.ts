// 识别上下文（热词 + 最近对话）和二遍识别值不值得开：用 TTS 合成几句容易认错的话，按真实速度喂给识别，比文字和“说完 → 出确定句”的延迟。
// 用法：npm run e2e asr-probe   （真实调用火山 TTS + ASR）
import { randomUUID } from 'node:crypto';
import { loadConfig } from '../src/core/config';
import { AsrClient, type AsrContext } from '../src/core/volc/asr';
import { openSocket, parse, payloadText, ttsFrame } from '../src/core/volc/protocol';

const cfg = loadConfig('config/volc.local.json');
const endWindow = cfg.audio?.endWindowMs ?? 700;

const SENTENCES = ['你让澈过来陪我一会儿吧', '肥肥嘟嘟组合今天解散了吗', '兰小欢那本书里讲的土地财政我没太懂', '嗯，我觉得，就是那个城投和地方政府是连在一起的'];
const CONTEXT: AsrContext = {
  hotwords: ['艾薇', '澈', '南瓜', '肥肥', '嘟嘟', '兰小欢', '置身事内'],
  dialog: ['南瓜：要我继续讲《置身事内》吗？', '用户：我们在聊兰小欢的书，土地财政和城投债'],
};

async function tts16k(text: string): Promise<Int16Array> {
  const ws = await openSocket(cfg.tts);
  const sid = randomUUID(), chunks: Buffer[] = [];
  const base = { user: { uid: 'probe' }, namespace: 'BidirectionalTTS' };
  const rp = (o: object) => ({ speaker: cfg.tts.voice || 'zh_female_vv_uranus_bigtts', audio_params: { format: 'pcm', sample_rate: 16000 }, ...o });
  await new Promise<void>((resolve, reject) => {
    ws.on('message', (d: Buffer) => {
      const m = parse(new Uint8Array(d.buffer, d.byteOffset, d.byteLength));
      if (m.type === 15) return reject(new Error(payloadText(m)));
      if (m.event === 50) ws.send(ttsFrame(100, sid, { ...base, event: 100, req_params: rp({}) }));
      else if (m.event === 150) { ws.send(ttsFrame(200, sid, { ...base, event: 200, req_params: rp({ text }) })); ws.send(ttsFrame(102, sid, {})); }
      else if (m.event === 352) chunks.push(Buffer.from(m.payload));
      else if (m.event === 152) { ws.close(); resolve(); }
    });
    ws.on('error', reject);
    ws.send(ttsFrame(1, ''));
  });
  const b = Buffer.concat(chunks);
  return new Int16Array(b.buffer, b.byteOffset, b.length >> 1);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function run(label: string, opts: ConstructorParameters<typeof AsrClient>[2], audio: Int16Array[]) {
  const asr = new AsrClient(cfg.asr, endWindow, opts);
  const got: { text: string; at: number }[] = [];
  let err = '';
  asr.on('utterance', (t) => got.push({ text: t, at: performance.now() }));
  asr.on('error', (e) => { err = e.message; });
  await asr.start();
  const PACK = 3200; // 100ms
  const silence = new Int16Array(PACK);
  const ends: number[] = [];
  const send = async (pcm: Int16Array) => { for (let i = 0; i < pcm.length; i += PACK) { asr.sendAudio(new Uint8Array(pcm.slice(i, i + PACK).buffer)); await sleep(100); } };
  for (const a of audio) {
    for (let i = 0; i < 5; i++) await send(silence);
    await send(a);
    ends.push(performance.now());
    for (let i = 0; i < 25; i++) await send(silence);
  }
  asr.stop();
  console.log(`\n== ${label}${err ? `  错误：${err}` : ''}`);
  for (const [i, e] of ends.entries()) {
    const g = got.filter((x) => x.at > e - 3000 && x.at < (ends[i + 1] ?? Infinity) - 500);
    console.log(`  ${SENTENCES[i]}\n    → ${g.map((x) => `${x.text}（+${Math.round(x.at - e)}ms）`).join(' | ') || '（没有确定句）'}`);
  }
}

const audio = await Promise.all(SENTENCES.map(tts16k));
await run('现在的设置', {}, audio);
await run('加上下文', { context: CONTEXT }, audio);
await run('二遍识别', { extra: { enable_nonstream: true } }, audio);
await run('二遍识别 + 上下文', { extra: { enable_nonstream: true }, context: CONTEXT }, audio);
process.exit(0);
