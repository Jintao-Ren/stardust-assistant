// 分析真人校准录音：npm run e2e calibrate-analyze [录音目录]（默认最近一次）。CAL_APPLY=1 时把推荐阈值写进 config/volc.local.json
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { applyThresholds, analyze, type Clip, type ExtraImpostors } from '../src/core/speaker/calibrate';
import { SpeakerEncoder } from '../src/core/speaker/encoder';
import { DEFAULT_SPEAKER_MODEL } from '../src/core/speaker';

const sherpa = require('sherpa-onnx-node');
const root = path.join(process.env.CAL_ROOT ?? process.cwd(), 'data/calibration');
const arg = process.argv[3] && !process.argv[3].startsWith('-') ? process.argv[3] : undefined;
const dir = arg ?? (existsSync(root) ? path.join(root, readdirSync(root).filter((d) => /^\d/.test(d)).sort().pop() ?? '') : '');
if (!dir || !existsSync(path.join(dir, 'manifest.json'))) { console.error(`找不到校准录音（${dir || root}）。先运行 npm run calibrate 录音。`); process.exit(1); }

const manifest = JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8')) as { clips: (Omit<Clip, 'samples' | 'id'> & { file: string })[] };
const clips: Clip[] = manifest.clips.map((c) => ({ ...c, id: c.file, samples: Float32Array.from(sherpa.readWave(path.join(dir, c.file)).samples as Float32Array) }));
console.log(`读取 ${clips.length} 段录音：${dir}`);

// 兜底的冒认者：原型缓存的 TTS 音色（每个音色取几句）+ sherpa-onnx 自带的 3 位公开真人录音
const extras: ExtraImpostors[] = [];
const models = path.join(process.cwd(), 'models/speaker');
const cache = path.join(models, 'tts-cache');
if (existsSync(cache)) {
  const files = readdirSync(cache).filter((f) => f.endsWith('.0.' + f.split('.0.')[1]) || f.includes('.0.'));
  const byVoice = new Map<string, Float32Array[]>();
  for (const f of files.filter((x) => x.includes('.0.'))) {
    const v = f.split('.0.')[0];
    const b = readFileSync(path.join(cache, f));
    const arr = byVoice.get(v) ?? [];
    if (arr.length < 6) arr.push(new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4).slice());
    byVoice.set(v, arr);
  }
  const pad = (x: Float32Array) => { const o = new Float32Array(x.length + 16000); o.set(x, 9600); return o; };
  extras.push({ name: '合成音色', windows: [...byVoice.values()].flat().map(pad) });
}
const pub: Float32Array[] = [];
for (const f of existsSync(path.join(models, 'wav')) ? readdirSync(path.join(models, 'wav')).filter((x) => x.includes('test')) : [])
  pub.push(Float32Array.from(sherpa.readWave(path.join(models, 'wav', f)).samples as Float32Array));
if (pub.length) extras.push({ name: '公开真人录音', windows: pub });

const enc = new SpeakerEncoder(path.join(process.cwd(), DEFAULT_SPEAKER_MODEL));
const res = analyze(clips, enc, extras);
writeFileSync(path.join(dir, 'report.md'), res.report);
writeFileSync(path.join(dir, 'result.json'), JSON.stringify({ recommended: res.recommended, owner: res.owner, impostors: res.impostors, warnings: res.warnings }, null, 2));
console.log('\n' + res.report);
console.log(`\n报告：${path.join(dir, 'report.md')}`);

if (process.env.CAL_APPLY === '1') {
  const cfgFile = path.join(process.cwd(), 'config/volc.local.json');
  applyThresholds({ readFileSync: (p, e) => readFileSync(p, e), writeFileSync }, cfgFile, res.recommended);
  console.log(`已把推荐阈值写入 ${cfgFile}（原文件备份为 .bak）`);
} else console.log('确认没问题后，加 CAL_APPLY=1 重新运行即可把推荐阈值写进配置：CAL_APPLY=1 npm run e2e calibrate-analyze');
process.exit(0);
