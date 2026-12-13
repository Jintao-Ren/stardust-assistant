import type { AssistantState } from '../../shared/types';
import type { ExpressionId } from '../../shared/expressions';
import type { AvatarRenderer } from './types';
import { idleMotion } from './idle-motion';

/** 数字人要用到的播放器能力：把声音交给播放器、问它前面还排着多少声音 */
export interface DigitalAudio {
  play(pcm: Uint8Array): void;
  aheadMs(): number;
}

const MAGIC = 0x31464844; // 'DHF1'，小端
/** 没带声音的画面（待机）最多比“排着的声音播完”再提前这么久排上：见 frameTime */
const IDLE_LEAD_MS = 120;

/**
 * 一帧画面什么时候显示。带声音的：它的声音开始播的时候（前面排着的声音播完）。
 * 不带声音的（待机）：接在上一帧后面 40ms，但不能比排着的声音播完再晚 IDLE_LEAD_MS 以上——
 * 服务端某一步算慢了会一口气补发几帧，只往后排的话每补一次就永远多提前一截，提前超过队列能放的 60 帧（2.4 秒）后，
 * 每来一帧就把马上该显示的那帧挤掉，画面就停住不动了（直到她再开口）。
 */
export function frameTime(now: number, lastAt: number, aheadMs: number, audio: boolean): number {
  if (audio) return now + aheadMs;
  return Math.min(Math.max(now, lastAt + 40), now + aheadMs + IDLE_LEAD_MS);
}
/** 声音从停到响时先垫一点静音，免得服务端一批一批（160ms）送来的声音在播放器里断续 */
const PREROLL_MS = 120;
const SILENCE = new Uint8Array(24 * PREROLL_MS * 2);

/** 回复里的表情 → 服务端的表情片段（没列的就保持待机） */
const CLIP_OF: Partial<Record<ExpressionId, string>> = {
  开心: 'smile', 大笑: 'smile', 心动: 'smile', 调皮: 'smile', 哼歌: 'smile',
  害羞: 'shy', // 尴尬、难过不放：即梦的“害羞”是咧嘴笑，难过时笑不对
  思考: 'think', // 疑惑不放：带着疑问说话时往上看不对
  // 担心、惊讶不放片段：即梦的“担心”是皱眉瞪眼，放一点点也太重
};
/** 同一个片段这么久之内不重复放（一段话里连着几句都是“开心”，笑一次就够） */
const CLIP_REPEAT_MS = 12000;

/**
 * 真人数字人：连单独部署的数字人服务（不在开源版里）。要说的话（24k PCM）送过去，服务端回来的每一帧画面都带着它那 40ms 的声音；
 * 声音交给播放器，画面按“前面还排着多少声音”安排显示时间，口型和声音对齐。
 * 连不上 / 断了就是 ready()=false，调用方直接自己播声音（不至于没声）。
 */
export class DigitalAvatar implements AvatarRenderer {
  private ws?: WebSocket;
  private ctx: CanvasRenderingContext2D;
  private observer: ResizeObserver;
  private raf = 0;
  private open = false;
  private closed = false;
  private retry?: ReturnType<typeof setTimeout>;
  /** 待显示的画面（按时间排好） */
  private queue: { at: number; img: ImageBitmap }[] = [];
  private shown?: ImageBitmap;
  private lastAt = 0;
  /** 送出去还没收回来的声音（样本数）：一句话说完要等它们回来才算播完 */
  private outstanding = 0;
  /** 这一轮被打断后，服务端还会回来几帧旧声音，丢掉 */
  private dropUntil = 0;
  private everOpen = false;
  private clips = new Set<string>();
  private lastClip = new Map<string, number>();
  private state: AssistantState = 'idle';
  /** 调试：开发者工具里看 __avatar.stats */
  stats = { audioFrames: 0, drawn: 0, skipped: 0, lateDecode: 0, aheadSum: 0, prerolls: 0 };

  /** 还没连上服务（或连不上）时显示的照片 */
  private poster?: HTMLImageElement;

  constructor(private canvas: HTMLCanvasElement, private url: string | undefined, private audio: DigitalAudio, private onMissing?: () => void, poster?: string, private onReady?: () => void) {
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('canvas 2d 不可用');
    this.ctx = ctx;
    this.observer = new ResizeObserver(() => this.resize());
    this.observer.observe(canvas);
    if (poster) {
      const img = new Image();
      img.onload = () => { this.poster = img; if (!this.shown) this.paint(); };
      img.src = poster;
    }
    this.resize();
    this.connect();
    this.raf = requestAnimationFrame(() => this.draw());
    // 一开始就连不上：交给调用方换回别的形象
    setTimeout(() => { if (!this.everOpen && !this.closed) this.onMissing?.(); }, 4000);
  }

  /** 连着服务、能对口型 */
  ready() { return this.open; }

  /** 还没回来的声音有多少毫秒 */
  pendingMs() { return this.outstanding / 24; }

  /** 送一段要说的话（24k 16 位 PCM） */
  feed(pcm: Uint8Array) {
    if (!this.open || !this.ws) return false;
    this.ws.send(pcm as Uint8Array<ArrayBuffer>);
    this.outstanding += pcm.byteLength >> 1;
    return true;
  }

  /** 打断：服务端丢掉没说完的，本地丢掉还没显示的画面 */
  clear() {
    if (this.open) this.ws?.send(JSON.stringify({ t: 'clear' }));
    this.outstanding = 0;
    this.dropUntil = performance.now() + 400;
    for (const f of this.queue) f.img.close();
    this.queue = [];
  }

  /** 等回复（思考）时做个思考的样子 */
  setState(s: AssistantState) {
    // 等回复时不放“思考”片段：回复一般一两秒就来，片段（往上看）还没放完她就开口了，看着像边说话边翻白眼
    this.state = s;
  }

  /** 这一句话的表情：放对应的表情片段（心情底色不放，免得一直在做表情） */
  setExpression(id: ExpressionId, opts: { baseline?: boolean } = {}) {
    const clip = CLIP_OF[id];
    if (!opts.baseline && clip) this.play(clip);
  }

  private play(clip: string) {
    if (!this.open || !this.clips.has(clip)) return;
    const now = performance.now();
    if (now - (this.lastClip.get(clip) ?? -Infinity) < CLIP_REPEAT_MS) return;
    this.lastClip.set(clip, now);
    this.ws?.send(JSON.stringify({ t: 'play', clip }));
  }
  setLevel(_l: number) {}

  destroy() {
    this.closed = true;
    clearTimeout(this.retry);
    cancelAnimationFrame(this.raf);
    this.observer.disconnect();
    this.ws?.close();
    for (const f of this.queue) f.img.close();
    this.shown?.close();
  }

  private connect() {
    if (this.closed || !this.url) return;
    const ws = new WebSocket(this.url);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    ws.onopen = () => { this.open = true; };
    ws.onclose = () => {
      this.open = false;
      this.outstanding = 0;
      if (!this.closed) this.retry = setTimeout(() => this.connect(), 2000);
    };
    ws.onerror = () => {};
    ws.onmessage = (e) => {
      if (e.data instanceof ArrayBuffer) { void this.onPacket(e.data); return; }
      try {
        const m = JSON.parse(String(e.data));
        if (m.t !== 'hello') return;
        this.clips = new Set(m.clips ?? []);
        if (!this.everOpen) { this.play('wave'); this.onReady?.(); } // 第一次出现：挥手打个招呼（声音由会话那边接上）
        this.everOpen = true;
      } catch { /* 不认识的消息 */ }
    };
  }

  private async onPacket(buf: ArrayBuffer) {
    const v = new DataView(buf);
    if (buf.byteLength < 16 || v.getUint32(0, true) !== MAGIC) return;
    const jl = v.getUint32(8, true), pl = v.getUint32(12, true);
    const now = performance.now();
    let at = frameTime(now, this.lastAt, this.audio.aheadMs(), false);
    if (pl) {
      this.outstanding = Math.max(0, this.outstanding - (pl >> 1));
      if (now < this.dropUntil) return;
      if (this.audio.aheadMs() < 20) { this.audio.play(SILENCE); this.stats.prerolls++; }
      // 这一帧在它的声音开始播的时候显示：前面排着的声音播完就轮到它
      at = frameTime(now, this.lastAt, this.audio.aheadMs(), true);
      this.stats.audioFrames++; this.stats.aheadSum += at - now;
      this.audio.play(new Uint8Array(buf, 16 + jl, pl));
    }
    this.lastAt = at;
    const img = await createImageBitmap(new Blob([new Uint8Array(buf, 16, jl)], { type: 'image/jpeg' }));
    if (this.closed) { img.close(); return; }
    if (performance.now() > at) this.stats.lateDecode++;
    let i = this.queue.length;  // 解码是异步的，按时间插进去
    while (i > 0 && this.queue[i - 1].at > at) i--;
    this.queue.splice(i, 0, { at, img });
    if (this.queue.length > 60) this.queue.shift()?.img.close(); // 显示跟不上：丢旧的
  }

  private draw() {
    if (this.closed) return;
    const now = performance.now();
    let next: ImageBitmap | undefined;
    while (this.queue.length && this.queue[0].at <= now) {
      if (next) this.stats.skipped++;
      next?.close();
      next = this.queue.shift()!.img;
    }
    if (next) { this.shown?.close(); this.shown = next; this.stats.drawn++; }
    this.paint(); // 每一帧都画：画面没换也要跟着呼吸、漂移（见 idle-motion.ts）
    this.raf = requestAnimationFrame(() => this.draw());
  }

  private resize() {
    const r = this.canvas.getBoundingClientRect(), dpr = devicePixelRatio || 1;
    this.canvas.width = Math.max(1, Math.round(r.width * dpr));
    this.canvas.height = Math.max(1, Math.round(r.height * dpr));
    this.paint();
  }

  /** 铺满画布（cover），竖向偏上对齐：脸在画面上三分之一，窄窗口里也不会把脸裁掉 */
  private paint() {
    const img = this.shown ?? this.poster, c = this.canvas, g = this.ctx;
    g.fillStyle = '#000';
    g.fillRect(0, 0, c.width, c.height);
    if (!img) return;
    g.imageSmoothingQuality = 'high';
    const iw = img instanceof HTMLImageElement ? img.naturalWidth : img.width, ih = img instanceof HTMLImageElement ? img.naturalHeight : img.height;
    const s = Math.max(c.width / iw, c.height / ih);
    const w = iw * s, h = ih * s;
    // 呼吸和镜头漂移：绕脸附近（画布上三分之一处）缩放、旋转，整幅一起动
    const m = idleMotion(performance.now() / 1000, this.motion);
    const cx = c.width / 2, cy = c.height * 0.38;
    g.save();
    g.translate(cx + m.dx * c.width, cy + m.dy * c.height);
    g.rotate(m.rot);
    g.scale(m.scale, m.scale);
    g.translate(-cx, -cy);
    g.drawImage(img, (c.width - w) / 2, Math.min(0, (c.height - h) * 0.3), w, h);
    g.restore();
  }

  /** 画面活动的幅度（0 = 不动，1 = 默认）；调试时在开发者工具里改 __avatar.motion 看效果 */
  motion = 1;
}
