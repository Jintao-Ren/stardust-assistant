import { existsSync } from 'node:fs';
import { RATE } from './audio';

/** sherpa-onnx 说话人嵌入模型（本机 CPU 推理）。输出 L2 归一化的向量。 */
export class SpeakerEncoder {
  private ex: any;
  readonly dim: number;

  constructor(modelPath: string) {
    if (!existsSync(modelPath)) throw new Error(`找不到声纹模型：${modelPath}（运行 npm run setup:speaker 下载）`);
    const sherpa = require('sherpa-onnx-node'); // 原生模块，打包时保持 external
    this.ex = new sherpa.SpeakerEmbeddingExtractor({ model: modelPath, numThreads: 2, debug: false, provider: 'cpu' });
    this.dim = this.ex.dim;
  }

  embed(samples: Float32Array): Float32Array {
    const st = this.ex.createStream();
    st.acceptWaveform({ sampleRate: RATE, samples });
    st.inputFinished();
    const e: Float32Array = this.ex.compute(st, false); // Electron 不允许外部缓冲区，默认的 true 会抛 External buffers are not allowed
    const n = Math.sqrt(e.reduce((s, v) => s + v * v, 0)) || 1;
    return Float32Array.from(e, (v) => v / n);
  }
}

export const cosine = (a: ArrayLike<number>, b: ArrayLike<number>) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };

export function normalizedMean(embs: ArrayLike<number>[]): Float32Array {
  const m = new Float32Array(embs[0].length);
  for (const e of embs) for (let i = 0; i < m.length; i++) m[i] += e[i];
  const n = Math.sqrt(m.reduce((s, v) => s + v * v, 0)) || 1;
  return m.map((v) => v / n);
}
