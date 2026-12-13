// 探测豆包 TTS 2.0 的语音指令（context_texts）放在哪儿生效：同一句话，不带指令 / req_params.context_texts / additions 里，各合成一次，比时长和响度。
// 用法：npm run e2e tts-probe（PROBE_TEXT=... 换句子）（会真实调用火山 TTS；音频存到 .cache/tts-probe/*.wav 方便试听）
import { mkdirSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { loadConfig } from '../src/core/config';
import { openSocket, parse, payloadText, ttsFrame } from '../src/core/volc/protocol';

const cfg = loadConfig('config/volc.local.json');
const ep = cfg.tts;
const speaker = ep.voice || 'zh_female_vv_uranus_bigtts';
const TEXT = process.env.PROBE_TEXT ?? '你今天怎么又熬夜了呀，我都有点担心你了。';

/** start：开会话（100）时带的参数；parts：依次送的文字（200），各自带的参数 */
async function synth(start: object, parts: { text: string; extra?: object }[]): Promise<Buffer> {
  const ws = await openSocket(ep);
  const chunks: Buffer[] = [];
  const sid = randomUUID();
  const base = { user: { uid: 'probe' }, namespace: 'BidirectionalTTS' };
  const params = (o: object) => ({ speaker, audio_params: { format: 'pcm', sample_rate: 24000 }, ...o });
  return new Promise((resolve, reject) => {
    ws.on('message', (d: Buffer) => {
      const m = parse(new Uint8Array(d.buffer, d.byteOffset, d.byteLength));
      if (m.type === 15) return reject(new Error(`${m.errorCode} ${payloadText(m)}`));
      if (process.env.PROBE_DEBUG) console.log('  ev', m.event, m.type, m.payload.length, m.event !== 352 ? payloadText(m).slice(0, 200) : '');
      if (m.event === 50) ws.send(ttsFrame(100, sid, { ...base, event: 100, req_params: params(start) }));
      else if (m.event === 150) {
        for (const p of parts) ws.send(ttsFrame(200, sid, { ...base, event: 200, req_params: params({ ...(p.extra ?? {}), text: p.text }) }));
        ws.send(ttsFrame(102, sid, {}));
      } else if (m.event === 352) chunks.push(Buffer.from(m.payload));
      else if (m.event === 153 || m.event === 51) reject(new Error(payloadText(m)));
      else if (m.event === 152) { ws.close(); resolve(Buffer.concat(chunks)); }
    });
    ws.on('error', reject);
    ws.send(ttsFrame(1, ''));
  });
}

function stats(pcm: Buffer) {
  const n = pcm.length / 2;
  let sum = 0, peak = 0;
  for (let i = 0; i < n; i++) { const v = pcm.readInt16LE(i * 2) / 32768; sum += v * v; peak = Math.max(peak, Math.abs(v)); }
  return { sec: +(n / 24000).toFixed(2), rms: +Math.sqrt(sum / n).toFixed(4), peak: +peak.toFixed(3) };
}

function wav(pcm: Buffer) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(24000, 24); h.writeUInt32LE(48000, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

const add = (t: string) => ({ additions: JSON.stringify({ context_texts: [t] }) });
const SLOW = add('用非常非常慢、很轻很轻的悄悄话语气说，像快睡着了一样');
const LOUD = add('用特别激动、大声、语速很快的语气喊出来');
const T = TEXT;
// 第一组：指令放在开会话时还是放在每段文字上；第二组：同一会话里两段换指令，后一段跟不跟着变（比总时长）
const cases: [string, object, { text: string; extra?: object }[]][] = [
  ['plain', {}, [{ text: T }]],
  ['start.slow', SLOW, [{ text: T }]],
  ['text.slow', {}, [{ text: T, extra: SLOW }]],
  ['pp', {}, [{ text: T }, { text: T }]],
  ['ss', {}, [{ text: T, extra: SLOW }, { text: T, extra: SLOW }]],
  ['ll', {}, [{ text: T, extra: LOUD }, { text: T, extra: LOUD }]],
  ['sl', {}, [{ text: T, extra: SLOW }, { text: T, extra: LOUD }]],
  ['ls', {}, [{ text: T, extra: LOUD }, { text: T, extra: SLOW }]],
];
mkdirSync('.cache/tts-probe', { recursive: true });
for (const round of [1, 2, 3]) for (const [name0, start, parts] of cases) {
  const name = `${name0}.${round}`;
  try {
    const t0 = performance.now();
    const pcm = await synth(start, parts);
    writeFileSync(`.cache/tts-probe/${name}.wav`, wav(pcm));
    console.log(name.padEnd(12), JSON.stringify(stats(pcm)), `${Math.round(performance.now() - t0)}ms`);
  } catch (e) { console.log(name.padEnd(12), '失败', (e as Error).message); }
}
process.exit(0);
