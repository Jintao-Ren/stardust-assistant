import type { AssistantState } from '../../shared/types';
import { characterOf, type Character } from '../../shared/characters';
import { EXPRESSIONS, type ExpressionId, type Mark, type Motion } from '../../shared/expressions';
import type { AvatarRenderer } from './types';

/** 一句话的表情在她说完后保持多久再回到心情底色 */
const EXPRESSION_LINGER_MS = 3000;
/** 小动作的时长 */
const MOTION_MS = 900;

/**
 * 体验版：固定第一格底图，叠加局部图层——眨眼、随音量的嘴型，以及表情（眼睛、嘴取自其他格）、漫画符号和小动作。
 * 不整张换底图：各格之间有细微错位，整张换会抖。
 */
export class AnimeAvatar implements AvatarRenderer {
  private ctx: CanvasRenderingContext2D;
  private image = new Image();
  private state: AssistantState = 'idle';
  private target = 0;
  private level = 0;
  private raf = 0;
  private previous = performance.now();
  private nextBlink = performance.now() + 2600;
  private blinkStarted = -Infinity;
  private mouthLayers: HTMLCanvasElement[] = [];
  private eyeLayers: { image: HTMLCanvasElement; x: number; y: number }[] = [];
  private asideLayers: { image: HTMLCanvasElement; x: number; y: number }[] = [];
  private oMouth?: HTMLCanvasElement;
  private flatMouth?: HTMLCanvasElement;
  private observer: ResizeObserver;
  private lean = 0;
  private compact: boolean;
  private reduced = matchMedia('(prefers-reduced-motion: reduce)');
  private character: Character;
  /** 心情底色 */
  private baseline: ExpressionId = '平静';
  /** 正在显示的表情 */
  private expression: ExpressionId = '平静';
  private expressionAt = -Infinity;
  /** 一句话的表情什么时候回到底色（说完才开始计时） */
  private revertAt = Infinity;
  private motion: Motion = 'none';
  constructor(private canvas: HTMLCanvasElement, glow?: HTMLElement, character?: Character, onMissing?: () => void) {
    this.character = characterOf(character?.id);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D 不可用');
    this.ctx = ctx;
    this.compact = canvas.id === 'avatar';
    if (glow) glow.style.display = 'none';
    this.image.onload = () => { this.prepareEyes(); this.prepareMouths(); };
    this.image.onerror = () => onMissing?.(); // 素材还没放进 assets：交给调用方降级
    this.image.src = `./avatar/assets/${this.character.sheet}`;
    this.observer = new ResizeObserver(() => this.resize());
    this.observer.observe(canvas);
    this.resize();
    this.raf = requestAnimationFrame(t => this.frame(t));
  }
  setState(state: AssistantState) {
    // 这一轮说完（回到聆听 / 待命）才开始倒计时回到底色
    const busy = state === 'speaking' || state === 'thinking' || state === 'acting';
    if (!busy && this.expression !== this.baseline && this.revertAt === Infinity) this.revertAt = performance.now() + EXPRESSION_LINGER_MS;
    this.state = state;
    if (state !== 'speaking') { this.target = 0; this.level = 0; }
  }
  setLevel(level: number) { this.target = Number.isFinite(level) ? Math.max(0, Math.min(1, level)) : 0; }
  setExpression(id: ExpressionId, opts: { baseline?: boolean } = {}) {
    if (!(id in EXPRESSIONS)) return;
    if (opts.baseline) {
      const following = this.expression === this.baseline;
      this.baseline = id;
      if (following) this.show(id, false);
      return;
    }
    this.show(id, true);
    // 还没开口（表情标签比声音早到）就等说完再计时；已经不在说话了（比如只做表情）也给足时间
    this.revertAt = this.state === 'speaking' || this.state === 'thinking' || this.state === 'acting' ? Infinity : performance.now() + EXPRESSION_LINGER_MS + MOTION_MS;
  }
  private show(id: ExpressionId, animate: boolean) {
    if (id !== this.expression || animate) this.expressionAt = performance.now();
    this.expression = id;
    this.motion = animate ? EXPRESSIONS[id].motion : 'none';
  }

  /** 从某一格截一块局部，羽化边缘（只留眼睛 / 嘴附近的皮肤，不碰轮廓、肩膀） */
  private cut(col: number, row: number, sx: number, sy: number, w: number, h: number, inner: number) {
    const cw = this.image.naturalWidth / 3, ch = this.image.naturalHeight / 2;
    const layer = document.createElement('canvas');
    layer.width = w; layer.height = h;
    const ctx = layer.getContext('2d')!;
    ctx.drawImage(this.image, col * cw + sx, row * ch + sy, w, h, 0, 0, w, h);
    ctx.globalCompositeOperation = 'destination-in';
    ctx.translate(w / 2, h / 2);
    ctx.scale(w / 2, h / 2);
    const mask = ctx.createRadialGradient(0, 0, inner, 0, 0, 1);
    mask.addColorStop(0, '#fff'); mask.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = mask; ctx.fillRect(-1, -1, 2, 2);
    return layer;
  }
  /** 闭眼取自“闭眼”格；看向一边的眼睛取自“思考”格 */
  private prepareEyes() {
    const a = this.character.anime, aside = a.aside ?? { dx: 0, dy: 0 };
    this.eyeLayers = a.eyes.map(eye => ({ image: this.cut(1, 1, eye.x + eye.dx, eye.y + eye.dy, eye.w, eye.h, .88), x: eye.x, y: eye.y }));
    this.asideLayers = a.eyes.map(eye => ({ image: this.cut(2, 1, eye.x + aside.dx, eye.y + aside.dy, eye.w, eye.h, .88), x: eye.x, y: eye.y }));
  }
  /** 说话的嘴型取自“微张”“张嘴”两格；圆口取自“圆口”格；平嘴取自“思考”格 */
  private prepareMouths() {
    const m = this.character.anime.mouth, o = this.character.anime.oMouth ?? { dx: 0, dy: 0 }, aside = this.character.anime.aside ?? { dx: 0, dy: 0 };
    this.mouthLayers = [1, 2].map(frame => this.cut(frame, 0, m.x + m.srcDx[frame - 1], m.y, m.w, m.h, .8));
    this.oMouth = this.cut(0, 1, m.x + o.dx, m.y + o.dy, m.w, m.h, .8);
    this.flatMouth = this.cut(2, 1, m.x + aside.dx, m.y + aside.dy, m.w, m.h, .8);
  }
  private resize() {
    const dpr = Math.min(devicePixelRatio || 1, 2);
    this.canvas.width = Math.max(1, Math.round(this.canvas.clientWidth * dpr));
    this.canvas.height = Math.max(1, Math.round(this.canvas.clientHeight * dpr));
  }

  /** 小动作：返回位移（单格像素）和旋转（弧度）；droop / tilt 在表情持续期间保持一点 */
  private motionOffset(now: number): { dx: number; dy: number; rot: number } {
    if (this.reduced.matches) return { dx: 0, dy: 0, rot: 0 };
    const t = (now - this.expressionAt) / MOTION_MS, p = Math.min(1, Math.max(0, t));
    const ease = p * p * (3 - 2 * p);
    switch (this.motion) {
      case 'bounce': return { dx: 0, dy: t < 1 ? -Math.abs(Math.sin(p * Math.PI * 2)) * 14 * (1 - p * .5) : 0, rot: 0 };
      case 'shake': return { dx: t < 1 ? Math.sin(p * Math.PI * 8) * 7 * (1 - p) : 0, dy: 0, rot: 0 };
      case 'nod': return { dx: 0, dy: t < 1 ? Math.sin(p * Math.PI) * 8 : 0, rot: 0 };
      case 'droop': return { dx: 0, dy: ease * 6, rot: 0 };
      case 'tilt': return { dx: 0, dy: 0, rot: ease * -.035 };
      default: return { dx: 0, dy: 0, rot: 0 };
    }
  }

  private frame(now: number) {
    const dt = Math.min(.05, (now - this.previous) / 1000); this.previous = now;
    this.level += (this.target - this.level) * (1 - Math.exp(-dt * 22));
    if (now > this.revertAt) { this.revertAt = Infinity; this.show(this.baseline, false); }
    const c = this.ctx, w = this.canvas.width, h = this.canvas.height;
    c.clearRect(0, 0, w, h);
    if (this.image.complete && this.image.naturalWidth) {
      const sw = this.image.naturalWidth / 3, sh = this.image.naturalHeight / 2;
      // The source ends at the chest. Extend that edge beyond the viewport,
      // so the window itself crops the portrait rather than exposing a sticker edge.
      const full = this.character.anime.full;
      const height = full
        ? Math.min(h * 1.05 * sw / sh, w * .96 * sw / full.contentWidth) * sh / sw
        : this.compact ? h * 1.18 : h * 1.08;
      const width = height * sw / sh;
      const k = width / sw;
      const breath = this.reduced.matches ? 0 : Math.sin(now / 1800) * height * .002;
      const targetLean = this.reduced.matches ? 0 : this.state === 'thinking' ? -width * .012 : this.state === 'listening' ? width * .008 : 0;
      this.lean += (targetLean - this.lean) * (1 - Math.exp(-dt * 4));
      const mo = this.motionOffset(now);
      c.save();
      const center = this.compact ? w * .5 : w * .64;
      const x = center - width / 2 + this.lean + mo.dx * k;
      const y = (full ? h * .97 - full.bottom * height / sh : -height * (this.compact ? .04 : .01)) + breath + mo.dy * k;
      if (mo.rot) { const px = x + width / 2, py = y + height; c.translate(px, py); c.rotate(mo.rot); c.translate(-px, -py); }
      const spec = EXPRESSIONS[this.expression];
      const at = (layer: HTMLCanvasElement, sx: number, sy: number) => c.drawImage(layer, x + sx * k, y + sy * k, layer.width * k, layer.height * k);

      c.drawImage(this.image, 0, 0, sw, sh, x, y, width, height);
      // 嘴：说话时跟音量走；不说话时按表情
      const m = this.character.anime.mouth;
      let frame = 0;
      if (this.state === 'speaking' && this.target > .008) frame = this.level > .32 ? 2 : this.level > .10 ? 1 : 0;
      if (frame > 0 && this.mouthLayers[frame - 1]) at(this.mouthLayers[frame - 1], m.x, m.y);
      else if (this.state !== 'speaking' && spec.mouth === 'open' && this.mouthLayers[1]) at(this.mouthLayers[1], m.x, m.y);
      else if (this.state !== 'speaking' && spec.mouth === 'o' && this.oMouth) at(this.oMouth, m.x, m.y);
      else if (this.state !== 'speaking' && spec.mouth === 'flat' && this.flatMouth) at(this.flatMouth, m.x, m.y);
      // 眼睛：闭眼笑 / 单眼眨 / 看向一边；眨眼照常（闭眼笑时不用眨）
      if (spec.eyes === 'aside') for (const eye of this.asideLayers) at(eye.image, eye.x, eye.y);
      if (spec.eyes === 'smile') for (const eye of this.eyeLayers) at(eye.image, eye.x, eye.y);
      if (spec.eyes === 'wink' && this.eyeLayers[1]) at(this.eyeLayers[1].image, this.eyeLayers[1].x, this.eyeLayers[1].y);
      if (now > this.nextBlink) {
        this.blinkStarted = now;
        this.nextBlink = now + 3200 + Math.random() * 2500;
      }
      const elapsed = now - this.blinkStarted;
      const progress = elapsed < 75 ? elapsed / 75 : elapsed < 115 ? 1 : 1 - (elapsed - 115) / 120;
      const closure = Math.max(0, Math.min(1, progress));
      if (closure > 0 && spec.eyes !== 'smile') {
        c.globalAlpha = closure * closure * (3 - 2 * closure);
        this.eyeLayers.forEach((eye, i) => { if (!(spec.eyes === 'wink' && i === 1)) at(eye.image, eye.x, eye.y); });
        c.globalAlpha = 1;
      }
      const fade = Math.min(1, (now - this.expressionAt) / 250);
      for (const mark of spec.marks) this.drawMark(mark, now, fade, x, y, k);
      c.restore();
    }
    this.raf = requestAnimationFrame(t => this.frame(t));
  }

  /** 漫画符号，位置按眼睛和脸宽换算（单格像素），画在形象上 */
  private drawMark(mark: Mark, now: number, fade: number, x: number, y: number, k: number) {
    const c = this.ctx, [eL, eR] = this.character.anime.eyes, m = this.character.anime.mouth;
    const s = eR.x + eR.w - eL.x; // 脸宽（两眼外侧）
    const eyeY = Math.min(eL.y, eR.y), eyeB = Math.max(eL.y + eL.h, eR.y + eR.h);
    const P = (px: number, py: number) => [x + px * k, y + py * k] as const;
    const t = (now - this.expressionAt) / 1000;
    // 脸外侧的符号（问号、音符、爱心、汗滴……）画在离画布边缘远的那一侧：工作台里人物偏右，就画到左边
    const faceMid = eL.x + s / 2;
    const side = x + faceMid * k > this.canvas.width * .55 ? -1 : 1;
    const out = (d: number) => faceMid + side * (s / 2 + d);
    c.save();
    c.globalAlpha = fade;
    switch (mark) {
      case 'blush': {
        for (const [cx, cy] of [P(eL.x + eL.w * .35, eyeB + s * .06), P(eR.x + eR.w * .65, eyeB + s * .06)]) {
          const g = c.createRadialGradient(cx, cy, 0, cx, cy, s * .1 * k);
          g.addColorStop(0, 'rgba(255,105,125,.42)'); g.addColorStop(1, 'rgba(255,105,125,0)');
          c.fillStyle = g;
          c.beginPath(); c.ellipse(cx, cy, s * .1 * k, s * .05 * k, 0, 0, Math.PI * 2); c.fill();
        }
        break;
      }
      case 'sweat': {
        const [cx, cy] = P(out(s * .1), eyeY - s * .12 + Math.min(t, 1.5) * s * .05);
        drop(c, cx, cy, s * .055 * k, 'rgba(150,200,255,.9)');
        break;
      }
      case 'tear': {
        const fall = (t % 1.6) / 1.6;
        const [cx, cy] = P(eL.x + eL.w * .5, eyeB + s * .02 + fall * s * .25);
        c.globalAlpha = fade * (1 - fall * .7);
        drop(c, cx, cy, s * .04 * k, 'rgba(140,195,255,.95)');
        break;
      }
      case 'anger': {
        const [cx, cy] = P(out(s * .02), eyeY - s * .42);
        const r = s * .07 * k * (1 + Math.sin(t * 8) * .08);
        c.strokeStyle = '#e8384f'; c.lineWidth = Math.max(1.5, r * .32); c.lineCap = 'round';
        // 漫画里的“青筋”：四段向中心鼓起的弧，中间留一个十字缝
        for (const [sx, sy] of [[1, 1], [1, -1], [-1, 1], [-1, -1]]) {
          const toCenter = Math.atan2(-sy, -sx);
          c.beginPath(); c.arc(cx + sx * r * .95, cy + sy * r * .95, r * .8, toCenter - Math.PI * .32, toCenter + Math.PI * .32); c.stroke();
        }
        break;
      }
      case 'gloom': {
        c.strokeStyle = 'rgba(175,180,255,.55)'; c.lineWidth = Math.max(1, s * .014 * k); // 画在深色头发上也要看得见
        for (let i = 0; i < 7; i++) {
          const [lx, ly] = P(eL.x + (s * i) / 6, eyeY - s * .55);
          c.beginPath(); c.moveTo(lx, ly); c.lineTo(lx, ly + s * (.18 + (i % 2) * .06) * k); c.stroke();
        }
        break;
      }
      case 'sparkle': {
        for (const [i, [px, py]] of [[0, P(out(s * .22), eyeY - s * .32)], [1, P(faceMid - side * (s / 2 + s * .2), eyeY - s * .15)]] as const) {
          const tw = .6 + .4 * Math.sin(t * 5 + i * 2);
          star(c, px, py, s * .1 * k * tw, 'rgba(255,214,90,.95)');
        }
        break;
      }
      case 'question': {
        const [px, py] = P(out(s * .22), eyeY - s * .38 + Math.sin(t * 3) * s * .02);
        c.font = `bold ${Math.round(s * .26 * k)}px sans-serif`; c.fillStyle = '#7a8cff'; c.textAlign = 'center';
        c.fillText('?', px, py);
        break;
      }
      case 'exclaim': {
        const [px, py] = P(out(s * .2), eyeY - s * .3);
        c.font = `bold ${Math.round(s * .3 * k)}px sans-serif`; c.fillStyle = '#ff9f2e'; c.textAlign = 'center';
        c.fillText('!', px, py - Math.max(0, .25 - t) * s * .4 * k);
        break;
      }
      case 'notes': {
        c.font = `${Math.round(s * .17 * k)}px sans-serif`; c.fillStyle = '#5aa0ff'; c.textAlign = 'center';
        for (let i = 0; i < 2; i++) {
          const ph = ((t * .5 + i * .5) % 1);
          const [px, py] = P(out(s * (.15 + i * .12)) + Math.sin(ph * 6) * s * .03, m.y - ph * s * .6);
          c.globalAlpha = fade * (1 - ph);
          c.fillText(i ? '♫' : '♪', px, py);
        }
        break;
      }
      case 'heart': {
        const [px, py] = P(out(s * .2), eyeY - s * .28);
        const r = s * .085 * k * (1 + Math.sin(t * 6) * .12);
        c.fillStyle = 'rgba(255,90,130,.9)';
        c.beginPath();
        c.moveTo(px, py + r * .9);
        c.bezierCurveTo(px - r * 1.6, py - r * .2, px - r * .6, py - r * 1.3, px, py - r * .45);
        c.bezierCurveTo(px + r * .6, py - r * 1.3, px + r * 1.6, py - r * .2, px, py + r * .9);
        c.fill();
        break;
      }
    }
    c.restore();
  }
  destroy() { cancelAnimationFrame(this.raf); this.observer.disconnect(); }
}

function drop(c: CanvasRenderingContext2D, x: number, y: number, r: number, color: string) {
  c.fillStyle = color;
  c.beginPath();
  c.moveTo(x, y - r * 1.6);
  c.quadraticCurveTo(x + r, y - r * .2, x + r, y + r * .2);
  c.arc(x, y + r * .2, r, 0, Math.PI);
  c.quadraticCurveTo(x - r, y - r * .2, x, y - r * 1.6);
  c.fill();
}

function star(c: CanvasRenderingContext2D, x: number, y: number, r: number, color: string) {
  c.fillStyle = color;
  c.beginPath();
  for (let i = 0; i < 8; i++) {
    const a = i * Math.PI / 4, rr = i % 2 ? r * .3 : r;
    c.lineTo(x + Math.cos(a - Math.PI / 2) * rr, y + Math.sin(a - Math.PI / 2) * rr);
  }
  c.closePath(); c.fill();
}
