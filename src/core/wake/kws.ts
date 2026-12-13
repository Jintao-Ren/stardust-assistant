// 本机唤醒词检测（sherpa-onnx 关键词检测，离线运行，不上传任何声音）
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CHARACTERS, DEFAULT_CHARACTER, type Character } from '../../shared/characters';

export interface WakeConfig {
  /** 是否启用唤醒词（关闭后只能点击或快捷键唤醒） */
  enabled?: boolean;
  /** 关键词，sherpa-onnx 的拼音分词格式，如 "n ǐ h ǎo ài w ēi @你好艾薇" */
  keywords?: string[];
  /** 越小越灵敏（也越容易误触），默认 0.12 */
  threshold?: number;
  /** 唤醒后多少毫秒没有说话就回到待命，默认 10000 */
  followupMs?: number;
}

/** 当前角色的唤醒词常见念法：你好的变调（ní hǎo）、名字的不同声调，都算唤醒 */
export function defaultKeywords(character: Character = CHARACTERS[DEFAULT_CHARACTER]): string[] {
  return character.wakeKeywords;
}
export const MODEL_DIR = 'models/sherpa-onnx-kws-zipformer-wenetspeech-3.3M-2024-01-01';

export class WakeWord {
  private kws: any;
  private stream: any;
  private cooldownUntil = 0;
  /** 自动增益：笔记本麦克风离得远时声音很小，放大到检测器喜欢的音量 */
  private gain = 1;

  /** modelDir：模型所在目录（绝对路径） */
  constructor(modelDir: string, cfg: WakeConfig = {}, character?: Character) {
    if (!existsSync(path.join(modelDir, 'tokens.txt'))) throw new Error(`找不到唤醒词模型：${modelDir}（运行 npm run setup:models 下载）`);
    const sherpa = require('sherpa-onnx-node'); // 原生模块，打包时保持 external
    const kwFile = path.join(mkdtempSync(path.join(tmpdir(), 'ivy-kws-')), 'keywords.txt');
    // 只保留模型认识的分词，避免一个写错的关键词让整个检测器起不来
    const tokens = new Set(readFileSync(path.join(modelDir, 'tokens.txt'), 'utf8').split('\n').map((l) => l.split(' ')[0]));
    const lines = (cfg.keywords?.length ? cfg.keywords : defaultKeywords(character)).filter((k) => k.split('@')[0].trim().split(/\s+/).every((t) => tokens.has(t)));
    if (!lines.length) throw new Error('唤醒词配置里没有模型认识的拼音分词');
    writeFileSync(kwFile, lines.join('\n') + '\n');
    const f = (n: string) => path.join(modelDir, n);
    this.kws = new sherpa.KeywordSpotter({
      featConfig: { sampleRate: 16000, featureDim: 80 },
      modelConfig: {
        transducer: {
          encoder: f('encoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx'),
          decoder: f('decoder-epoch-12-avg-2-chunk-16-left-64.onnx'),
          joiner: f('joiner-epoch-12-avg-2-chunk-16-left-64.int8.onnx'),
        },
        tokens: f('tokens.txt'),
        numThreads: 1,
        provider: 'cpu',
        debug: 0,
      },
      keywordsFile: kwFile,
      keywordsThreshold: cfg.threshold ?? 0.12,
      keywordsScore: 2.0,
    });
    this.stream = this.kws.createStream();
  }

  /** 送入 16k / 16bit PCM，检测到唤醒词时返回关键词 */
  accept(pcm: Uint8Array): string | undefined {
    const i16 = new Int16Array(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.byteLength - (pcm.byteLength % 2)));
    const f = new Float32Array(i16.length);
    let peak = 0;
    for (let i = 0; i < i16.length; i++) { f[i] = i16[i] / 32768; peak = Math.max(peak, Math.abs(f[i])); }
    // 只在有声音时调整增益（静音时保持不变，避免把底噪放大）
    if (peak > 0.01) this.gain += (Math.min(8, Math.max(1, 0.35 / peak)) - this.gain) * 0.3;
    if (this.gain > 1.01) for (let i = 0; i < f.length; i++) f[i] = Math.max(-1, Math.min(1, f[i] * this.gain));
    this.stream.acceptWaveform({ samples: f, sampleRate: 16000 });
    let hit: string | undefined;
    while (this.kws.isReady(this.stream)) {
      this.kws.decode(this.stream);
      const r = this.kws.getResult(this.stream);
      if (r.keyword) { this.kws.reset(this.stream); if (Date.now() > this.cooldownUntil) hit = r.keyword; }
    }
    if (hit) this.cooldownUntil = Date.now() + 1500;
    return hit;
  }

  /** 重新开始（例如刚从对话回到待命时，丢掉之前的音频上下文） */
  reset() { this.stream = this.kws.createStream(); }
}
