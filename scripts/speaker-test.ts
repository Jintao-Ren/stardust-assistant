// 声纹模块离线测试：npm run e2e speaker-test（需要 models/speaker 下的模型和原型缓存的 TTS 音频：先跑过 speaker-proto）
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AudioRing, estimateSnr, trimSpeech } from '../src/core/speaker/audio';
import { decide, withContext } from '../src/core/speaker/decide';
import { MAX_EMBEDDINGS, ProfileStore } from '../src/core/speaker/profiles';
import { DEFAULT_SPEAKER_MODEL, SpeakerId } from '../src/core/speaker';

let failed = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? '✓' : '✗'} ${msg}`); if (!ok) failed++; };

console.log('── 音频工具');
{
  const ring = new AudioRing(1);
  const mk = (n: number, f: (i: number) => number) => { const a = new Int16Array(n); for (let i = 0; i < n; i++) a[i] = f(i); return new Uint8Array(a.buffer); };
  ring.push(mk(8000, (i) => i)); ring.push(mk(16000, (i) => 8000 + i)); // 共 1.5 秒，缓冲只有 1 秒
  const s = ring.slice(ring.pos - 100);
  check(ring.pos === 24000 && s.length === 100 && Math.abs(s[99] * 32768 - 23999 + 8000 - 8000) < 1e5, '环形缓冲按绝对位置截取');
  check(ring.slice(0, 24000).length === 16000, '超出缓冲范围的部分被裁掉');

  let seed = 1; const r = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32 - 0.5; };
  const sig = new Float32Array(16000 * 3).map((_, i) => (i > 16000 && i < 16000 * 2 ? Math.sin(i / 5) * 0.3 : 0) + r() * 0.002);
  const t = trimSpeech(sig);
  check(t.length > 14000 && t.length < 18000, `去掉首尾静音（保留 ${(t.length / 16000).toFixed(2)} 秒）`);
  const snr = estimateSnr(sig)!;
  check(snr > 30, `干净信号的信噪比估计偏高（${snr.toFixed(0)} dB）`);
  const noisy = sig.map((v) => v + r() * 0.2);
  check(estimateSnr(noisy)! < 15, `加噪后信噪比估计下降（${estimateSnr(noisy)!.toFixed(0)} dB）`);
}

console.log('\n── 三档判定');
{
  check(decide(0.7, 30, 2).who === 'owner', '0.70 → 主人');
  check(decide(0.5, 30, 2).who === 'unsure', '0.50 → 不确定');
  check(decide(0.3, 30, 2).who === 'other', '0.30 → 非主人');
  check(decide(0.55, 12, 2).who === 'owner' && decide(0.55, 30, 2).who === 'unsure', '噪声下阈值放宽（0.55 在 12 dB 时算主人，干净时不确定）');
  check(decide(0.47, 5, 2).who === 'owner', '很吵时 0.47 也算主人');
  check(decide(0.9, 30, 0.5).who === 'unsure', '太短（<0.8 秒）不判');
  const v = decide(0.5, 30, 2);
  check(withContext(v, { who: 'owner', at: 1000 }, 20_000) === 'owner', '“不确定”沿用 1 分钟内上一句的主人');
  check(withContext(v, { who: 'owner', at: 1000 }, 100_000) === 'unsure', '隔太久不沿用');
  check(withContext(decide(0.2, 30, 2), { who: 'owner', at: 1000 }, 2000) === 'other', '明确的非主人立刻换人');
}

console.log('\n── 声纹库');
{
  const dir = mkdtempSync(path.join(tmpdir(), 'spk-'));
  const f = path.join(dir, 'v.json');
  const s = new ProfileStore(f);
  const unit = (i: number, d = 8) => { const v = new Array(d).fill(0); v[i % d] = 1; return v; };
  s.put({ id: 'owner', name: '阿远', role: 'owner', embeddings: [unit(0), unit(0), unit(0), unit(1)], createdAt: 1, updatedAt: 1 });
  check(new ProfileStore(f).owner?.name === '阿远', '重启后档案还在');
  check(Math.abs(s.score(s.owner!, unit(0)) - 1) < 1e-9, '最像的 3 个的平均分');
  const p = s.owner!;
  for (let i = 0; i < 30; i++) s.addEmbedding(p, unit(i % 5));
  check(p.embeddings.length === MAX_EMBEDDINGS, `嵌入数量有上限（${MAX_EMBEDDINGS}）`);
  s.clear();
  check(!new ProfileStore(f).owner, '清除后没有档案');
}

const ROOT = path.join(process.cwd(), 'models/speaker');
if (!existsSync(path.join(process.cwd(), DEFAULT_SPEAKER_MODEL)) || !existsSync(path.join(ROOT, 'tts-cache'))) {
  console.log('\n（跳过模型相关测试：缺少声纹模型或 TTS 缓存，先 npm run setup:speaker 并跑一次 speaker-proto）');
  console.log(failed ? `\n${failed} 项失败` : '\n全部通过');
  process.exit(failed ? 1 : 0);
}

const SENT = [
  '今天天气真不错，我想下午出去走一走，顺便买点水果回来。', '我最近在学做饭，昨天试着做了一道红烧排骨，味道还可以。', '你能帮我看看桌面上有哪些文件吗，我想整理一下。',
  '现在几点了', '帮我打开浏览器', '明天提醒我开会', '你好呀，今天过得怎么样', '把下载文件夹里的图片整理一下', '我有点累了，想休息一会儿', '播放一首轻松的音乐', '周末我们去爬山吧', '帮我查一下明天的天气',
];
const A = 'zh_female_vv_uranus_bigtts', B = 'zh_male_m191_uranus_bigtts', C = 'zh_female_xiaohe_uranus_bigtts';
const load = (v: string, i: number, rate = 0) => {
  const b = readFileSync(path.join(ROOT, 'tts-cache', `${v}.${rate}.${Buffer.from(SENT[i]).toString('hex').slice(0, 24)}.f32`));
  return new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4).slice();
};
let seed = 7; const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32 - 0.5; };
/** 模拟真实麦克风窗口：前面 0.6 秒底噪，后面 0.4 秒底噪，加指定信噪比的噪声 */
const windowOf = (x: Float32Array, snr = 40) => {
  const body = trimSpeech(x), sigma = Math.sqrt(body.reduce((s, v) => s + v * v, 0) / body.length) / 10 ** (snr / 20);
  const out = new Float32Array(body.length + 16000);
  for (let i = 0; i < out.length; i++) out[i] = (i >= 9600 && i < 9600 + body.length ? body[i - 9600] : 0) + (rnd() + rnd()) * sigma * 1.7;
  return out;
};

console.log('\n── 注册质量检查');
const spk = new SpeakerId({ modelPath: path.join(process.cwd(), DEFAULT_SPEAKER_MODEL) });
{
  const e = spk.newEnroller();
  const clean = windowOf(load(A, 0));
  check(!e.check(windowOf(load(A, 3).slice(0, 12000))).ok, '太短的一句被拒绝（并给出提示）');
  check(!e.check(clean.map((v) => v * 0.002)).ok, '声音太小被拒绝');
  check(!e.check(clean.map((v) => Math.max(-1, Math.min(1, v * 60)))).ok, '削波（声音太大）被拒绝');
  check(!e.check(windowOf(load(A, 0), 8)).ok, '太吵（信噪比 8 dB）被拒绝');
  const ok = e.check(clean);
  check(ok.ok, '干净的一句通过');
  if (ok.ok) e.accept(ok.emb);
  for (const i of [1, 2]) { const r = e.check(windowOf(load(A, i))); if (r.ok) e.accept(r.emb); }
  const wrong = e.check(windowOf(load(B, 0)));
  check(!wrong.ok && /不太像/.test((wrong as any).hint), '中途换了另一个人念，被识别出来');
}

console.log('\n── 注册 + 识别（主人=音色 A；访客=音色 B、C）');
{
  const e = spk.newEnroller();
  for (const i of [0, 1, 2, 7, 8]) { const r = e.check(windowOf(load(A, i))); if (r.ok) e.accept(r.emb); }
  check(e.done, `5 句全部通过质量检查（${e.index}/5）`);
  const { profile, looMean, noisy } = e.finish('阿远');
  check(!noisy, `留一验证通过（平均 ${looMean.toFixed(2)}）`);
  spk.saveProfile(profile);
  check(spk.enrolled, '已注册');

  const test = [3, 4, 5, 6, 9, 10, 11];
  const run = (v: string, snr: number, rate = 0) => test.map((i) => spk.identify(windowOf(load(v, i, rate), snr)).verdict);
  const show = (vs: ReturnType<typeof run>) => vs.map((x) => `${{ owner: '主', unsure: '?', other: '他' }[x.who]}${x.score.toFixed(2)}`).join(' ');
  const own = run(A, 40), ownNoise = run(A, 15), ownFast = run(A, 40, 40);
  console.log(`  主人 干净  ${show(own)}\n  主人 15dB  ${show(ownNoise)}\n  主人 语速+40% ${show(ownFast)}`);
  check(own.filter((v) => v.who === 'owner').length >= 6 && own.every((v) => v.who !== 'other'), '主人（干净）≥6/7 判为主人，且没有被判为他人');
  check(ownNoise.every((v) => v.who !== 'other') && ownNoise.filter((v) => v.who === 'owner').length >= 4, '主人（15 dB 噪声）不会被判为他人，多数仍判主人');
  check(ownFast.every((v) => v.who !== 'other'), '主人语速变快时不会被判为他人');
  for (const [name, v] of [['访客 B（男）', B], ['访客 C（另一女声）', C]] as const) {
    const clean = run(v, 40), noise = run(v, 15);
    console.log(`  ${name} 干净 ${show(clean)}  |  15dB ${show(noise)}`);
    check(clean.every((x) => x.who !== 'owner') && clean.filter((x) => x.who === 'other').length >= 5, `${name}：从不判为主人，多数判为他人`);
    check(noise.every((x) => x.who !== 'owner'), `${name}（噪声）：从不判为主人`);
  }
  // 在线适应
  const hi = spk.identify(windowOf(load(A, 3), 40));
  const n0 = spk.store.owner!.embeddings.length;
  const added = Array.from({ length: 8 }, () => spk.adapt(hi.emb, { ...hi.verdict, who: 'owner', score: hi.verdict.hi + 0.2 })).filter(Boolean).length;
  check(added === 5 && spk.store.owner!.embeddings.length === n0 + 5, `在线适应每天最多 5 个（实际补入 ${added}）`);
  check(!spk.adapt(hi.emb, { ...hi.verdict, who: 'owner', score: hi.verdict.hi + 0.01 }), '分数只略高于阈值时不补入');
  check(!spk.adapt(hi.emb, { ...hi.verdict, who: 'unsure', score: 0.9 }), '非“主人”判定不补入');
}

console.log('\n── 多人：A=老金、B=小梅 各自注册，C 是访客');
{
  const two = new SpeakerId({ modelPath: path.join(process.cwd(), DEFAULT_SPEAKER_MODEL) });
  for (const [v, name, id] of [[A, '老金', 'a'], [B, '小梅', 'b']] as const) {
    const e = two.newEnroller();
    for (const i of [0, 1, 2, 7, 8]) { const r = e.check(windowOf(load(v, i))); if (r.ok) e.accept(r.emb); }
    two.saveProfile(e.finish(name, id).profile);
  }
  check(two.store.profiles.length === 2, '两个人都注册了');
  const who = (v: string, snr = 40) => [3, 4, 5, 6, 9, 10, 11].map((i) => { const r = two.identify(windowOf(load(v, i), snr)); return r.verdict.who === 'owner' ? r.profile?.name : r.verdict.who; });
  const a = who(A), b = who(B), c = who(C);
  console.log(`  A ${a.join(' ')}\n  B ${b.join(' ')}\n  C ${c.join(' ')}`);
  check(!a.includes('小梅') && a.filter((x) => x === '老金').length >= 6, '老金的话认成老金，从不认成小梅');
  check(!b.includes('老金') && b.filter((x) => x === '小梅').length >= 6, '小梅的话认成小梅，从不认成老金');
  check(c.every((x) => x === 'other' || x === 'unsure'), '第三个人不会被认成已注册的人');
  // 同名重录 = 替换，不是新增
  const e2 = two.newEnroller();
  for (const i of [0, 1, 2, 7, 8]) { const r = e2.check(windowOf(load(A, i))); if (r.ok) e2.accept(r.emb); }
  two.saveProfile(e2.finish('老金', 'a').profile);
  check(two.store.profiles.length === 2 && two.store.profiles[0].name === '老金', '同一个人重录是替换，顺序不变');
  two.store.rename('b', '梅梅'); two.store.remove('a');
  check(two.store.profiles.length === 1 && two.store.profiles[0].name === '梅梅', '改名、删除一个人');
}

console.log(failed ? `\n${failed} 项失败` : '\n全部通过');
process.exit(failed ? 1 : 0);
