import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TTS_RATE, type SpeechClient, type SpeechSession } from '../volc/tts';
import { CHARACTERS, DEFAULT_CHARACTER, type CharacterId } from '../../shared/characters';

/**
 * 自己部署的 Breeze TTS 2，两种服务端：
 * - pytorch：官方 python -m breeze_infer.api（https://github.com/breezeblue-ai/breeze-tts），每句上传参考音频
 * - audiocpp：audio.cpp 的 audiocpp_server（https://github.com/0xShug0/audio.cpp），跑 GGUF 量化模型；
 *   model 填配置里的模型 id（须 mode=streaming），voice 填服务端 voice_dir 里的音色名（参考音频由服务端读取并缓存）
 * 用一段参考音频克隆音色：refAudio 是 wav 路径，refText 是那段音频里说的话（逐字）。
 */
export interface BreezeConfig {
  /** 服务地址，如 http://127.0.0.1:7860 */
  url: string;
  /** 默认 pytorch */
  engine?: 'pytorch' | 'audiocpp';
  /** audiocpp：服务端配置里的模型 id */
  model?: string;
  /** audiocpp：服务端音色库里的名字；不填就把 refAudio 随请求发过去 */
  voice?: string;
  /** audiocpp：说话时能换的其他声音，名字 → 服务端音色库里的名字，如 { "老爷爷": "grandpa" }。回复里写〔声音:老爷爷〕就换，〔声音:艾薇〕换回来 */
  voices?: Record<string, string>;
  refAudio?: string;
  refText?: string;
  /** 1 最快（纯克隆）；带语气指令时用 4 */
  cfgScale?: number;
  seed?: number;
  /** 语气跟着情绪变：把语气当 instruction 发过去。会走 CFG，4060 Ti 上比实时略慢，默认关 */
  tone?: boolean;
  /** 哪些角色用这个声音，默认只有艾薇；其他角色照旧用豆包 TTS */
  characters?: CharacterId[];
  /**
   * audiocpp 流式分块：每次推几帧（一帧 80ms）。默认 fixed / 2：一开始就稳定地小块推送。
   * audio.cpp 自己的默认（grow / 16）越推越大块，到后面每 0.8 秒才来一大块，刚开口那几秒会断音（实测 4060 Ti：断 5 次、最长 0.4 秒）
   */
  stream?: { policy?: 'grow' | 'fixed'; framesPerEvent?: number };
  /** 每段话先攒够这么多毫秒的语音再交给播放器，吸收网络和显卡的抖动，默认 150 */
  prebufferMs?: number;
}

export const breezeCharacters = (c: BreezeConfig): CharacterId[] => c.characters ?? [DEFAULT_CHARACTER];
/** 所有角色都用 Breeze：这时才可以不配豆包 TTS */
export const breezeCoversAll = (c: BreezeConfig) => (Object.keys(CHARACTERS) as CharacterId[]).every((id) => breezeCharacters(c).includes(id));

/** 一段话按句切开，一句一个请求：第一句早点出声，打断时也只丢当前这句 */
const SENTENCE = /^[\s\S]*?[。！？!?；;…\n]+[”"』」)）]*/;
/** 第一句之后，太短的句子（“嗯。”“好呀！”）并进下一句：一句一个请求，句子太短时前一句播完下一句还没出来，会顿一下 */
const MIN_SENTENCE = 8;
/** 排队的几句合成一个请求，最长这么多字 */
const MAX_REQUEST = 80;
const letters = (s: string) => (s.match(/[\p{L}\p{N}]/gu) ?? []).length;

const expand = (p: string) => (p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p);

export class BreezeTtsClient implements SpeechClient {
  private ref?: Blob;
  private last: Promise<void> = Promise.resolve();

  constructor(private cfg: BreezeConfig) {}

  private get base() { return this.cfg.url.replace(/\/+$/, ''); }

  private get audiocpp() { return this.cfg.engine === 'audiocpp'; }

  private refBytes(): Buffer<ArrayBuffer> {
    if (!this.cfg.refAudio) throw new Error('tts.breeze 缺少 refAudio');
    return readFileSync(expand(this.cfg.refAudio));
  }

  private refBlob(): Blob {
    if (!this.ref) this.ref = new Blob([this.refBytes()], { type: 'audio/wav' });
    return this.ref;
  }

  private refBase64?: string;

  voiceNames(): string[] { return this.audiocpp ? Object.keys(this.cfg.voices ?? {}) : []; }

  /** 〔声音:名字〕里的名字 → 服务端音色；认不出（包括换回本来的声音）就是本来的声音 */
  private voiceId(name?: string): string | undefined {
    if (!name || !this.audiocpp) return this.cfg.voice;
    const v = this.cfg.voices ?? {};
    const key = name.trim();
    return v[key] ?? Object.entries(v).find(([k]) => key.includes(k) || k.includes(key))?.[1] ?? this.cfg.voice;
  }

  private warmed = false;
  /** 所有声音都预热完（测延迟时等它，免得排在预热请求后面） */
  voicesReady: Promise<void> = Promise.resolve();
  /** 把每个声音都先合成一个字：服务端第一次用某个声音要先编码参考音频（约 0.5–1.3 秒），之后走缓存（约 0.1 秒） */
  private warmVoices() {
    if (this.warmed || !this.audiocpp) return;
    this.warmed = true;
    const ids = [...new Set([this.cfg.voice, ...Object.values(this.cfg.voices ?? {})])];
    this.voicesReady = (async () => {
      for (const id of ids) {
        await this._synth('嗯。', undefined, AbortSignal.timeout(60000), () => {}, id).catch((e) => console.warn(`[breeze] 预热声音 ${id ?? '参考音频'} 失败：${(e as Error).message}`));
      }
    })();
  }

  async warm(): Promise<void> {
    if (!(this.audiocpp && this.cfg.voice)) this.refBlob();
    const r = await fetch(`${this.base}/health`, { signal: AbortSignal.timeout(5000) }).catch((e) => { throw new Error(`连不上 Breeze TTS（${this.base}）：${(e as Error).message}`); });
    if (!r.ok) throw new Error(`Breeze TTS 还没就绪：HTTP ${r.status}`);
    this.warmVoices();
  }

  /** 音色来自参考音频（用哪些角色见 characters） */
  setVoice(_voice?: string) {}

  newSession(opts: { instruction?: string; voice?: string } = {}): SpeechSession {
    const prev = this.last;
    const s = new BreezeSession(this, prev, this.cfg.tone ? opts.instruction : undefined, this.voiceId(opts.voice));
    this.last = s.closed;
    return s;
  }

  close() {}

  /** @internal */
  get _prebufferBytes() { return Math.round(((this.cfg.prebufferMs ?? 150) / 1000) * TTS_RATE) * 2; }

  /** @internal 合成一句，PCM（s16le，24kHz）分块交给 onChunk。pytorch 服务端一次只接一个请求，刚打断的那句还在收尾时会回 409，稍等重试（audiocpp 会自己排队） */
  async _synth(text: string, instruction: string | undefined, signal: AbortSignal, onChunk: (pcm: Uint8Array) => void, voice = this.cfg.voice) {
    const cfgScale = instruction ? Math.max(this.cfg.cfgScale ?? 1, 4) : this.cfg.cfgScale ?? 1;
    const json = () => {
      const stream = { stream_chunk_policy: this.cfg.stream?.policy ?? 'fixed', stream_frames_per_event: this.cfg.stream?.framesPerEvent ?? 2 };
      const b: Record<string, unknown> = { model: this.cfg.model ?? 'breeze', input: text, response_format: 'pcm', stream_format: 'audio', seed: this.cfg.seed ?? 42, options: { guidance_scale: cfgScale, ...stream, ...(instruction ? { instruct: instruction } : {}) } };
      if (voice) b.voice = voice;
      else { b.voice_ref = { type: 'base64', data: (this.refBase64 ??= this.refBytes().toString('base64')) }; b.reference_text = this.cfg.refText; }
      return JSON.stringify(b);
    };
    const form = () => {
      const f = new FormData();
      f.set('text', text);
      f.set('ref_audio', this.refBlob(), 'ref.wav');
      f.set('ref_text', this.cfg.refText ?? '');
      f.set('seed', String(this.cfg.seed ?? 42));
      f.set('cfg_scale', String(cfgScale));
      if (instruction) f.set('instruction', instruction);
      return f;
    };
    let r: Response;
    for (let i = 0; ; i++) {
      r = this.audiocpp
        ? await fetch(`${this.base}/v1/audio/speech`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: json(), signal })
        : await fetch(`${this.base}/v1/audio/speech`, { method: 'POST', body: form(), signal });
      if (r.status !== 409 || i >= 50) break;
      await r.body?.cancel();
      await new Promise((res) => setTimeout(res, 100));
    }
    if (!r.ok || !r.body) throw new Error(`Breeze TTS 错误 HTTP ${r.status}: ${(await r.text().catch(() => '')).slice(0, 200)}`);
    const rate = Number(r.headers.get('x-sample-rate'));
    if (rate && rate !== TTS_RATE) throw new Error(`Breeze TTS 采样率 ${rate}，界面只播 ${TTS_RATE}`);
    let odd: number | undefined; // 16 位样本可能被切在两个网络包之间
    const reader = r.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      let buf = value;
      if (odd !== undefined) { const b = new Uint8Array(buf.length + 1); b[0] = odd; b.set(buf, 1); buf = b; odd = undefined; }
      if (buf.length & 1) { odd = buf[buf.length - 1]; buf = buf.subarray(0, buf.length - 1); }
      if (buf.length) onChunk(buf);
    }
  }
}

class BreezeSession implements SpeechSession {
  onAudio: (pcm: Uint8Array) => void = () => {};
  onEnd: () => void = () => {};
  onError: (e: Error) => void = () => {};
  dead = false;
  readonly closed: Promise<void>;
  private close!: () => void;
  private buf = '';
  private queue: string[] = [];
  /** 已经送出过一句（之后的短句要并进下一句） */
  private started = false;
  /** 还没攒够起播缓冲：先存着 */
  private held: Uint8Array[] | undefined = [];
  private heldBytes = 0;
  private finished = false;
  private running = false;
  private ctrl = new AbortController();

  /** prev：上一段话合成完才开始这一段（段与段按顺序出声）；voice：这一段用服务端的哪个声音 */
  constructor(private client: BreezeTtsClient, private prev: Promise<void>, private instruction?: string, private voice?: string) {
    this.closed = new Promise((res) => { this.close = res; });
  }

  sendText(text: string) {
    if (this.dead || this.finished || !text) return;
    this.buf += text;
    let m;
    let from = 0;
    while ((m = SENTENCE.exec(this.buf.slice(from)))) {
      const end = from + m[0].length;
      // 第一句不等（越早出声越好）；后面的短句留着，和下一句一起送
      if (this.started || this.queue.length ? letters(this.buf.slice(0, end)) >= MIN_SENTENCE : true) {
        this.push(this.buf.slice(0, end));
        this.buf = this.buf.slice(end);
        from = 0;
      } else from = end;
    }
    void this.pump();
  }

  finish() {
    if (this.dead || this.finished) return;
    this.finished = true;
    this.push(this.buf);
    this.buf = '';
    void this.pump();
  }

  cancel() {
    if (this.dead) return;
    this.dead = true;
    this.ctrl.abort();
    this.close();
  }

  private push(s: string) { if (/[\p{L}\p{N}]/u.test(s)) this.queue.push(s.trim()); }

  /** 起播缓冲：一段话开头先攒够 prebuffer 再一起交出去，之后来多少交多少 */
  private emit(pcm: Uint8Array) {
    if (this.dead) return;
    if (!this.held) return this.onAudio(pcm);
    this.held.push(pcm);
    this.heldBytes += pcm.length;
    if (this.heldBytes >= this.client._prebufferBytes) this.release();
  }

  private release() {
    const held = this.held;
    this.held = undefined;
    if (!held?.length || this.dead) return;
    const out = new Uint8Array(this.heldBytes);
    let o = 0;
    for (const b of held) { out.set(b, o); o += b.length; }
    this.onAudio(out);
  }

  private async pump() {
    if (this.running || this.dead) return;
    this.running = true;
    try {
      await this.prev;
      while (this.queue.length && !this.dead) {
        // 前一句合成时又排了几句：并成一个请求，少一次句间停顿
        let text = this.queue.shift()!;
        while (this.queue.length && text.length + this.queue[0].length <= MAX_REQUEST) text += this.queue.shift()!;
        this.started = true;
        if (process.env.STARDUST_DEBUG) console.log(`[breeze->] ${this.voice ?? ''} ${text.slice(0, 30)}`);
        await this.client._synth(text, this.instruction, this.ctrl.signal, (pcm) => this.emit(pcm), this.voice);
        this.release(); // 一句很短、没攒够缓冲也要放出去
      }
    } catch (e) {
      if (!this.dead) { this.dead = true; this.onError(e as Error); this.close(); }
      return;
    } finally {
      this.running = false;
    }
    if (this.dead) return;
    if (this.queue.length) return void this.pump(); // 等前一段时又来了字
    if (this.finished) { this.dead = true; this.close(); this.onEnd(); }
  }
}
