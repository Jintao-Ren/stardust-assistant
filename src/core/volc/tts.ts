import { randomUUID } from 'node:crypto';
import type WebSocket from 'ws';
import type { VolcEndpoint } from '../config';
import { openSocket, parse, payloadText, ttsFrame } from './protocol';

export const TTS_RATE = 24000;
const DEFAULT_VOICE = 'zh_female_vv_uranus_bigtts'; // 豆包语音合成 2.0 音色

/** 一段话的流式合成会话（豆包和 Breeze 共用的样子） */
export interface SpeechSession {
  onAudio: (pcm: Uint8Array) => void;
  onEnd: () => void;
  onError: (e: Error) => void;
  sendText(text: string): void;
  finish(): void;
  cancel(): void;
}

/** 语音合成服务：PCM s16le、TTS_RATE 采样率 */
export interface SpeechClient {
  warm(): Promise<void>;
  /** voice：这一段换成哪个声音（〔声音:名字〕里的名字）；不支持换声音的服务忽略它 */
  newSession(opts?: { instruction?: string; voice?: string }): SpeechSession;
  setVoice(voice?: string): void;
  /** 能用〔声音:名字〕换的声音（不含本来的声音）；不支持就没有 */
  voiceNames?(): string[];
  close(): void;
}

/** 一次回复对应一个会话：边收文字边合成，音频通过 onAudio 流出 */
export class TtsSession implements SpeechSession {
  onAudio: (pcm: Uint8Array) => void = () => {};
  onEnd: () => void = () => {};
  onError: (e: Error) => void = () => {};
  dead = false;
  /** 内部使用 */
  _started!: () => void;
  readonly ready: Promise<void>;
  /** 服务端确认这个会话结束（或连接断开 / 超时）后才 resolve；同一连接同一时间只允许一个会话 */
  readonly closed: Promise<void>;
  _closed!: () => void;
  private ok!: () => void;

  /** instruction：这段话的语气（语音指令）。只在开会话时生效，换语气要开新会话（实测：跟着文字发的不生效，scripts/tts-probe.ts） */
  constructor(readonly id: string, private client: TtsClient, readonly instruction?: string) {
    this.ready = new Promise((res) => { this.ok = res; });
    this.closed = new Promise((res) => { this._closed = res; });
    this._started = () => this.ok();
  }

  sendText(text: string) {
    if (!text) return;
    void this.ready.then(() => { if (!this.dead) this.client._send(200, this.id, text); });
  }

  finish() { void this.ready.then(() => { if (!this.dead) { this.client._send(102, this.id); setTimeout(this._closed, 8000); } }); }

  /** 打断：立刻丢弃后续音频，并通知服务端取消 */
  cancel() {
    if (this.dead) return;
    this.dead = true;
    this.client._cancel(this.id);
    setTimeout(this._closed, 3000);
  }
}

/** 常驻连接的豆包双向流式 TTS。启动时 warm() 预热，之后每轮 newSession() 约 90ms 起会话。 */
export class TtsClient implements SpeechClient {
  private ws?: WebSocket;
  private connecting?: Promise<void>;
  private sessions = new Map<string, TtsSession>();
  private last: Promise<void> = Promise.resolve();

  constructor(private ep: VolcEndpoint & { voice?: string; speechRate?: number }, private sampleRate = TTS_RATE) {}

  private get speaker() { return this.ep.voice || DEFAULT_VOICE; }
  /** 换音色（换角色时）：之后新开的会话用新音色，正在播的不受影响 */
  setVoice(voice?: string) { this.ep = { ...this.ep, voice }; }
  private get connected() { return this.ws?.readyState === 1; }

  warm(): Promise<void> {
    if (this.connected) return Promise.resolve();
    if (this.connecting) return this.connecting;
    this.connecting = this.connect().finally(() => { this.connecting = undefined; });
    return this.connecting;
  }

  private async connect() {
    const ws = await openSocket(this.ep);
    this.ws = ws;
    await new Promise<void>((resolve, reject) => {
      ws.on('message', (data: Buffer) => this.onMessage(data, resolve, reject));
      ws.on('close', () => {
        if (this.ws === ws) this.ws = undefined;
        reject(new Error('TTS 连接关闭'));
        this.failAll(new Error('TTS 连接关闭'));
      });
      ws.on('error', (e) => { reject(e); this.failAll(e); });
      ws.send(ttsFrame(1, ''));
    });
  }

  private failAll(e: Error) {
    for (const s of this.sessions.values()) { if (!s.dead) { s.dead = true; s.onError(e); } s._closed(); }
    this.sessions.clear();
  }

  private onMessage(data: Buffer, connected: () => void, connectFailed: (e: Error) => void) {
    let m;
    try { m = parse(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)); } catch { return; }
    if (process.env.STARDUST_DEBUG) console.log(`[tts<-] event=${m.event} type=${m.type} sid=${m.sessionId?.slice(0, 6)} bytes=${m.payload.length}${m.type === 15 || m.event === 153 || m.event === 51 ? ' ' + payloadText(m) : ''}`);
    if (m.event === 50) return connected();
    if (m.event === 51) return connectFailed(new Error(`TTS 连接失败: ${payloadText(m)}`));
    const s = m.sessionId ? this.sessions.get(m.sessionId) : undefined;
    if (m.type === 15) {
      const e = new Error(`TTS 错误 ${m.errorCode}: ${payloadText(m)}`);
      // 有的错误不带会话号（比如音色和 resourceId 对不上）：算到所有正在合成的会话头上，不然这一句就一直没声、也不报错
      if (!s) return this.failAll(e);
      if (!s.dead) { s.dead = true; s.onError(e); }
      s._closed();
      return;
    }
    if (!s) return;
    switch (m.event) {
      case 150: s._started(); break;
      case 352: if (!s.dead && m.payload.length) s.onAudio(m.payload); break;
      case 152: this.sessions.delete(s.id); s._closed(); if (!s.dead) { s.dead = true; s.onEnd(); } break;
      case 153: this.sessions.delete(s.id); s._closed(); if (!s.dead) { s.dead = true; s.onError(new Error(`TTS 会话失败: ${payloadText(m)}`)); } break;
      case 151: this.sessions.delete(s.id); s._closed(); break;
    }
  }

  newSession(opts: { instruction?: string } = {}): TtsSession {
    const s = new TtsSession(randomUUID(), this, opts.instruction);
    this.sessions.set(s.id, s);
    const prev = this.last;
    this.last = s.closed;
    prev.then(() => this.warm()).then(() => {
      if (s.dead) { s._closed(); return; }
      // 语音指令放在 additions 里才生效（放在 req_params.context_texts 实测没反应）
      this.ws!.send(ttsFrame(100, s.id, this.body(100, s.instruction ? { additions: JSON.stringify({ context_texts: [s.instruction] }) } : {})));
    }).catch((e) => { if (!s.dead) { s.dead = true; s.onError(e); } this.sessions.delete(s.id); s._closed(); });
    return s;
  }

  private body(event: number, extra: object) {
    return { user: { uid: 'stardust' }, event, namespace: 'BidirectionalTTS', req_params: { speaker: this.speaker, audio_params: { format: 'pcm', sample_rate: this.sampleRate, speech_rate: this.ep.speechRate ?? 15 }, ...extra } };
  }

  /** @internal */
  _send(event: number, sessionId: string, text?: string) {
    if (process.env.STARDUST_DEBUG) console.log(`[tts->] event=${event} sid=${sessionId.slice(0, 6)}${text ? ' text=' + text.slice(0, 20) : ''}`);
    if (!this.connected) return;
    this.ws!.send(ttsFrame(event, sessionId, event === 200 ? this.body(200, { text }) : {}));
  }

  /** @internal */
  _cancel(sessionId: string) {
    if (this.connected) this.ws!.send(ttsFrame(101, sessionId));
  }

  close() {
    const ws = this.ws;
    this.ws = undefined;
    try { ws?.send(ttsFrame(2, '')); ws?.close(); } catch { /* ignore */ }
  }
}
