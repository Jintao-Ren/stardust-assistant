import { EventEmitter } from 'node:events';
import type WebSocket from 'ws';
import type { VolcEndpoint } from '../config';
import { asrAudio, asrFull, openSocket, parse, payloadJson, payloadText } from './protocol';

export const ASR_RATE = 16000;

export interface AsrEvents {
  /** 当前句的中间结果 */
  partial: (text: string) => void;
  /** 一个确定的分句（用户说完一句） */
  utterance: (text: string) => void;
  error: (err: Error) => void;
  close: () => void;
}

/** 识别上下文：热词（人名、昵称、书名这类容易认错的词）和最近的对话（新的在前） */
export interface AsrContext { hotwords?: string[]; dialog?: string[] }

/** 火山的上下文限制：热词直传约 100 tokens，对话 800 tokens / 20 轮以内（超了服务端从旧往新截）；这里先按字数粗截 */
export function asrContextString(c: AsrContext): string {
  const hot: string[] = [];
  let n = 0;
  for (const w of new Set((c.hotwords ?? []).map((x) => x.trim()).filter(Boolean))) { if ((n += w.length) > 60) break; hot.push(w); }
  const dialog: string[] = [];
  n = 0;
  for (const t of c.dialog ?? []) { const s = t.trim().slice(0, 200); if (!s) continue; if ((n += s.length) > 600 || dialog.length >= 20) break; dialog.push(s); }
  return JSON.stringify({
    ...(hot.length ? { hotwords: hot.map((word) => ({ word })) } : {}),
    ...(dialog.length ? { context_type: 'dialog_ctx', context_data: dialog.map((text) => ({ text })) } : {}),
  });
}

/** 豆包流式语音识别（双向流式优化版）。16k / 16bit / 单声道 PCM，建议每包 200ms。 */
export class AsrClient extends EventEmitter {
  private ws?: WebSocket;
  private seen = new Set<number>();
  /** 连接建立前收到的音频先排队（唤醒后紧接着说的话不丢） */
  private queue: Uint8Array[] = [];
  private opening = false;

  /**
   * extra：并入识别请求的参数（如二遍识别 enable_nonstream）。
   * context：识别上下文（corpus.context），热词和最近几轮对话，帮识别认对同音字和人名；整个识别会话只在开头给一次。
   */
  constructor(private ep: VolcEndpoint, private endWindowMs = 700, private opts: { extra?: object; context?: AsrContext } = {}) { super(); }

  on<K extends keyof AsrEvents>(e: K, fn: AsrEvents[K]) { return super.on(e, fn); }

  async start() {
    this.opening = true;
    let ws: WebSocket;
    try { ws = await openSocket(this.ep); } finally { this.opening = false; }
    this.ws = ws;
    ws.on('message', (data: Buffer) => this.onMessage(data));
    ws.on('close', () => { if (this.ws === ws) this.ws = undefined; this.emit('close'); });
    ws.on('error', (e) => this.emit('error', e));
    ws.send(asrFull({
      user: { uid: 'stardust' },
      audio: { format: 'pcm', rate: ASR_RATE, bits: 16, channel: 1, language: 'zh-CN' },
      request: {
        model_name: 'bigmodel', enable_punc: true, enable_itn: true, show_utterances: true, end_window_size: this.endWindowMs, force_to_speech_time: 1000,
        ...this.opts.extra,
        ...(this.opts.context ? { corpus: { context: asrContextString(this.opts.context) } } : {}),
      },
    }));
    for (const pcm of this.queue.splice(0)) ws.send(asrAudio(pcm));
  }

  get connected() { return this.ws?.readyState === 1; }

  sendAudio(pcm: Uint8Array) {
    if (this.connected) this.ws!.send(asrAudio(pcm));
    else if (this.opening && this.queue.length < 20) this.queue.push(pcm);
  }

  stop() {
    const ws = this.ws;
    this.ws = undefined;
    if (!ws) return;
    ws.removeAllListeners('message');
    try { if (ws.readyState === 1) ws.send(asrAudio(new Uint8Array(0), true)); ws.close(); } catch { /* ignore */ }
  }

  private onMessage(data: Buffer) {
    let m;
    try { m = parse(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)); } catch (e) { return this.emit('error', e as Error); }
    if (m.type === 15) return this.emit('error', new Error(`ASR 错误 ${m.errorCode}: ${payloadText(m)}`));
    if (!m.payload.length) return;
    const r = payloadJson(m).result;
    if (!r) return;
    const utts: { text: string; definite?: boolean; start_time: number }[] = r.utterances ?? [];
    if (!utts.length) { if (r.text) this.emit('partial', r.text); return; }
    for (const u of utts) {
      if (u.definite) {
        if (!this.seen.has(u.start_time)) { this.seen.add(u.start_time); if (u.text?.trim()) this.emit('utterance', u.text); }
      } else if (u.text) this.emit('partial', u.text);
    }
  }
}
