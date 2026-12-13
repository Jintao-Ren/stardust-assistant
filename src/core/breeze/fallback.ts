import type { SpeechClient, SpeechSession } from '../volc/tts';

/** 一直等不来第一包声音（比如服务所在的机器关了，连接要很久才超时）就当它坏了 */
const FIRST_AUDIO_MS = 8000;
/** 坏了之后每隔这么久查一次它好了没有 */
const RECHECK_MS = 30_000;

/**
 * 自己部署的语音合成（Breeze，跑在另一台机器上）出问题时用豆包兜底：
 * - 健康检查（warm）失败、或一段话还没出声就出错 / 超时：这一段话改用豆包重说一遍（一个字不丢），之后都用豆包；
 * - 改用豆包期间每 30 秒查一次 Breeze，好了就换回来。
 * 已经出了声的一段话中途断了不重说（会重复前半句），照常报错。
 */
export class FallbackTts implements SpeechClient {
  private down = false;
  /** 主服务最近一次出声的时间：前一段还在出声时，后一段排着队没出声不算坏 */
  private lastAudio = 0;
  private timer?: ReturnType<typeof setInterval>;

  constructor(
    private primary: SpeechClient,
    private backup: () => SpeechClient,
    private log: (level: 'info' | 'warn', text: string) => void,
    private opts: { firstAudioMs?: number; recheckMs?: number } = {},
  ) {}

  /** 现在是不是在用豆包兜底 */
  get usingBackup() { return this.down; }

  /** @internal 主服务出错：换成兜底，开始定时查它好了没有 */
  _fail(e: Error) {
    if (this.down) return;
    this.down = true;
    this.log('warn', `${e.message}；先用豆包的声音，每 ${Math.round((this.opts.recheckMs ?? RECHECK_MS) / 1000)} 秒看一次它恢复了没有`);
    this.timer = setInterval(() => void this.recheck(), this.opts.recheckMs ?? RECHECK_MS);
    this.timer.unref?.();
  }

  private checking = false;
  private async recheck() {
    if (this.checking || !this.down) return;
    this.checking = true;
    try {
      await this.primary.warm();
      this.down = false;
      clearInterval(this.timer);
      this.log('info', '自己部署的语音合成恢复了，换回原来的声音');
    } catch { /* 还没好 */ } finally { this.checking = false; }
  }

  async warm() {
    if (this.down) return this.backup().warm();
    try { await this.primary.warm(); } catch (e) { this._fail(e as Error); await this.backup().warm(); }
  }

  newSession(opts: { instruction?: string; voice?: string } = {}): SpeechSession {
    // 豆包没有那些“别的声音”，换声音的标签在兜底时忽略
    if (this.down) return this.backup().newSession({ instruction: opts.instruction });
    return new FallbackSession(this.primary.newSession(opts), () => this.backup().newSession({ instruction: opts.instruction }), {
      fail: (e) => this._fail(e),
      heard: () => { this.lastAudio = Date.now(); },
      quietMs: () => Date.now() - this.lastAudio,
      firstAudioMs: this.opts.firstAudioMs ?? FIRST_AUDIO_MS,
    });
  }

  setVoice(voice?: string) { this.primary.setVoice(voice); }
  voiceNames() { return this.primary.voiceNames?.() ?? []; }

  close() { clearInterval(this.timer); this.primary.close(); }
}

/** 先交给主服务说；还没出声就失败了，把收到的字全交给兜底重说 */
class FallbackSession implements SpeechSession {
  onAudio: (pcm: Uint8Array) => void = () => {};
  onEnd: () => void = () => {};
  onError: (e: Error) => void = () => {};
  private cur: SpeechSession;
  private text = '';
  private finished = false;
  private heard = false;
  private switched = false;
  private dead = false;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(primary: SpeechSession, private makeBackup: () => SpeechSession, private client: { fail(e: Error): void; heard(): void; quietMs(): number; firstAudioMs: number }) {
    this.cur = primary;
    primary.onAudio = (pcm) => {
      if (this.cur !== primary || this.dead) return;
      client.heard();
      if (!this.heard) { this.heard = true; clearTimeout(this.timer); }
      this.onAudio(pcm);
    };
    primary.onEnd = () => { if (this.cur === primary && !this.dead) { clearTimeout(this.timer); this.dead = true; this.onEnd(); } };
    primary.onError = (e) => { if (this.cur === primary && !this.dead) this.primaryFailed(e); };
  }

  private primaryFailed(e: Error) {
    clearTimeout(this.timer);
    if (this.heard || this.switched) { this.dead = true; this.onError(e); return; }
    this.client.fail(e);
    this.switched = true;
    const old = this.cur;
    const b = this.makeBackup();
    this.cur = b;
    old.cancel();
    b.onAudio = (pcm) => { if (!this.dead) this.onAudio(pcm); };
    b.onEnd = () => { if (!this.dead) { this.dead = true; this.onEnd(); } };
    b.onError = (err) => { if (!this.dead) { this.dead = true; this.onError(err); } };
    if (this.text) b.sendText(this.text);
    if (this.finished) b.finish();
  }

  sendText(text: string) {
    if (this.dead || !text) return;
    if (!this.switched) {
      this.text += text;
      if (!this.timer) this.arm(this.client.firstAudioMs); // 第一次有字要说才开始计时
    }
    this.cur.sendText(text);
  }

  /** 一直没出声就换兜底；主服务这期间在给前一段出声（排队）就接着等 */
  private arm(ms: number) {
    this.timer = setTimeout(() => {
      if (this.heard || this.dead || this.switched) return;
      const quiet = this.client.quietMs(), limit = this.client.firstAudioMs;
      if (quiet < limit) return this.arm(limit - quiet);
      this.primaryFailed(new Error(`自己部署的语音合成 ${Math.round(limit / 1000)} 秒没出声`));
    }, ms);
  }

  finish() {
    if (this.dead) return;
    this.finished = true;
    this.cur.finish();
  }

  cancel() {
    if (this.dead) return;
    this.dead = true;
    clearTimeout(this.timer);
    this.cur.cancel();
  }
}
