// 火山豆包语音 WebSocket 二进制协议（ASR 与 TTS 共用）
import { gunzipSync } from 'node:zlib';
import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import type { VolcEndpoint } from '../config';

const u32 = (n: number) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n, false); return b; };
const i32 = (n: number) => { const b = new Uint8Array(4); new DataView(b.buffer).setInt32(0, n, false); return b; };
const enc = (s: string) => new TextEncoder().encode(s);
const cat = (...p: Uint8Array[]) => { const o = new Uint8Array(p.reduce((s, x) => s + x.length, 0)); let off = 0; for (const x of p) { o.set(x, off); off += x.length; } return o; };

/** TTS 带事件的请求帧：header | event | [sessionId] | payload */
export function ttsFrame(event: number, sessionId: string, payload: object = {}): Uint8Array {
  const parts = [Uint8Array.of(0x11, 0x14, 0x10, 0x00), i32(event)];
  if (event !== 1 && event !== 2) { const sid = enc(sessionId); parts.push(u32(sid.length), sid); }
  const p = enc(JSON.stringify(payload));
  parts.push(u32(p.length), p);
  return cat(...parts);
}

export function asrFull(obj: object): Uint8Array {
  const p = enc(JSON.stringify(obj));
  return cat(Uint8Array.of(0x11, 0x10, 0x10, 0x00), u32(p.length), p);
}

export function asrAudio(pcm: Uint8Array, last = false): Uint8Array {
  return cat(Uint8Array.of(0x11, last ? 0x22 : 0x20, 0x00, 0x00), u32(pcm.length), pcm);
}

export interface ServerMsg {
  type: number;
  flag: number;
  event?: number;
  sessionId?: string;
  errorCode?: number;
  payload: Uint8Array;
}

export function parse(u8: Uint8Array): ServerMsg {
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const type = u8[1] >> 4, flag = u8[1] & 15, comp = u8[2] & 15;
  let off = (u8[0] & 15) * 4;
  const m: ServerMsg = { type, flag, payload: new Uint8Array(0) };
  if (type === 15) { m.errorCode = dv.getUint32(off); off += 4; }
  else if (flag & 1) off += 4; // sequence
  if (flag & 4) {
    m.event = dv.getInt32(off); off += 4;
    if (![1, 2, 50, 51, 52].includes(m.event)) { const n = dv.getUint32(off); off += 4; m.sessionId = new TextDecoder().decode(u8.slice(off, off + n)); off += n; }
    if ([50, 51, 52].includes(m.event)) { const n = dv.getUint32(off); off += 4 + n; }
  }
  const n = dv.getUint32(off); off += 4;
  let payload = u8.slice(off, off + n);
  if (comp === 1 && payload.length) payload = gunzipSync(payload);
  m.payload = payload;
  return m;
}

export const payloadText = (m: ServerMsg) => new TextDecoder().decode(m.payload);
export const payloadJson = (m: ServerMsg) => JSON.parse(payloadText(m));

/** 建立带鉴权头的 WebSocket */
export function openSocket(ep: VolcEndpoint): Promise<WebSocket> {
  const headers: Record<string, string> = { 'X-Api-Resource-Id': ep.resourceId, 'X-Api-Connect-Id': randomUUID() };
  if (ep.apiKey) headers['X-Api-Key'] = ep.apiKey;
  else { headers['X-Api-App-Key'] = ep.appId!; headers['X-Api-Access-Key'] = ep.accessToken!; }
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(ep.url, { headers });
    ws.binaryType = 'nodebuffer';
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
    ws.once('unexpected-response', (_req, res) => reject(new Error(`WebSocket 握手失败 HTTP ${res.statusCode}`)));
  });
}
