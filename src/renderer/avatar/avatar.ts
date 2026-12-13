import type { AssistantState } from '../../shared/types';
import type { AvatarRenderer } from './types';

/** 每种状态一组目标参数，运行时平滑插值（原型见 prototype.html） */
const TARGETS: Record<AssistantState, { radius: number; spread: number; noise: number; spin: number; bright: number; color: [number, number, number] }> = {
  idle:      { radius: .78, spread: .55, noise: .10, spin: .10, bright: .55, color: [.45, .62, 1.0] },
  listening: { radius: .90, spread: .65, noise: .16, spin: .18, bright: .85, color: [.35, .80, 1.0] },
  thinking:  { radius: .62, spread: .35, noise: .07, spin: 1.10, bright: .95, color: [.68, .52, 1.0] },
  speaking:  { radius: .84, spread: .60, noise: .14, spin: .28, bright: 1.0, color: [.55, .78, 1.0] },
  acting:    { radius: .74, spread: .30, noise: .05, spin: .70, bright: .95, color: [1.0, .72, .35] },
};

const VS = `
attribute vec3 aDir; attribute vec4 aRnd;
uniform float uTime,uRadius,uSpread,uNoise,uLevel,uSpin,uAspect,uPx;
varying float vA;
void main(){
  float t=uTime;
  float ang=t*uSpin*(0.4+aRnd.x*0.6);
  float c=cos(ang), s=sin(ang);
  vec3 d=vec3(c*aDir.x+s*aDir.z, aDir.y, -s*aDir.x+c*aDir.z);
  float shell=1.0+(aRnd.x-0.5)*uSpread;
  float core=aRnd.w<0.4 ? 0.12+0.5*aRnd.x*aRnd.x : 1.0;
  float wave=sin(d.y*6.0+t*3.5+aRnd.y*6.2832)*0.5+0.5;
  float n=sin(d.x*4.0+t*0.9+aRnd.y*6.2832)*sin(d.y*3.0-t*0.7)*sin(d.z*5.0+t*0.5);
  float r=uRadius*shell*core*(1.0+uNoise*n+uLevel*wave*0.38);
  vec3 p=d*r;
  float tl=0.35; p=vec3(p.x, cos(tl)*p.y-sin(tl)*p.z, sin(tl)*p.y+cos(tl)*p.z);
  float z=p.z+3.2;
  vec2 xy=p.xy/z*2.6; xy.x/=uAspect;
  gl_Position=vec4(xy,0.0,1.0);
  gl_PointSize=uPx*(0.7+aRnd.z*1.8)*(1.0+uLevel*0.6)/z;
  vA=clamp(1.5-(z-2.2)*0.55,0.25,1.4)*(0.55+0.45*aRnd.z)*(aRnd.w<0.4?1.6:1.0)*1.8;
}`;
const FS = `
precision mediump float; varying float vA; uniform vec3 uColor; uniform float uBright;
void main(){ float d=length(gl_PointCoord-0.5); float a=smoothstep(0.5,0.0,d); a*=a; vec3 col=mix(uColor,vec3(1.0),0.35*a)*vA*uBright; gl_FragColor=vec4(col*a,a); }`;

const N = 9000;

/** 艾薇形象：粒子球。外部只需要 setState() 与 setLevel()（0..1 的音频能量）。 */
export class ParticleAvatar implements AvatarRenderer {
  private gl: WebGLRenderingContext;
  private prog: WebGLProgram;
  private u: Record<string, WebGLUniformLocation | null> = {};
  private cur = { ...TARGETS.idle, color: [...TARGETS.idle.color] as [number, number, number] };
  private state: AssistantState = 'idle';
  private level = 0;
  private levelTarget = 0;
  private last = performance.now();
  private raf = 0;
  private observer: ResizeObserver;

  /** tight：更集中的形态（助手模式用），粒子范围更小、更聚拢 */
  constructor(private canvas: HTMLCanvasElement, private glow?: HTMLElement, private tight = false) {
    const gl = canvas.getContext('webgl', { premultipliedAlpha: true, alpha: true, antialias: false });
    if (!gl) throw new Error('WebGL 不可用');
    this.gl = gl;
    const sh = (type: number, src: string) => { const o = gl.createShader(type)!; gl.shaderSource(o, src); gl.compileShader(o); if (!gl.getShaderParameter(o, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(o) ?? 'shader'); return o; };
    const prog = gl.createProgram()!;
    gl.attachShader(prog, sh(gl.VERTEX_SHADER, VS));
    gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FS));
    gl.linkProgram(prog);
    gl.useProgram(prog);
    this.prog = prog;

    const dir = new Float32Array(N * 3), rnd = new Float32Array(N * 4);
    for (let i = 0; i < N; i++) {
      const u = Math.random() * 2 - 1, th = Math.random() * Math.PI * 2, r = Math.sqrt(1 - u * u);
      dir.set([r * Math.cos(th), u, r * Math.sin(th)], i * 3);
      rnd.set([Math.random(), Math.random(), Math.random() ** 2, Math.random()], i * 4);
    }
    const attr = (name: string, data: Float32Array, size: number) => {
      gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
      gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
      const l = gl.getAttribLocation(prog, name);
      gl.enableVertexAttribArray(l);
      gl.vertexAttribPointer(l, size, gl.FLOAT, false, 0, 0);
    };
    attr('aDir', dir, 3);
    attr('aRnd', rnd, 4);
    for (const n of ['uTime', 'uRadius', 'uSpread', 'uNoise', 'uLevel', 'uSpin', 'uAspect', 'uPx', 'uColor', 'uBright']) this.u[n] = gl.getUniformLocation(prog, n);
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
    this.canvas.width = w; this.canvas.height = h;
    const gl = this.gl;
    gl.viewport(0, 0, w, h);
    gl.uniform1f(this.u.uAspect, w / h);
    gl.uniform1f(this.u.uPx, (h * 9) / 800);
  }

  private frame(now: number) {
    const dt = Math.min(0.05, (now - this.last) / 1000);
    this.last = now;
    const tgt = TARGETS[this.state], k = 1 - Math.exp(-dt * 3.5), c = this.cur;
    c.radius += (tgt.radius - c.radius) * k;
    c.spread += (tgt.spread - c.spread) * k;
    c.noise += (tgt.noise - c.noise) * k;
    c.spin += (tgt.spin - c.spin) * k;
    c.bright += (tgt.bright - c.bright) * k;
    for (let i = 0; i < 3; i++) c.color[i] += (tgt.color[i] - c.color[i]) * k;
    // 能量：上升快、下降慢，更像真实声音包络
    this.level += (this.levelTarget - this.level) * (1 - Math.exp(-dt * (this.levelTarget > this.level ? 18 : 6)));

    const gl = this.gl, u = this.u;
    if (this.glow) {
      this.glow.style.opacity = (0.18 + 0.35 * c.bright + 0.5 * this.level).toFixed(3);
      this.glow.style.transform = `translate(-50%,-50%) scale(${(0.9 + c.radius * 0.3 + this.level * 0.35).toFixed(3)})`;
    }
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.uniform1f(u.uTime, now / 1000);
    gl.uniform1f(u.uRadius, c.radius * (this.tight ? 0.8 : 1));
    gl.uniform1f(u.uSpread, c.spread * (this.tight ? 0.55 : 1));
    gl.uniform1f(u.uNoise, c.noise);
    gl.uniform1f(u.uLevel, this.level);
    gl.uniform1f(u.uSpin, c.spin);
    gl.uniform1f(u.uBright, c.bright);
    gl.uniform3fv(u.uColor, c.color);
    gl.drawArrays(gl.POINTS, 0, N);
    this.raf = requestAnimationFrame((t) => this.frame(t));
  }

  destroy() { cancelAnimationFrame(this.raf); this.observer.disconnect(); this.gl.getExtension('WEBGL_lose_context')?.loseContext(); }
}
