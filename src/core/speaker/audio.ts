/** 16 kHz 单声道 PCM 的环形缓冲：按“累计样本数”定位，用来从连续麦克风流里截出某一句话 */
export const RATE = 16000;

export class AudioRing {
  private buf: Float32Array;
  /** 已收到的累计样本数（下一个样本的绝对位置） */
  pos = 0;

  constructor(private seconds = 12) { this.buf = new Float32Array(seconds * RATE); }

  push(pcm: Uint8Array) {
    const n = Math.floor(pcm.byteLength / 2);
    const i16 = new Int16Array(pcm.buffer, pcm.byteOffset, n);
    for (let i = 0; i < n; i++) this.buf[(this.pos + i) % this.buf.length] = i16[i] / 32768;
    this.pos += n;
  }

  /** 截取 [from, to) 的绝对位置区间；超出缓冲范围的部分会被裁掉 */
  slice(from: number, to = this.pos): Float32Array {
    const lo = Math.max(from, this.pos - this.buf.length, 0), hi = Math.min(to, this.pos);
    const out = new Float32Array(Math.max(0, hi - lo));
    for (let i = 0; i < out.length; i++) out[i] = this.buf[(lo + i) % this.buf.length];
    return out;
  }

  /** 最近 sec 秒 */
  last(sec: number) { return this.slice(this.pos - Math.round(sec * RATE)); }
}

const FR = 320; // 20 ms
const frameRms = (x: Float32Array) => {
  const out: number[] = [];
  for (let i = 0; i + FR <= x.length; i += FR) { let s = 0; for (let j = i; j < i + FR; j++) s += x[j] * x[j]; out.push(Math.sqrt(s / FR)); }
  return out;
};

/** 去掉首尾静音（能量低于峰值帧的 10%） */
export function trimSpeech(x: Float32Array): Float32Array {
  const r = frameRms(x);
  if (!r.length) return x;
  const thr = Math.max(...r) * 0.1;
  let a = r.findIndex((v) => v > thr), b = r.length - 1;
  if (a < 0) return new Float32Array(0);
  while (b > a && r[b] <= thr) b--;
  return x.slice(a * FR, Math.min(x.length, (b + 1) * FR));
}

/** 粗估信噪比（dB）：安静帧（10 分位）当底噪，响亮帧（90 分位）当语音。窗口里没有足够静音时返回 undefined */
export function estimateSnr(x: Float32Array): number | undefined {
  const r = frameRms(x).sort((a, b) => a - b);
  if (r.length < 20) return undefined;
  const noise = Math.max(r[Math.floor(r.length * 0.1)], 1e-5), speech = r[Math.floor(r.length * 0.9)];
  // 90 分位帧比平均语音电平高约 7 dB（实测用已知信噪比的合成数据标定），扣掉后才是整体信噪比
  return 20 * Math.log10(speech / noise) - 7;
}

export const rms = (x: Float32Array) => Math.sqrt(x.reduce((s, v) => s + v * v, 0) / Math.max(1, x.length));
export const clipFraction = (x: Float32Array) => x.reduce((n, v) => n + (Math.abs(v) >= 0.99 ? 1 : 0), 0) / Math.max(1, x.length);
