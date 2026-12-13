// 麦克风采集（16k PCM + 能量）与流式播放（24k PCM，可瞬时清空、可压低音量）

const MIC_WORKLET = `
class MicProcessor extends AudioWorkletProcessor {
  constructor() { super(); this.buf = new Int16Array(3200); this.n = 0; this.sum = 0; this.rn = 0; }
  process(inputs, outputs) {
    const c = inputs[0] && inputs[0][0];
    if (!c) return true;
    for (let i = 0; i < c.length; i++) {
      const s = Math.max(-1, Math.min(1, c[i]));
      this.buf[this.n++] = s * 32767;
      this.sum += s * s; this.rn++;
      if (this.rn === 320) { this.port.postMessage({ t: 'rms', v: Math.sqrt(this.sum / 320) }); this.sum = 0; this.rn = 0; }
      if (this.n === 3200) { const b = this.buf.slice(0).buffer; this.port.postMessage({ t: 'pcm', b }, [b]); this.n = 0; }
    }
    return true;
  }
}
registerProcessor('mic', MicProcessor);`;

const PLAYER_WORKLET = `
class PlayerProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.q = []; this.cur = null; this.pos = 0; this.playing = false;
    this.gain = 1; this.target = 1; this.tick = 0; this.sum = 0; this.cnt = 0; this.left = 0;
    this.port.onmessage = (e) => {
      const d = e.data;
      if (d.t === 'push') { this.q.push(d.f); this.left += d.f.length; }
      else if (d.t === 'clear') { this.q = []; this.cur = null; this.pos = 0; this.left = 0; }
      else if (d.t === 'gain') this.target = d.v;
    };
  }
  process(inputs, outputs) {
    const o = outputs[0][0];
    let had = false;
    for (let i = 0; i < o.length; i++) {
      if (!this.cur || this.pos >= this.cur.length) { this.cur = this.q.shift() || null; this.pos = 0; }
      this.gain += (this.target - this.gain) * 0.002;
      let v = 0;
      if (this.cur) { v = this.cur[this.pos++] * this.gain; had = true; this.left--; }
      o[i] = v; this.sum += v * v; this.cnt++;
    }
    if (had && !this.playing) { this.playing = true; this.port.postMessage({ t: 'start' }); }
    if (!had && this.playing) { this.playing = false; this.port.postMessage({ t: 'empty' }); }
    if (++this.tick % 4 === 0) { this.port.postMessage({ t: 'level', v: Math.sqrt(this.sum / this.cnt), left: this.left }); this.sum = 0; this.cnt = 0; }
    return true;
  }
}
registerProcessor('player', PlayerProcessor);`;

const moduleUrl = (src: string) => URL.createObjectURL(new Blob([src], { type: 'application/javascript' }));

export class Mic {
  private ctx?: AudioContext;
  private stream?: MediaStream;

  /** 回声消除与降噪由 Chromium 提供；关闭自动增益，避免把回声放大 */
  async start(onPcm: (b: ArrayBuffer) => void, onRms: (rms: number) => void) {
    this.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: false, channelCount: 1 } });
    const ctx = new AudioContext({ sampleRate: 16000 });
    this.ctx = ctx;
    await ctx.audioWorklet.addModule(moduleUrl(MIC_WORKLET));
    const node = new AudioWorkletNode(ctx, 'mic');
    node.port.onmessage = (e) => (e.data.t === 'pcm' ? onPcm(e.data.b) : onRms(e.data.v));
    const mute = ctx.createGain();
    mute.gain.value = 0;
    ctx.createMediaStreamSource(this.stream).connect(node);
    node.connect(mute).connect(ctx.destination);
  }

  stop() {
    this.stream?.getTracks().forEach((t) => t.stop());
    void this.ctx?.close();
    this.ctx = undefined;
    this.stream = undefined;
  }
}

export interface PlayerEvents { onStart(): void; onEmpty(): void; onLevel(rms: number): void; onState?(state: string): void }

export class Player {
  private node?: AudioWorkletNode;
  private ctx!: AudioContext;
  ready!: Promise<void>;
  /** 播放线程最近一次回报的时间：它在跑就每 ~20ms 报一次音量，停了说明音频输出卡住了 */
  lastTick = performance.now();
  /** 播放线程上次回报时还没播的样本数，以及那之后又塞进去的 */
  private left = 0;
  private pushedSince = 0;

  constructor(private ev: PlayerEvents) { this.init(); }

  get state() { return this.ctx.state; }

  private init() {
    const ctx = new AudioContext({ sampleRate: 24000 });
    this.ctx = ctx;
    this.node = undefined;
    this.lastTick = performance.now();
    ctx.onstatechange = () => { if (this.ctx === ctx) this.ev.onState?.(ctx.state); };
    this.ready = (async () => {
      await ctx.audioWorklet.addModule(moduleUrl(PLAYER_WORKLET));
      const node = new AudioWorkletNode(ctx, 'player', { outputChannelCount: [1] });
      node.port.onmessage = (e) => {
        if (this.ctx !== ctx) return;
        const d = e.data;
        this.lastTick = performance.now();
        if (d.t === 'start') this.ev.onStart();
        else if (d.t === 'empty') this.ev.onEmpty();
        else if (d.t === 'level') { this.ev.onLevel(d.v); this.left = d.left ?? 0; this.pushedSince = 0; }
      };
      node.connect(ctx.destination);
      this.node = node;
      await ctx.resume();
    })();
  }

  /** 试着唤醒卡住的输出 */
  resume() { return this.ctx.resume().catch(() => {}); }

  /** 丢掉卡住的播放器，重新建一个（排队的音频一起丢掉） */
  reset() {
    const old = this.ctx;
    this.init();
    void old.close().catch(() => {});
  }

  push(pcm: Uint8Array) {
    const i16 = new Int16Array(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.byteLength - (pcm.byteLength % 2)));
    const f = new Float32Array(i16.length);
    for (let i = 0; i < i16.length; i++) f[i] = i16[i] / 32768;
    this.pushedSince += f.length;
    this.node?.port.postMessage({ t: 'push', f }, [f.buffer]);
  }

  /** 已经排队、还没播出去的声音有多长（毫秒）：真人数字人按它安排每帧画面什么时候显示 */
  aheadMs() {
    const played = Math.max(0, performance.now() - this.lastTick) * 24;
    return (Math.max(0, this.left - played) + this.pushedSince) / 24;
  }

  clear() { this.left = 0; this.pushedSince = 0; this.node?.port.postMessage({ t: 'clear' }); }
  setGain(v: number) { this.node?.port.postMessage({ t: 'gain', v }); }
}
