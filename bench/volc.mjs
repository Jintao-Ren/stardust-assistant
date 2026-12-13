// 火山豆包语音 WebSocket 协议的最小实现（供 bench 使用，无第三方依赖）
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { randomUUID } from 'node:crypto';

export const cfg = JSON.parse(readFileSync(new URL('../config/volc.local.json', import.meta.url), 'utf8'));
export const now = () => performance.now();
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const TTS_DEFAULT_VOICE = 'zh_female_vv_uranus_bigtts'; // 豆包语音合成 2.0 音色

/** 建立连接并返回带消息队列的读取器 */
export async function connect(section) {
  const c = cfg[section];
  const headers = { 'X-Api-Resource-Id': c.resourceId, 'X-Api-Connect-Id': randomUUID() };
  if (c.apiKey) headers['X-Api-Key'] = c.apiKey;
  else { headers['X-Api-App-Key'] = c.appId; headers['X-Api-Access-Key'] = c.accessToken; }
  const ws = new WebSocket(c.url, { headers });
  ws.binaryType = 'arraybuffer';
  const queue = [], waiters = [];
  let closed = null;
  ws.onmessage = (e) => {
    const m = parse(new Uint8Array(e.data));
    m.at = now();
    const w = waiters.shift();
    w ? w(m) : queue.push(m);
  };
  ws.onclose = (e) => { closed = e; waiters.splice(0).forEach((w) => w(null)); };
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = (e) => rej(new Error(`连接失败 ${e.message ?? ''}`)); });
  return {
    ws,
    send: (u8) => ws.send(u8),
    next: () => (queue.length ? Promise.resolve(queue.shift()) : closed ? Promise.resolve(null) : new Promise((r) => waiters.push(r))),
    close: () => ws.close(),
  };
}

const u32 = (n) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n, false); return b; };
const i32 = (n) => { const b = new Uint8Array(4); new DataView(b.buffer).setInt32(0, n, false); return b; };
const cat = (...p) => { const o = new Uint8Array(p.reduce((s, x) => s + x.length, 0)); let off = 0; for (const x of p) { o.set(x, off); off += x.length; } return o; };
const enc = (s) => new TextEncoder().encode(s);

/** TTS 带事件的请求帧：header | event | [sessionId] | payload */
export function ttsFrame(event, sessionId, payloadObj = {}) {
  const parts = [Uint8Array.of(0x11, 0x14, 0x10, 0x00), i32(event)];
  if (event !== 1 && event !== 2) { const sid = enc(sessionId); parts.push(u32(sid.length), sid); }
  const p = enc(JSON.stringify(payloadObj));
  parts.push(u32(p.length), p);
  return cat(...parts);
}

/** ASR 请求帧：header | size | payload */
export const asrFull = (obj) => { const p = enc(JSON.stringify(obj)); return cat(Uint8Array.of(0x11, 0x10, 0x10, 0x00), u32(p.length), p); };
export const asrAudio = (pcm, last = false) => cat(Uint8Array.of(0x11, last ? 0x22 : 0x20, 0x00, 0x00), u32(pcm.length), pcm);

/** 解析服务端帧 */
export function parse(u8) {
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const type = u8[1] >> 4, flag = u8[1] & 15, comp = u8[2] & 15;
  let off = (u8[0] & 15) * 4;
  const m = { type, flag };
  if (type === 15) { m.errorCode = dv.getUint32(off); off += 4; }
  else if (flag & 1) { m.sequence = dv.getInt32(off); off += 4; }
  if (flag & 4) {
    m.event = dv.getInt32(off); off += 4;
    if (![1, 2, 50, 51, 52].includes(m.event)) { const n = dv.getUint32(off); off += 4; m.sessionId = new TextDecoder().decode(u8.slice(off, off + n)); off += n; }
    if ([50, 51, 52].includes(m.event)) { const n = dv.getUint32(off); off += 4; off += n; }
  }
  const n = dv.getUint32(off); off += 4;
  let payload = u8.slice(off, off + n);
  if (comp === 1 && payload.length) payload = gunzipSync(payload);
  m.payload = payload;
  m.json = () => JSON.parse(new TextDecoder().decode(payload));
  return m;
}

/**
 * 打开一个 TTS 连接。synth(chunks) 模拟 LLM 流式出字：chunks 是文本片段数组，片段间隔 gapMs。
 * 返回首包延迟（相对第一个文本片段发出）、总耗时、PCM 数据。
 */
export async function openTts(sampleRate = 24000) {
  const tts = cfg.tts, speaker = tts.voice || TTS_DEFAULT_VOICE;
  const t0 = now();
  const conn = await connect('tts');
  const tWs = now() - t0;
  conn.send(ttsFrame(1, '', {}));
  const started = await conn.next();
  if (!started || started.event !== 50) throw new Error(`StartConnection 失败: ${started && new TextDecoder().decode(started.payload)}`);
  const connectMs = now() - t0;
  const audio_params = { format: 'pcm', sample_rate: sampleRate };
  const body = (event, extra) => ({ user: { uid: 'bench' }, event, namespace: 'BidirectionalTTS', req_params: { speaker, audio_params, ...extra } });

  async function synth(chunks, gapMs = 0) {
    const sid = randomUUID();
    const s0 = now();
    conn.send(ttsFrame(100, sid, body(100)));
    const ss = await conn.next();
    if (!ss || ss.event !== 150) throw new Error(`StartSession 失败: ${ss && (ss.errorCode ?? ss.event)} ${ss && new TextDecoder().decode(ss.payload)}`);
    const sessionMs = now() - s0;
    const tSend = now();
    const bufs = [];
    let first = 0;
    const reader = (async () => {
      for (;;) {
        const m = await conn.next();
        if (!m) throw new Error('连接中断');
        if (m.event === 352 && m.payload.length) { if (!first) first = m.at - tSend; bufs.push(m.payload); }
        else if (m.event === 152) return;
        else if (m.event === 153 || m.type === 15) throw new Error(`合成失败: ${new TextDecoder().decode(m.payload)}`);
      }
    })();
    for (const text of chunks) {
      conn.send(ttsFrame(200, sid, body(200, { text })));
      if (gapMs) await sleep(gapMs);
    }
    conn.send(ttsFrame(102, sid, {}));
    await reader;
    const pcm = cat(...bufs);
    return { sessionMs, firstMs: first, totalMs: now() - tSend, pcm, audioMs: (pcm.length / 2 / sampleRate) * 1000 };
  }
  return { synth, connectMs, wsMs: tWs, close: () => { conn.send(ttsFrame(2, '', {})); conn.close(); } };
}

/** 16-bit 单声道 PCM 转 WAV */
export function wav(pcm, rate) {
  const h = new DataView(new ArrayBuffer(44));
  const w = (o, s) => [...s].forEach((c, i) => h.setUint8(o + i, c.charCodeAt(0)));
  w(0, 'RIFF'); h.setUint32(4, 36 + pcm.length, true); w(8, 'WAVEfmt '); h.setUint32(16, 16, true); h.setUint16(20, 1, true); h.setUint16(22, 1, true);
  h.setUint32(24, rate, true); h.setUint32(28, rate * 2, true); h.setUint16(32, 2, true); h.setUint16(34, 16, true); w(36, 'data'); h.setUint32(40, pcm.length, true);
  return cat(new Uint8Array(h.buffer), pcm);
}

export const median = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
