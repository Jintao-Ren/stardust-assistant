import type { AssistantState } from '../../shared/types';
import type { AvatarRenderer } from './types';

/**
 * 神经网络形象：一个明亮的核心 + 外围神经元网络 + 交缠的轨道。
 * 信号脉冲沿连线流动，方向和密度表达状态：
 * 待命 稀疏缓慢 · 聆听 向内汇聚 · 思考 密集快速 · 说话 向外扩散并随声音起伏 · 执行 琥珀色路径
 */

interface Params { spin: number; activity: number; flow: number; speed: number; bright: number; core: number; scale: number; tint: [number, number, number]; pulse: [number, number, number] }

const P: Record<AssistantState, Params> = {
  idle:      { spin: .09, activity: .12, flow: 1,  speed: .7,  bright: .85, core: .95, scale: .97, tint: [.55, .7, 1],  pulse: [.8, .9, 1] },
  listening: { spin: .14, activity: .45, flow: -1, speed: 1.2, bright: 1.1, core: 1.15, scale: 1.02, tint: [.5, .78, 1], pulse: [.75, 1, 1] },
  thinking:  { spin: .5,  activity: 1,   flow: 1,  speed: 2.6, bright: 1.15, core: 1.3, scale: .95, tint: [.68, .6, 1],  pulse: [.9, .78, 1] },
  speaking:  { spin: .22, activity: .55, flow: 1,  speed: 1.7, bright: 1.2, core: 1.25, scale: 1.02, tint: [.55, .78, 1], pulse: [.85, .95, 1] },
  acting:    { spin: .32, activity: .85, flow: 1,  speed: 2.0, bright: 1.1, core: 1.2, scale: .98, tint: [.62, .7, 1],  pulse: [1, .74, .38] },
};

const COMMON = `
uniform float uAngle, uTilt, uScale, uAspect;
vec3 place(vec3 p){
  float c=cos(uAngle), s=sin(uAngle);
  p=vec3(c*p.x+s*p.z, p.y, -s*p.x+c*p.z);
  float ct=cos(uTilt), st=sin(uTilt);
  p=vec3(p.x, ct*p.y-st*p.z, st*p.y+ct*p.z);
  return p*uScale;
}
vec4 project(vec3 p, out float z){ z=p.z+3.0; vec2 xy=p.xy/z*2.9; xy.x/=uAspect; return vec4(xy,0.0,1.0); }`;

const LINE_VS = `
attribute vec3 aPos; attribute vec3 aEdge; // aEdge: t(0..1 沿线位置), 种子, 长度
uniform float uTime;
varying float vT; varying float vSeed; varying float vDepth; varying float vLen;
${COMMON}
void main(){ float z; vec3 p=place(aPos); gl_Position=project(p,z); vT=aEdge.x; vSeed=aEdge.y; vLen=aEdge.z; vDepth=clamp(1.45-(z-2.2)*0.6,0.25,1.3); }`;

const LINE_FS = `
precision mediump float;
varying float vT; varying float vSeed; varying float vDepth; varying float vLen;
uniform float uTime, uActivity, uFlow, uSpeed, uBright, uBase, uLevel;
uniform vec3 uTint, uPulse;
void main(){
  float on=step(fract(vSeed*13.7), uActivity);
  float head=fract(uTime*uSpeed*(0.55+fract(vSeed*7.1)*0.9)+vSeed);
  if(uFlow<0.0) head=1.0-head;
  float d=vT-head;
  float pulse=exp(-d*d*180.0)*on;
  float base=uBase*(1.0-vLen*0.9);
  vec3 col=uTint*base+uPulse*pulse*(0.85+uLevel*0.8);
  vec3 o=col*vDepth*uBright;
  gl_FragColor=vec4(o, max(o.r,max(o.g,o.b))); // 预乘 alpha：没有亮度的地方完全透明
}`;

const POINT_VS = `
attribute vec3 aPos; attribute vec2 aInfo; // 大小, 种子
uniform float uTime, uPx, uLevel;
varying float vA;
${COMMON}
void main(){
  float z; vec3 p=place(aPos); gl_Position=project(p,z);
  float tw=0.75+0.25*sin(uTime*(0.8+aInfo.y*2.0)+aInfo.y*40.0);
  gl_PointSize=uPx*aInfo.x*(1.0+uLevel*0.35)/z;
  vA=clamp(1.45-(z-2.2)*0.6,0.25,1.3)*tw;
}`;

const POINT_FS = `
precision mediump float; varying float vA; uniform vec3 uTint; uniform float uBright;
void main(){ float d=length(gl_PointCoord-0.5); float a=smoothstep(0.5,0.0,d); a*=a; vec3 c=mix(uTint,vec3(1.0),0.55*a)*vA*uBright; gl_FragColor=vec4(c*a,a); }`;

const CORE_VS = `
attribute vec2 aQuad; uniform float uAspect, uSize;
varying vec2 vUv;
void main(){ vUv=aQuad; vec2 xy=aQuad*uSize; xy.x/=uAspect; gl_Position=vec4(xy,0.0,1.0); }`;

const CORE_FS = `
precision mediump float; varying vec2 vUv; uniform float uTime, uCore, uLevel, uBright; uniform vec3 uTint;
void main(){
  float r=length(vUv);
  float breathe=0.92+0.08*sin(uTime*1.6);
  float k=uCore*breathe*(1.0+uLevel*0.6);
  float core=exp(-r*r*55.0/k)*1.2;
  float halo=exp(-r*r*7.0/k)*0.28;
  vec3 c=vec3(1.0)*core+uTint*halo;
  vec3 o=c*uBright;
  gl_FragColor=vec4(o, min(1.0, max(o.r,max(o.g,o.b))));
}`;

function rng(seed: number) { let a = seed >>> 0; return () => { a = (a * 1664525 + 1013904223) >>> 0; return a / 4294967296; }; }

export class NeuralAvatar implements AvatarRenderer {
  private gl: WebGLRenderingContext;
  private line: { p: WebGLProgram; buf: WebGLBuffer; count: number; knotBuf: WebGLBuffer; knotCount: number };
  private point: { p: WebGLProgram; buf: WebGLBuffer; count: number };
  private core: { p: WebGLProgram; buf: WebGLBuffer };
  private cur: Params = { ...P.idle, tint: [...P.idle.tint], pulse: [...P.idle.pulse] };
  private state: AssistantState = 'idle';
  private level = 0;
  private levelTarget = 0;
  private angle = 0;
  private last = performance.now();
  private raf = 0;
  private observer: ResizeObserver;
  private px = 1;

  constructor(private canvas: HTMLCanvasElement, private glow?: HTMLElement, private compact = false) {
    const gl = canvas.getContext('webgl', { premultipliedAlpha: true, alpha: true, antialias: true });
    if (!gl) throw new Error('WebGL 不可用');
    this.gl = gl;
    const rand = rng(20261025);

    // ---- 神经元：外层壳 + 中层 + 靠近核心的一簇 ----
    const N = compact ? 260 : 420;
    const nodes: [number, number, number][] = [];
    for (let i = 0; i < N; i++) {
      const u = rand() * 2 - 1, th = rand() * Math.PI * 2, q = Math.sqrt(1 - u * u);
      const band = rand();
      const r = band < 0.55 ? 0.78 + rand() * 0.22 : band < 0.85 ? 0.45 + rand() * 0.3 : 0.12 + rand() * 0.25;
      nodes.push([r * q * Math.cos(th), r * u, r * q * Math.sin(th)]);
    }

    // ---- 突触：每个节点连最近的几个邻居，内端在前，方便表达“向内/向外”流动 ----
    const K = 3, maxLen = 0.42;
    const seen = new Set<string>();
    const lines: number[] = [];
    const len = (a: number[], b: number[]) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
    for (let i = 0; i < N; i++) {
      const near = nodes.map((n, j) => [j, len(nodes[i], n)] as const).filter(([j]) => j !== i).sort((a, b) => a[1] - b[1]).slice(0, K);
      for (const [j, d] of near) {
        if (d > maxLen) continue;
        const key = i < j ? `${i}-${j}` : `${j}-${i}`;
        if (seen.has(key)) continue;
        seen.add(key);
        let a = nodes[i], b = nodes[j];
        if (Math.hypot(...a) > Math.hypot(...b)) [a, b] = [b, a];
        const seed = rand();
        lines.push(...a, 0, seed, d / maxLen, ...b, 1, seed, d / maxLen);
      }
    }
    // 从核心放射到部分中层节点的“轴突”
    for (let i = 0; i < N; i++) {
      const r = Math.hypot(...nodes[i]);
      if (r < 0.6 && rand() < 0.5) { const seed = rand(); lines.push(0, 0, 0, 0, seed, 0.6, ...nodes[i], 1, seed, 0.6); }
    }

    // ---- 交缠的轨道：两条 (2,3) 环面结，彼此错开 ----
    const knot: number[] = [];
    const S = 360;
    for (let k = 0; k < 2; k++) {
      const off = k * Math.PI / 3, R = 0.3, rr = 0.1;
      for (let i = 0; i < S; i++) {
        for (const ii of [i, i + 1]) {
          const t = (ii / S) * Math.PI * 2;
          const x = (R + rr * Math.cos(3 * t)) * Math.cos(2 * t + off);
          const z = (R + rr * Math.cos(3 * t)) * Math.sin(2 * t + off);
          const y = rr * Math.sin(3 * t) * 1.6;
          // 第二条绕 x 轴转一下，形成交缠
          const yy = k ? y * Math.cos(1.1) - z * Math.sin(1.1) : y, zz = k ? y * Math.sin(1.1) + z * Math.cos(1.1) : z;
          knot.push(x, yy, zz, ii / S, 0.37 + k * 0.31, 0.2);
        }
      }
    }

    const pts: number[] = [];
    for (const n of nodes) { const r = Math.hypot(...n); pts.push(...n, (r > 0.7 ? 1.8 : 2.3) + rand() * 1.8, rand()); }

    const mk = (vs: string, fs: string) => {
      const sh = (t: number, src: string) => { const o = gl.createShader(t)!; gl.shaderSource(o, src); gl.compileShader(o); if (!gl.getShaderParameter(o, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(o) ?? 'shader'); return o; };
      const p = gl.createProgram()!;
      gl.attachShader(p, sh(gl.VERTEX_SHADER, vs));
      gl.attachShader(p, sh(gl.FRAGMENT_SHADER, fs));
      gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) ?? 'link');
      return p;
    };
    const buf = (data: number[]) => { const b = gl.createBuffer()!; gl.bindBuffer(gl.ARRAY_BUFFER, b); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(data), gl.STATIC_DRAW); return b; };

    this.line = { p: mk(LINE_VS, LINE_FS), buf: buf(lines), count: lines.length / 6, knotBuf: buf(knot), knotCount: knot.length / 6 };
    this.point = { p: mk(POINT_VS, POINT_FS), buf: buf(pts), count: pts.length / 5 };
    this.core = { p: mk(CORE_VS, CORE_FS), buf: buf([-1, -1, 1, -1, -1, 1, 1, 1]) };

    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);
    gl.clearColor(0, 0, 0, 0);
    this.observer = new ResizeObserver(() => this.resize());
    this.observer.observe(canvas);
    this.resize();
    this.raf = requestAnimationFrame((t) => this.frame(t));
  }

  setState(s: AssistantState) { this.state = s; }
  setLevel(v: number) { this.levelTarget = Math.max(0, Math.min(1, v)); }

  private resize() {
    const dpr = Math.min(devicePixelRatio || 1, 2);
    const w = Math.max(1, Math.round(this.canvas.clientWidth * dpr)), h = Math.max(1, Math.round(this.canvas.clientHeight * dpr));
    this.canvas.width = w;
    this.canvas.height = h;
    this.gl.viewport(0, 0, w, h);
    this.px = (h * 8) / 800;
  }

  private attr(p: WebGLProgram, name: string, size: number, stride: number, offset: number) {
    const gl = this.gl, l = gl.getAttribLocation(p, name);
    if (offset === 0) for (let i = 0; i < 4; i++) gl.disableVertexAttribArray(i); // 每个程序只启用自己的属性
    if (l < 0) return;
    gl.enableVertexAttribArray(l);
    gl.vertexAttribPointer(l, size, gl.FLOAT, false, stride * 4, offset * 4);
  }

  private uni(p: WebGLProgram, vals: Record<string, number | number[]>) {
    const gl = this.gl;
    for (const [k, v] of Object.entries(vals)) {
      const l = gl.getUniformLocation(p, k);
      if (!l) continue;
      if (typeof v === 'number') gl.uniform1f(l, v); else gl.uniform3fv(l, v);
    }
  }

  private frame(now: number) {
    const dt = Math.min(0.05, (now - this.last) / 1000);
    this.last = now;
    const tgt = P[this.state], c = this.cur, k = 1 - Math.exp(-dt * 6);
    for (const key of ['spin', 'activity', 'flow', 'speed', 'bright', 'core', 'scale'] as const) c[key] += (tgt[key] - c[key]) * k;
    for (let i = 0; i < 3; i++) { c.tint[i] += (tgt.tint[i] - c.tint[i]) * k; c.pulse[i] += (tgt.pulse[i] - c.pulse[i]) * k; }
    this.level += (this.levelTarget - this.level) * (1 - Math.exp(-dt * (this.levelTarget > this.level ? 26 : 10)));
    this.angle += dt * c.spin;

    const gl = this.gl, t = now / 1000;
    const aspect = this.canvas.width / this.canvas.height;
    const breathe = 1 + Math.sin(t * 0.9) * 0.012;
    const scale = (this.compact ? 0.8 : 0.92) * c.scale * breathe * (1 + this.level * 0.09);
    const activity = Math.min(1, c.activity + (this.state === 'speaking' || this.state === 'listening' ? this.level * 0.5 : 0));
    const common = { uAngle: this.angle, uTilt: 0.32, uScale: scale, uAspect: aspect, uTime: t, uLevel: this.level, uBright: c.bright, uTint: c.tint };

    if (this.glow) {
      this.glow.style.opacity = (0.25 + 0.35 * c.bright + 0.4 * this.level).toFixed(3);
      this.glow.style.transform = `translate(-50%,-50%) scale(${(0.85 + c.core * 0.12 + this.level * 0.25).toFixed(3)})`;
    }
    gl.clear(gl.COLOR_BUFFER_BIT);

    // 突触与脉冲
    gl.useProgram(this.line.p);
    this.uni(this.line.p, { ...common, uActivity: activity, uFlow: c.flow, uSpeed: c.speed * (1 + this.level * 0.6), uBase: 0.34, uPulse: c.pulse });
    gl.bindBuffer(gl.ARRAY_BUFFER, this.line.buf);
    this.attr(this.line.p, 'aPos', 3, 6, 0);
    this.attr(this.line.p, 'aEdge', 3, 6, 3);
    gl.drawArrays(gl.LINES, 0, this.line.count);

    // 交缠轨道：转得比网络快一点，亮度一直有一段在流动
    this.uni(this.line.p, { uAngle: this.angle * 2.4 + 0.6, uActivity: 1, uFlow: 1, uSpeed: 0.25 + c.speed * 0.15, uBase: 0.4, uPulse: c.pulse.map((v) => v * 0.8) });
    gl.bindBuffer(gl.ARRAY_BUFFER, this.line.knotBuf);
    this.attr(this.line.p, 'aPos', 3, 6, 0);
    this.attr(this.line.p, 'aEdge', 3, 6, 3);
    gl.drawArrays(gl.LINES, 0, this.line.knotCount);

    // 神经元
    gl.useProgram(this.point.p);
    this.uni(this.point.p, { ...common, uPx: this.px });
    gl.bindBuffer(gl.ARRAY_BUFFER, this.point.buf);
    this.attr(this.point.p, 'aPos', 3, 5, 0);
    this.attr(this.point.p, 'aInfo', 2, 5, 3);
    gl.drawArrays(gl.POINTS, 0, this.point.count);

    // 核心
    gl.useProgram(this.core.p);
    this.uni(this.core.p, { uAspect: aspect, uSize: scale * 0.6, uTime: t, uCore: c.core, uLevel: this.level, uBright: c.bright, uTint: c.tint });
    gl.bindBuffer(gl.ARRAY_BUFFER, this.core.buf);
    this.attr(this.core.p, 'aQuad', 2, 2, 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

    this.raf = requestAnimationFrame((tt) => this.frame(tt));
  }

  destroy() { cancelAnimationFrame(this.raf); this.observer.disconnect(); this.gl.getExtension('WEBGL_lose_context')?.loseContext(); }
}
