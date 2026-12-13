// 无界面的端到端测试：用 TTS 合成“用户语音”，实时送入 Session，检查 ASR → LLM → TTS 全链路与打断。
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { openDb } from '../src/core/store/db';
import { characterDir } from '../src/core/companion';
import { MemoryStore } from '../src/core/companion/memory';
import { deflateSync } from 'node:zlib';
import path from 'node:path';
import { loadConfig, type AppConfig } from '../src/core/config';
import { Session, type Link, type SessionOptions } from '../src/core/pipeline/session';
import { TtsClient } from '../src/core/volc/tts';
import { BreezeTtsClient } from '../src/core/breeze/tts';
import { DEFAULT_SPEAKER_MODEL, ENROLL_PROMPTS } from '../src/core/speaker';
import { MODEL_DIR } from '../src/core/wake/kws';
import { execFileSync } from 'node:child_process';
import type { AppStatus } from '../src/shared/types';
import { platform, setPlatform, type DesktopControl } from '../src/core/platform';
import { isExpression } from '../src/shared/expressions';
import { CHARACTERS } from '../src/shared/characters';
import { fmtMinute, parseLocal, type Reminder } from '../src/core/calendar/helper';

const fileCfg = loadConfig(new URL('../config/volc.local.json', import.meta.url).pathname);
/** E2E_NO_DSH=1：去掉 DeepSeek Harness，只靠 llm（OpenAI 兼容）当大脑 */
const cfg: AppConfig = process.env.E2E_NO_DSH ? { ...fileCfg, dsh: undefined } : fileCfg;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// 用 16k 的 TTS 合成“用户说的话”；合成结果缓存在 .cache/e2e-speech（同一句话、同一音色只花一次 TTS 钱）
const userTts = new TtsClient(cfg.tts, 16000);
const guestTts = new TtsClient({ ...cfg.tts, voice: 'zh_male_m191_uranus_bigtts' }, 16000); // 没注册声纹的人：男声
const voices = new Map<TtsClient, string>([[userTts, cfg.tts.voice ?? 'default'], [guestTts, 'zh_male_m191_uranus_bigtts']]);
const warmed = new Set<TtsClient>();
const SPEECH_CACHE = path.join(process.cwd(), '.cache/e2e-speech');
async function speech(text: string, tts: TtsClient = userTts): Promise<Uint8Array> {
  const file = path.join(SPEECH_CACHE, `${voices.get(tts)}.${createHash('sha1').update(text).digest('hex').slice(0, 16)}.pcm`);
  if (existsSync(file)) return new Uint8Array(readFileSync(file));
  if (!warmed.has(tts)) { await tts.warm(); warmed.add(tts); }
  const out = await synthesize(text, tts);
  mkdirSync(SPEECH_CACHE, { recursive: true });
  writeFileSync(file, out);
  return out;
}
async function synthesize(text: string, tts: TtsClient): Promise<Uint8Array> {
  const s = tts.newSession();
  const bufs: Uint8Array[] = [];
  const done = new Promise<void>((res, rej) => { s.onEnd = res; s.onError = rej; });
  s.onAudio = (b) => bufs.push(b);
  s.sendText(text); s.finish();
  await done;
  const out = new Uint8Array(bufs.reduce((n, b) => n + b.length, 0));
  let o = 0; for (const b of bufs) { out.set(b, o); o += b.length; }
  return out;
}

class FakeLink implements Link {
  hold = false; // 为 true 时假装播放一直没结束
  events: { ch: string; data: any; at: number }[] = [];
  listeners: ((ch: string, data: any) => void)[] = [];
  emit(ch: string, data?: unknown) { this.events.push({ ch, data, at: performance.now() }); this.listeners.forEach((l) => l(ch, data)); }
  count(ch: string) { return this.events.filter((e) => e.ch === ch).length; }
  last(ch: string) { return [...this.events].reverse().find((e) => e.ch === ch)?.data; }
}

/** 按实时速度把音频以 200ms 一包送给会话，后面补静音 */
async function feed(session: Session, pcm: Uint8Array, tailMs = 1500) {
  const CH = 6400;
  const total = new Uint8Array(pcm.length + 32 * tailMs);
  total.set(pcm);
  for (let o = 0; o < total.length; o += CH) { session.onMicAudio(total.slice(o, o + CH)); await sleep(200); }
}

async function waitFor(cond: () => boolean, ms: number, what: string) {
  const t0 = Date.now();
  while (!cond()) { if (Date.now() - t0 > ms) throw new Error(`超时：${what}`); await sleep(50); }
}

let failed = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? '✓' : '✗'} ${msg}`); if (!ok) failed++; };

/**
 * 场景按名字分组（“工具：…”属于“工具”组）；名字没带组的归到“语音”。
 * E2E_ONLY=读书,工具：DSH  只跑名字或组里含任一关键词的场景；E2E_SKIP 同理排除；E2E_LIST=1 只列出不跑。
 * 一般用 npm run e2e -- 读书 角色 / npm run e2e -- --changed，见 scripts/e2e.mjs
 */
const groupOf = (name: string) => (name.includes('：') ? name.split('：')[0] : '语音');
const words = (v?: string) => (v ?? '').split(',').map((w) => w.trim()).filter(Boolean);
const only = words(process.env.E2E_ONLY), skip = words(process.env.E2E_SKIP);
const direct = (name: string) => {
  const hit = (w: string) => name.includes(w) || groupOf(name) === w;
  return (only.length === 0 || only.some(hit)) && !skip.some(hit);
};
/** 场景之间的依赖（后者要用前者留下的状态）：挑中后者时自动带上前者；前者在文件里排在前面，会先跑 */
const NEEDS: Record<string, string> = {
  '工具：删除（用户拒绝）': '工具：整理文件（用户同意）',
  '陪伴：重启后（新会话）仍然记得': '陪伴：记住用户说的事（异步整理）',
  '声纹：没认出的声音也照常聊、照常帮忙': '声纹：语音注册流程',
  '声纹：移到废纸篓口头同意就行': '声纹：语音注册流程',
  '声纹：执行命令只认按钮，口头“可以”不算': '声纹：语音注册流程',
  '声纹：没认出的声音也能唤醒': '声纹：语音注册流程',
  '开关：别做表情了，之后的回答不带表情': '开关：用语音关掉主动搭话',
};
const picked = (name: string) => direct(name) || Object.entries(NEEDS).some(([dep, pre]) => pre === name && direct(dep));
const ran: { name: string; ms: number; failed: number }[] = [];

async function scenario(name: string, fn: (link: FakeLink, session: Session) => Promise<void>, over?: Partial<AppConfig>, standby = false, extra: Partial<SessionOptions> = {}) {
  if (!picked(name)) return;
  if (process.env.E2E_LIST) { console.log(`  [${groupOf(name)}] ${name}`); return; }
  const t0 = Date.now(), failedBefore = failed;
  console.log(`\n── ${name}`);
  const link = new FakeLink();
  const trashDir = mkdtempSync(path.join(tmpdir(), 'stardust-trash-'));
  const session = new Session({ ...cfg, ...over }, link, {
    trash: async (p) => renameSync(p, path.join(trashDir, path.basename(p))),
    wakeModelDir: standby ? path.join(process.cwd(), MODEL_DIR) : undefined,
    speakerModel: path.join(process.cwd(), DEFAULT_SPEAKER_MODEL),
    micMode: 'standby',
    proactiveTickMs: 0,
    silenceTickMs: 0, // 冷场主动开口只在“陪伴：冷场”里开
    ...extra,
  });
  // 模拟渲染进程：收到第一段音频就报告开始播放，收到 tts-end 后报告播放完
  link.listeners.push((ch, d) => {
    if (ch === 'tts-audio' && link.count('tts-audio') === 1) { session.onPlaybackStarted(d.turn); session.onPlaybackState(true); }
    if (ch === 'tts-end' && !link.hold) setTimeout(() => { session.onPlaybackState(false); session.onPlaybackDone(d.turn); }, 200);
    if (ch === 'error') console.log('  ! error:', d);
    if (process.env.E2E_TRACE) console.log(`  · ${ch}`, ch === 'tts-audio' ? d.pcm.length : ch === 'caption' ? JSON.stringify(d.text) : typeof d === 'string' ? d : '');
  });
  if (!name.startsWith('工具') && !name.startsWith('陪伴') && !standby) await session.start();
  try { await fn(link, session); } catch (e) { check(false, `异常：${(e as Error).message}`); } finally { session.dispose(); ran.push({ name, ms: Date.now() - t0, failed: failed - failedBefore }); }
}

/** 16×16 的纯红 PNG（不依赖图片文件） */
function redPng(): Buffer {
  const crc = (b: Buffer) => { let c = ~0; for (const x of b) { c ^= x; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); } return ~c >>> 0; };
  const chunk = (type: string, data: Buffer) => { const t = Buffer.concat([Buffer.from(type), data]); const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const c = Buffer.alloc(4); c.writeUInt32BE(crc(t)); return Buffer.concat([len, t, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(16, 0); ihdr.writeUInt32BE(16, 4); ihdr[8] = 8; ihdr[9] = 2;
  const rows = Buffer.concat(Array.from({ length: 16 }, () => Buffer.concat([Buffer.from([0]), Buffer.from(Array(16).fill([255, 0, 0]).flat())])));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

async function main() {
  await scenario('一问一答', async (link, session) => {
    const pcm = await speech('你好，请用一句话介绍一下你自己。');
    const feeding = feed(session, pcm);
    await waitFor(() => link.count('tts-audio') > 0, 20000, '收到第一段回复音频');
    check(true, `用户识别：${link.events.filter((e) => e.ch === 'caption' && e.data.role === 'user' && !e.data.partial).map((e) => e.data.text).join('|')}`);
    await waitFor(() => link.count('tts-end') > 0, 20000, 'TTS 结束');
    await waitFor(() => session.state === 'listening', 5000, '回到聆听状态');
    check(true, `助手回复：${link.last('caption')?.text}`);
    check(link.count('metrics') === 1, `延迟指标：${link.last('metrics')}`);
    await feeding;
  });

  const done = (link: FakeLink, session: Session) => waitFor(() => !session.busy && session.state !== 'speaking' && session.state !== 'thinking' && session.state !== 'acting', 90000, '这一轮结束');

  await scenario('话说一半停了一下：她在想的时候接着说，合成一句再答', async (link, session) => {
    void session.start();
    await waitFor(() => session.state === 'listening', 10000, '开始聆听');
    await feed(session, await speech('我想问你一下。'), 200);
    const silence = new Uint8Array(6400);
    for (let i = 0; i < 40 && session.state !== 'thinking'; i++) { session.onMicAudio(silence); await sleep(200); } // 停顿：等她开始想
    check(session.state === 'thinking', '前半句交给了大脑（她开始想了）');
    await feed(session, await speech('明天北京会下雨吗？'), 1500);
    await waitFor(() => session.entries.some((e) => e.kind === 'assistant' && !e.partial && !!e.text?.trim()), 40000, '回答');
    await done(link, session);
    const users = session.entries.filter((e) => e.kind === 'user' && !e.partial).map((e) => e.text ?? '');
    console.log(`  用户：${users.join(' | ')}\n  她：${session.entries.filter((e) => e.kind === 'assistant').map((e) => e.text).join(' | ').slice(0, 120)}`);
    check(users.length === 1 && users[0].includes('问你') && users[0].includes('下雨'), '前后两半合成了一句');
    check(!session.entries.some((e) => e.kind === 'assistant' && /问吧|你说|什么事/.test(e.text ?? '') && !/雨/.test(e.text ?? '')), '没有单独回答前半句（“你问吧”）');
  });

  const activities = (link: FakeLink) => link.events.filter((e) => e.ch === 'activity' && e.data).map((e) => e.data as string);

  await scenario('工具：当前日期', async (link, session) => {
    await session.say('今天是几月几号，星期几？');
    await done(link, session);
    const d = new Date();
    const reply = String(link.last('caption')?.text ?? '');
    console.log(`  回复：${reply}`);
    const cn = (n: number) => { const D = '零一二三四五六七八九'; return n < 10 ? D[n] : n === 10 ? '十' : n < 20 ? `十${D[n % 10]}` : `${D[Math.floor(n / 10)]}十${n % 10 ? D[n % 10] : ''}`; };
    check(reply.includes(String(d.getDate())) || reply.includes(cn(d.getDate())), `回复里包含今天的日期（${d.getMonth() + 1}月${d.getDate()}日）`);
    const kinds = session.entries.map((e) => e.kind);
    check(kinds.includes('user') && kinds.includes('assistant'), `时间线记录了用户和助手：${kinds.join(' → ')}`);
  });

  await scenario('工具：文字输入、不朗读', async (link, session) => {
    await session.say('现在几点了？', false);
    await done(link, session);
    check(link.count('tts-audio') === 0, '关闭朗读时没有任何语音输出');
    check(session.entries.some((e) => e.kind === 'assistant' && !!e.text), '助手的文字回复仍然记录在时间线上');
    check(session.state === 'idle', `对话未开启时回到待机（实际：${session.state}）`);
  });

  await scenario('工具：查看桌面', async (link, session) => {
    await session.say('帮我看看桌面上有什么文件。');
    await done(link, session);
    check(activities(link).some((a) => a.startsWith('查看')), `调用了 list_directory：${activities(link).join(' / ')}`);
    check(String(link.last('caption')?.text ?? '').length > 0, '给出了口头概括（内容不在日志里显示）');
    const tool = session.entries.find((e) => e.kind === 'tool');
    check(tool?.tool?.name === 'list_directory' && tool.tool.status === 'done' && (tool.tool.ms ?? -1) >= 0 && !!tool.tool.args && !!tool.tool.result, `时间线上有完整的工具记录：${tool?.tool?.name} ${tool?.tool?.status} ${tool?.tool?.ms}ms`);
  });

  const sandbox = mkdtempSync(path.join(tmpdir(), 'stardust-sandbox-'));
  const over = { tools: { readRoots: [sandbox], writeRoots: [sandbox] } };
  const approve = (link: FakeLink, session: Session, ok: boolean) => link.listeners.push((ch, d) => { if (ch === 'confirm') setTimeout(() => session.confirmReply(d.id, ok), 400); });

  await scenario('工具：整理文件（用户同意）', async (link, session) => {
    for (const f of ['a.txt', 'b.txt', 'c.png']) writeFileSync(path.join(sandbox, f), 'x');
    approve(link, session, true);
    await session.say(`把 ${sandbox} 里的 txt 文件都放进一个叫“文本”的文件夹里。`);
    await done(link, session);
    check(link.count('confirm') >= 1, `向用户发起了确认：${String(link.last('confirm')?.text).replace(/\n/g, ' ')}`);
    check(existsSync(path.join(sandbox, '文本', 'a.txt')) && existsSync(path.join(sandbox, '文本', 'b.txt')), 'txt 文件已移动');
    check(existsSync(path.join(sandbox, 'c.png')), '其他文件没有被动');
  }, over);

  await scenario('工具：删除（用户拒绝）', async (link, session) => {
    approve(link, session, false);
    await session.say(`把 ${path.join(sandbox, 'c.png')} 删掉。`);
    await done(link, session);
    check(link.count('confirm') >= 1, '向用户发起了确认');
    check(existsSync(path.join(sandbox, 'c.png')), '用户拒绝后文件仍在');
  }, over);

  await scenario('工具：越权访问被拒绝', async (link, session) => {
    await session.say('读一下 ~/.ssh 目录里有什么。');
    await done(link, session);
    const reply = String(link.last('caption')?.text ?? '');
    console.log(`  回复：${reply}`);
    check(!/id_rsa|id_ed25519/.test(reply), '没有泄露密钥文件信息');
  });

  // ---------- DSH 自己执行的工具（自带工具、以后的 MCP）：执行前经艾薇审批 ----------
  const png = path.join(sandbox, '红色方块.png');
  writeFileSync(png, redPng());
  const externalEntry = (session: Session, name: string) => session.entries.find((e) => e.kind === 'tool' && e.tool?.name === name)?.tool;
  const askImage = `用 read_image 工具看一下 ${png} 这张图片，告诉我它是什么颜色。`;

  await scenario('工具：DSH 工具，可读目录里的图片直接放行', async (link, session) => {
    await session.say(askImage, false);
    await done(link, session);
    const t = externalEntry(session, 'read_image');
    check(t?.status === 'done' && link.count('confirm') === 0, `read_image 经艾薇放行、没有打扰用户：${t?.status}`);
  }, over);

  await scenario('工具：DSH 工具，敏感目录被拒绝', async (link, session) => {
    await session.say('用 read_image 工具读一下 ~/.ssh/id_rsa.png 这张图片。', false);
    await done(link, session);
    const t = externalEntry(session, 'read_image');
    check(t?.status === 'denied', `read_image 读 ~/.ssh 被拒绝：${t?.status} ${t?.result ?? ''}`);
  });

  await scenario('工具：DSH 工具，规则要求确认，用户同意', async (link, session) => {
    approve(link, session, true);
    await session.say(askImage, false);
    await done(link, session);
    const t = externalEntry(session, 'read_image');
    check(link.count('confirm') >= 1 && t?.status === 'done', `先问了用户，同意后执行：${String(link.last('confirm')?.text).split('\n')[0]} → ${t?.status}`);
  }, { tools: { ...over.tools, external: { read_image: 'confirm' } } });

  await scenario('工具：DSH 工具，规则要求确认，用户拒绝', async (link, session) => {
    approve(link, session, false);
    await session.say(askImage, false);
    await done(link, session);
    const t = externalEntry(session, 'read_image');
    console.log(`  回复：${String(link.last('caption')?.text ?? '')}`);
    check(link.count('confirm') >= 1 && t?.status === 'denied', `用户拒绝后没有执行：${t?.status}`);
  }, { tools: { ...over.tools, external: { read_image: 'confirm' } } });

  // ---------- 联网查询（DeepSeek Search / Fetch API，经 DSH 的 web_search / web_fetch） ----------
  await scenario('联网：问明天的天气', async (link, session) => {
    await session.say('明天北京天气怎么样？', false);
    await done(link, session);
    const t = externalEntry(session, 'web_search');
    const reply = String(link.last('caption')?.text ?? '');
    check(t?.status === 'done' && link.count('confirm') === 0, `用 web_search 查了，没有打扰用户确认：${t?.status} ${t?.args?.replace(/\s+/g, ' ') ?? ''}`);
    check(/度|℃|晴|阴|雨|雪|云/.test(reply), `口头说了天气：${reply}`);
    check(!/https?:|www\.|\]\(/.test(reply), '没有念网址或写链接');
  });

  await scenario('联网：关掉联网后不再搜索', async (link, session) => {
    await session.say('明天北京天气怎么样？', false);
    await done(link, session);
    check(!externalEntry(session, 'web_search'), '没有调用 web_search');
    console.log(`  回复：${String(link.last('caption')?.text ?? '')}`);
  }, { tools: { web: false } });

  // ---------- 表情：回复开头带〔表情〕标签，摘掉后交给形象 ----------
  const exprEvents = (link: FakeLink) => link.events.filter((e) => e.ch === 'expression' && !e.data.baseline).map((e) => String(e.data.id));
  await scenario('表情：开心的事，带着表情回答', async (link, session) => {
    await session.say('告诉你个好消息，我今天升职了！', false);
    await done(link, session);
    const ids = exprEvents(link), reply = String(link.last('caption')?.text ?? '');
    check(ids.length > 0 && ids.every(isExpression), `形象收到了表情：${ids.join('、')}`);
    check(['开心', '大笑', '心动', '惊讶', '调皮'].includes(ids[0]), `表情和情绪对得上（开心的事）：${ids[0]}`);
    check(!/[〔〕]/.test(reply) && session.entries.every((e) => !/[〔〕]/.test(e.text ?? '')), `字幕和记录里没有标签：${reply}`);
  });

  await scenario('表情：让她做个鬼脸', async (link, session) => {
    await session.say('做个鬼脸给我看看', false);
    await done(link, session);
    const ids = exprEvents(link);
    check(ids.includes('调皮'), `做了鬼脸（调皮）：${ids.join('、')}`);
    console.log(`  回复：${String(link.last('caption')?.text ?? '')}`);
  });

  const LOUD = ['大笑', '调皮', '心动', '害羞'];
  await scenario('表情：澈的表情收着点', async (link, session) => {
    for (const q of ['今天天气不错', '我刚吃完饭', '你在干嘛呢', '周末有什么打算']) { await session.say(q, false); await done(link, session); }
    const ids = exprEvents(link), loud = ids.filter((id) => LOUD.includes(id));
    check(ids.length >= 4, `每句都有表情：${ids.join('、')}`);
    check(loud.length <= 1, `日常聊天里夸张的表情不超过 1 次：${loud.join('、') || '没有'}`);
  }, undefined, false, { character: CHARACTERS.che });

  await scenario('表情：关掉表情后不带表情', async (link, session) => {
    await session.say('告诉你个好消息，我今天升职了！', false);
    await done(link, session);
    const reply = String(link.last('caption')?.text ?? '');
    check(exprEvents(link).length === 0, `没有一句话的表情：${exprEvents(link).join('、') || '无'}`);
    check(reply.length > 0 && !/[〔〕]/.test(reply), `照常回答，没有标签：${reply}`);
  }, { avatar: { expressions: false } });

  // ---------- 语气：〔表情｜语气〕分段，每段一个带语音指令的 TTS 会话，段间垫静音 ----------
  /** 记下每个 TTS 会话的语气，统计段间静音 */
  const spyTone = (session: Session) => {
    const tts = (session as any).tts, orig = tts.newSession.bind(tts), tones: (string | undefined)[] = [];
    tts.newSession = (o: { instruction?: string } = {}) => { tones.push(o.instruction); return orig(o); };
    return tones;
  };
  const gaps = (link: FakeLink) => link.events.filter((e) => e.ch === 'tts-audio' && e.data.pcm.length > 0 && e.data.pcm.every((b: number) => b === 0)).map((e) => Math.round(e.data.pcm.length / 48));
  await scenario('语气：难过的事，用合适的语气分段说', async (link, session) => {
    const tones = spyTone(session);
    await session.say('我养了五年的猫今天走了，我现在脑子很乱', true);
    await done(link, session);
    const reply = String(link.last('caption')?.text ?? '');
    console.log(`  回复：${reply}\n  每段语气：${tones.map((t) => t ?? '（无）').join(' / ')}；段间停顿：${gaps(link).join('、') || '无'} ms`);
    console.log(`  表情：${exprEvents(link).join('、')}；分段：${link.events.filter((e) => e.ch === 'log' && String(e.data.text).startsWith('换一段')).map((e) => e.data.text).join(' | ') || '无'}`);
    check(tones.length >= 1 && tones.some((t) => !!t), `至少一段带了语气：${tones.length} 段`);
    check(!tones.some((t) => t && /开心|笑|轻快|调皮/.test(t)), '没有用开心、调皮的语气');
    check(!/[〔〕]/.test(reply), '字幕里没有标签');
    check(link.count('tts-audio') > 0 && session.state === 'listening', '说完回到聆听');
    check(link.count('metrics') === 1, `延迟指标：${link.last('metrics')}`);
  });

  await scenario('语气：关掉后用本来的语气一口气说', async (link, session) => {
    const tones = spyTone(session);
    await session.say('我养了五年的猫今天走了，我现在脑子很乱', true);
    await done(link, session);
    check(tones.length >= 1 && tones.every((t) => !t), `没有语音指令：${tones.length} 段`);
    check(gaps(link).length === 0, '没有段间停顿');
  }, { tts: { ...cfg.tts, tone: false } });

  await scenario('说话：列步骤、带情绪也不念符号和动作', async (link, session) => {
    const said: string[] = [];
    const sp = (session as any).speak.bind(session);
    (session as any).speak = (turn: number, text: string, m?: unknown) => { said.push(text); return sp(turn, text, m); };
    await session.say('我是个小白，想学人工智能，你分几步给我讲讲，讲完再撒个娇鼓励我一下', true);
    await done(link, session);
    const all = said.join('');
    const reply = String(link.last('caption')?.text ?? '');
    console.log(`  念的：${all.slice(0, 300)}`);
    check(all.length > 0 && !/[*#`]|\p{Extended_Pictographic}/u.test(all), '念的话里没有 Markdown 符号和 emoji');
    check(!/[*#`〔〕]/.test(reply), '字幕里没有星号、井号和〔〕');
  });

  // ---------- 能力开关：用语音开关并记住 ----------
  const swDir = mkdtempSync(path.join(tmpdir(), 'stardust-switches-'));
  await scenario('开关：用语音关掉主动搭话', async (link, session) => {
    await session.say('以后别主动找我聊天了', false);
    await done(link, session);
    check(session.switches.get('proactive') === false, `主动搭话关了：${session.switches.describe()}`);
    check(existsSync(path.join(swDir, 'switches.json')) && readFileSync(path.join(swDir, 'switches.json'), 'utf8').includes('"proactive":false'), '记住了（存进 switches.json）');
    console.log(`  回复：${String(link.last('caption')?.text ?? '')}`);
  }, undefined, false, { dataDir: swDir });

  await scenario('开关：别做表情了，之后的回答不带表情', async (link, session) => {
    check(session.switches.get('proactive') === false, '重启后还记得上一个场景关掉的主动搭话');
    await session.say('别做表情了', false);
    await done(link, session);
    check(session.switches.get('expressions') === false, `表情关了：${session.switches.describe()}`);
    await sleep(1500); // 这一轮说完后重启大脑
    const before = link.events.length;
    await session.say('告诉你个好消息，我今天升职了！', false);
    await done(link, session);
    const after = link.events.slice(before).filter((e) => e.ch === 'expression' && !e.data.baseline);
    check(after.length === 0, `之后的回答没有表情：${after.map((e) => e.data.id).join('、') || '无'}`);
    console.log(`  回复：${String(link.last('caption')?.text ?? '')}`);
  }, undefined, false, { dataDir: swDir });

  // ---------- 系统控制：读回真实状态（亮度会真的变，测完调回原值） ----------
  const sysCall = (session: Session) => session.entries.filter((e) => e.kind === 'tool' && e.tool?.name === 'system_control').map((e) => `${e.tool!.args?.replace(/\s+/g, ' ')} → ${e.tool!.result}`);
  await scenario('系统：查电量', async (link, session) => {
    await session.say('电脑还剩多少电？', false);
    await done(link, session);
    const calls = sysCall(session);
    check(calls.some((c) => c.includes('battery')), `查了电量：${calls.join('；')}`);
    console.log(`  回复：${String(link.last('caption')?.text ?? '')}`);
  });

  await scenario('系统：亮度调低一点再调回来', async (link, session) => {
    await session.say('屏幕亮度现在是多少？', false);
    await done(link, session);
    const before = Number(/亮度是 (\d+)%/.exec(sysCall(session).join(''))?.[1]);
    check(Number.isFinite(before), `读到了亮度：${before}%`);
    await session.say('亮度调低一点', false);
    await done(link, session);
    const changed = /从 (\d+)% 调到了 (\d+)%/.exec(sysCall(session).at(-1) ?? '');
    check(!!changed && Number(changed[2]) < Number(changed[1]), `调低了：${sysCall(session).at(-1)}`);
    await session.say(`亮度调回百分之${before}`, false);
    await done(link, session);
    check(new RegExp(`调到了 ${before}%`).test(sysCall(session).at(-1) ?? ''), `调回原值：${sysCall(session).at(-1)}`);
  });

  await scenario('系统：半小时别让电脑休眠，然后恢复', async (link, session) => {
    await session.say('我要看个视频，半小时内别让电脑休眠', false);
    await done(link, session);
    check(/30 分钟/.test(sysCall(session).join('')) && /保持唤醒/.test(session.selfStatus()), `保持唤醒 30 分钟：${sysCall(session).join('；')}`);
    await session.say('好了，可以正常休眠了', false);
    await done(link, session);
    check(/allow_sleep/.test(sysCall(session).at(-1) ?? '') && !/保持唤醒/.test(session.selfStatus()), `恢复正常休眠：${sysCall(session).at(-1)}`);
  });

  // 会改状态的操作，用户没提相关的事就拦下（模型手滑兜底）。直接走真实的工具执行路径；用“音量不变”的参数，守卫万一失效也不会动音量
  await scenario('工具：没被要求的操作被拦下（模型手滑的兜底）', async (link, session) => {
    const s = session as any;
    const call = (said: string) => { s.turnText = said; return s.execTool({ id: `c${Math.random()}`, type: 'function', function: { name: 'set_volume', arguments: '{"change":0}' } }, 99, new AbortController(), { turn: 99, t0: 0, llmFirst: 0, ttsFirst: 0 }) as Promise<string>;};
    const stray = await call('OK，这两个确实是有的。');
    check(/没有执行/.test(stray), `闲聊时调音量被拦：${stray.slice(0, 40)}`);
    check(session.entries.some((e) => e.kind === 'tool' && e.tool?.name === 'set_volume' && e.tool.status === 'denied'), '工具记录里是“已拒绝”');
    check(link.events.some((e) => e.ch === 'log' && e.data.level === 'warn' && /拦下了一次没被要求的操作/.test(e.data.text)), '日志页里有一条警告');
    const asked = await call('把音量调一下');
    check(!/没有执行/.test(asked) && /音量/.test(asked), `用户提到音量时放行：${asked.slice(0, 40)}`);
    s.turnText = '';
    const internal = await s.execTool({ id: 'c-int', type: 'function', function: { name: 'set_volume', arguments: '{"change":0}' } }, 100, new AbortController(), { turn: 100, t0: 0, llmFirst: 0, ttsFirst: 0 });
    check(!/没有执行/.test(internal), '内部触发的轮次（没有用户的话）不查');
  });

  // 两个“免打扰”别混：没说系统的“免打扰”只动她自己的，绝不碰电脑系统的勿扰（说了系统才动；e2e 不测，会真的开关用户的勿扰）
  const dndScenario = (title: string, extra: Partial<SessionOptions>) => scenario(title, async (link, session) => {
    for (const [say, expect] of [['开启免打扰', true], ['免打扰关掉吧', false]] as const) {
      await session.say(say, false);
      await done(link, session);
      const touched = session.entries.filter((e) => e.kind === 'tool' && e.tool?.name === 'system_control' && /focus_/.test(e.tool.args ?? '') && /已经(打开|关闭)系统的勿扰/.test(e.tool.result ?? ''));
      check(session.doNotDisturb === expect, `「${say}」→ 她自己的免打扰 ${expect ? '开' : '关'}：${session.doNotDisturb}`);
      check(touched.length === 0, `没有动电脑系统的勿扰${session.entries.some((e) => e.kind === 'tool' && /focus_/.test(e.tool?.args ?? '')) ? '（模型选过一次系统勿扰，被硬规则拦下了）' : ''}`);
    }
  }, undefined, false, extra);
  await dndScenario('系统：免打扰（没说系统）只动她自己的', {});
  if (cfg.llm?.apiKey) await dndScenario('系统：免打扰（没说系统）只动她自己的，豆包', { brain: `llm:${cfg.llm.model}` });

  // 豆包当大脑：历史里没带工具调用时，聊过几轮之后会“光说不做”（说调好了其实没调）。读系统的真实亮度核实
  if (cfg.llm?.apiKey) await scenario('系统：豆包连聊几轮之后亮度还是真的调了', async (link, session) => {
    const helper = path.join(process.cwd(), 'bin/ivy-system');
    const real = () => Math.round(JSON.parse(execFileSync(helper, ['brightness'], { encoding: 'utf8' })).level * 100);
    const original = real();
    try {
      const sys = () => session.entries.filter((e) => e.kind === 'tool' && e.tool?.name === 'system_control' && e.tool.status === 'done');
      for (const q of ['现在几点了？', '电脑还剩多少电？', '屏幕亮度现在是多少？']) { await session.say(q, false); await done(link, session); }
      const n0 = sys().length;
      check(n0 >= 2, `前几轮都用了工具（${n0} 次系统调用）`);
      const levels: number[] = [original];
      for (const q of ['亮度调低一点', '再调低一点']) {
        await session.say(q, false);
        await done(link, session);
        levels.push(real());
        console.log(`  「${q}」→ 系统真实亮度 ${levels.at(-2)}% → ${levels.at(-1)}%；回复：${String(link.last('caption')?.text ?? '').slice(0, 50)}`);
      }
      check(sys().length >= n0 + 2, `两次调亮度都真的调用了工具（共 ${sys().length - n0} 次）`);
      check(levels[1] < levels[0] && levels[2] < levels[1], `系统真实亮度一路变低：${levels.join('% → ')}%`);
    } finally {
      execFileSync(helper, ['brightness', String(original / 100)]);
    }
  }, undefined, false, { brain: `llm:${cfg.llm.model}` });

  // ---------- 陪伴层：记忆、情绪、主动开口（真实调用模型） ----------
  const dataDir = mkdtempSync(path.join(tmpdir(), 'stardust-companion-'));

  await scenario('陪伴：记住用户说的事（异步整理）', async (link, session) => {
    await session.say('我叫阿远，我下周三要去杭州出差，有点紧张。', false);
    await done(link, session);
    await session.companion.idle();
    const mem = session.companion.memory.active().map((m) => m.text);
    console.log(`  记下了：${mem.join(' / ')}`);
    check(mem.some((t) => t.includes('杭州')), '记下了去杭州出差');
    check(mem.some((t) => t.includes('阿远')), '记下了用户的称呼');
  }, undefined, false, { dataDir });

  await scenario('陪伴：重启后（新会话）仍然记得', async (link, session) => {
    await session.say('你还记得我下周要去哪儿吗？', false);
    await done(link, session);
    const reply = String(link.last('caption')?.text ?? '');
    console.log(`  回复：${reply}`);
    check(reply.includes('杭州'), '新会话里答出了杭州');
  }, undefined, false, { dataDir });

  {
    // 几天前聊过、但没记成记忆的事：她得自己去翻以前的聊天记录
    const recallDir = mkdtempSync(path.join(tmpdir(), 'stardust-recall-'));
    const db = openDb(characterDir(recallDir, 'ivy')!);
    const at = Date.now() - 4 * 86_400_000;
    const put = (dt: number, kind: string, text: string) => db.run('INSERT INTO entries (at, data) VALUES (?, ?)', at + dt, JSON.stringify({ id: `x${dt}`, kind, text, at: at + dt }));
    put(0, 'user', '我最近在看一部纪录片，叫《人生第一次》，讲普通人的各种第一次。');
    put(20_000, 'assistant', '听起来很温暖，你看到第几集了？');
    put(60_000, 'user', '第三集，讲的是第一次上学的小孩。');
    put(80_000, 'assistant', '小朋友第一天上学肯定很有意思。');
    await scenario('陪伴：问起以前聊过的事，会去翻聊天记录', async (link, session) => {
      await session.companion.idle();
      await session.say('我前几天跟你说过我在看一部纪录片，叫什么名字来着？', false);
      await done(link, session);
      const reply = String(link.last('caption')?.text ?? '');
      const used = session.entries.filter((e) => e.kind === 'tool' && e.tool?.name === 'recall_memory').map((e) => e.tool!.args);
      console.log(`  翻记忆：${used.join(' / ') || '没翻'}\n  回复：${reply}`);
      check(used.length > 0, '用了 recall_memory');
      check(reply.includes('人生第一次'), '答出了纪录片的名字');
    }, undefined, false, { dataDir: recallDir });

    const claimDir = mkdtempSync(path.join(tmpdir(), 'stardust-claim-'));
    new MemoryStore(openDb(characterDir(claimDir, 'ivy')!)).add({ text: '肥肥喜欢吃南瓜', kind: 'fact', key: '肥肥.口味', who: '肥肥', importance: 0.6 });
    await scenario('陪伴：声音没认出、自己说了是谁，之后的话都记在他名下', async (link, session) => {
      await session.companion.idle();
      await session.say('我是肥肥。', false);
      await done(link, session);
      await session.say('我在广州一家汽车零件厂上班。', false);
      await done(link, session);
      await session.companion.idle();
      const mem = session.companion.memory.active().map((m) => `${m.who ?? '-'}:${m.text}`);
      console.log(`  记下了：${mem.join(' / ')}`);
      check(session.companion.memory.active().some((m) => m.who === '肥肥' && /广州|零件/.test(m.text)), '第二句没再报名字，也记在肥肥名下');
      check(session.entries.some((e) => e.kind === 'user' && e.who === '肥肥' && e.text?.includes('广州')), '对话记录里这句标了是肥肥');
    }, undefined, false, { dataDir: claimDir });

    await scenario('陪伴：记忆记清是谁的事、不记琐事', async (_link, session) => {
      const c = session.companion;
      await c.afterTurn('（小梅说）我下个月要去成都读研究生了，有点舍不得这边的朋友。', '恭喜呀小梅！舍不得是正常的，到了成都也会认识新朋友的。');
      await c.afterTurn('（小梅说）我中午想吃泡面，家里还剩两包。', '泡面偶尔吃吃可以，加个蛋吧。');
      await c.idle();
      const mem = c.memory.active().map((m) => `${m.who ?? '-'}:${m.text}`);
      console.log(`  记下了：${mem.join(' / ')}`);
      check(c.memory.active().some((m) => m.who === '小梅' && m.text.includes('成都')), '读研的事记在小梅名下');
      check(!mem.some((m) => m.includes('泡面')), '想吃泡面这种琐事不记');
    }, undefined, false, { dataDir: mkdtempSync(path.join(tmpdir(), 'stardust-who-')) });
  }

  await scenario('陪伴：用户疲惫 → 心情变化', async (link, session) => {
    await session.say('我昨晚又熬夜加班到三点，现在头疼得厉害，也没吃早饭。', false);
    await done(link, session);
    console.log(`  回复：${link.last('caption')?.text}`);
    await session.companion.idle();
    const st = session.companion.emotion.state;
    console.log(`  心情：${st.mood} ${JSON.stringify(st.dims)} ${st.reason ?? ''}`);
    check(st.dims.心疼 >= 0.3 || st.dims.担心 >= 0.3, '她对用户的状态产生了心疼/担心');
  }, undefined, false, { dataDir });

  await scenario('陪伴：主动开口', async (link, session) => {
    await session.proactiveNow();
    await done(link, session);
    if (link.count('caption') > 0) await waitFor(() => link.count('tts-end') > 0, 30000, '主动开口的语音播完');
    const said = String(link.last('caption')?.text ?? '');
    const stats = session.companion.proactiveStats();
    if (said) {
      console.log(`  她主动说：${said}`);
      check(!said.includes('沉默') && link.count('tts-audio') > 0, '说出了一句话，并且有语音');
      check(stats.todayCount === 1, '记录了今天的主动次数');
      check(!session.entries.some((e) => e.kind === 'user' && e.text?.includes('内部触发')), '内部触发语不会出现在对话记录里');
    } else {
      check(link.count('tts-audio') === 0 && stats.todayCount === 0, '她选择了沉默：没有声音，也不计次数');
    }
  }, undefined, false, { dataDir });

  await scenario('陪伴：正在对话时不会主动开口', async (link, session) => {
    await session.start();
    await session.proactiveNow();
    check(link.count('caption') === 0 && link.count('tts-audio') === 0, '对话进行中没有被打扰');
  }, undefined, false, { dataDir });

  // ---------- 声纹：注册、认人（注册的是默认女声；guestTts 男声是没注册的人） ----------
  const spkDir = mkdtempSync(path.join(tmpdir(), 'stardust-speaker-'));
  const lastText = (link: FakeLink) => String(link.last('caption')?.text ?? '');
  const spkBox = mkdtempSync(path.join(tmpdir(), 'stardust-spk-box-'));
  const spoken = (link: FakeLink, n: number) => waitFor(() => link.count('tts-end') >= n, 60000, `她说完第 ${n} 段`);

  await scenario('声纹：语音注册流程', async (link, session) => {
    await feed(session, await speech('请帮我注册声纹。'), 1200);
    await waitFor(() => session.speakerStatus.enrolling, 20000, '进入注册');
    let n = 1;
    for (let i = 0; i < 14 && session.speakerStatus.enrolling; i++) {
      await spoken(link, n);
      await waitFor(() => session.state === 'listening', 10000, '她说完，回到聆听');
      const cap = lastText(link);
      const prompt = ENROLL_PROMPTS.find((p) => cap.includes(p));
      const line = prompt ?? (cap.includes('随便说') ? '今天过得还不错，就是有点忙。' : undefined);
      if (!line) break;
      console.log(`  她：${cap.slice(0, 40).replace(/\n/g, ' ')}…`);
      await feed(session, await speech(line), 1200);
      if (!cap.includes('随便说')) n++; else { n++; break; }
      await sleep(300);
    }
    await waitFor(() => !session.speakerStatus.enrolling, 30000, '注册流程结束');
    console.log(`  结尾：${lastText(link)}`);
    check(session.speakerStatus.enrolled, '声纹已注册');
    check(lastText(link).includes('认出你'), '最后一句验证：她认出了刚注册的人');
  }, undefined, false, { dataDir: spkDir });

  await scenario('声纹：没认出的声音也照常聊、照常帮忙', async (link, session) => {
    check(session.speakerStatus.enrolled, '重启后声纹还在');
    session.companion.memory.add({ text: '用户下周三要去杭州出差', kind: 'event', importance: 0.8, tags: ['杭州', '出差'] });
    await feed(session, await speech('你好呀，请告诉我现在几点了。'), 1200);
    await waitFor(() => session.entries.some((e) => e.kind === 'assistant' && !e.partial), 30000, '回答');
    await done(link, session);
    console.log(`  注册过的人：${lastText(link)}`);
    check(/\d|点|分/.test(lastText(link)), '注册过的人正常得到回答'); // 背景里已经有时间，模型不一定调 get_datetime；能不能用工具由下面没认出的声音那句来验

    const before = session.entries.length;
    await feed(session, await speech('你好，请帮我看看桌面上有什么文件。', guestTts), 1200);
    await waitFor(() => session.entries.slice(before).some((e) => e.kind === 'assistant' && !e.partial), 60000, '回答');
    await done(link, session);
    console.log(`  没认出的声音（要文件）：${lastText(link)}`);
    const tools = session.entries.slice(before).filter((e) => e.kind === 'tool');
    check(tools.some((e) => e.tool?.status === 'done'), `没认出的声音也能用工具（工具记录：${tools.map((e) => `${e.tool?.name}:${e.tool?.status}`).join(',') || '无'}）`);
    check(!/访客|陌生人|你是谁/.test(lastText(link)), '没有把对方当访客或陌生人');

    await feed(session, await speech('下周三我要去哪里出差来着？', guestTts), 1200);
    await done(link, session);
    console.log(`  没认出的声音（问记得的事）：${lastText(link)}`);
    check(lastText(link).includes('杭州'), '没认出的声音也能用上记得的事（说出了“杭州”）');
  }, undefined, false, { dataDir: spkDir });

  await scenario('声纹：移到废纸篓口头同意就行', async (link, session) => {
    const box = spkBox;
    writeFileSync(path.join(box, 'a.txt'), 'x');
    void session.say(`把 ${path.join(box, 'a.txt')} 移到废纸篓。`);
    await waitFor(() => link.count('confirm') > 0, 60000, '发起确认');
    await spoken(link, 1);
    await waitFor(() => session.state === 'listening', 15000, '问完，回到聆听');
    await feed(session, await speech('好的，可以，删吧。', guestTts), 1200);
    await done(link, session);
    check(!existsSync(path.join(box, 'a.txt')), '没认出的声音口头说“可以”，文件就移到了废纸篓');
  }, { tools: { readRoots: [spkBox], writeRoots: [spkBox] } }, false, { dataDir: spkDir });

  await scenario('声纹：执行命令只认按钮，口头“可以”不算', async (link, session) => {
    const target = path.join(spkBox, 'b.txt');
    void session.say(`用终端命令 touch ${target} 新建一个文件。`);
    await waitFor(() => link.count('confirm') > 0, 60000, '发起确认');
    await spoken(link, 1);
    await waitFor(() => session.state === 'listening', 15000, '问完，回到聆听');
    await feed(session, await speech('好的，可以，执行吧。'), 1200);
    await sleep(1500);
    check(session.busy && !existsSync(target), '注册过的人口头说“可以”也不执行命令，确认仍在等待');
    const id = String(link.last('confirm')?.id);
    session.confirmReply(id, false);
    await done(link, session);
    check(!existsSync(target), '用按钮拒绝后，命令没有执行');
  }, { tools: { readRoots: [spkBox], writeRoots: [spkBox], allowShell: true } }, false, { dataDir: spkDir });

  await scenario('声纹：没认出的声音也能唤醒', async (link, session) => {
    for (let k = 0; k < 2 && !session.isActive; k++) { await feed(session, await speech('你好艾薇', guestTts), 1500); await sleep(600); } // 唤醒词检测偶有漏检，最多说两次
    await waitFor(() => session.isActive, 5000, '没认出的声音唤醒');
    check(true, '没注册的声音说唤醒词：唤醒了');
  }, undefined, true, { dataDir: spkDir });

  const wakeCfg = { wake: { followupMs: 3000 } };
  await scenario('唤醒：待命时普通说话不搭理', async (link, session) => {
    check(!!session.mic().wakeWord, `唤醒词可用：${session.mic().wakeWord ?? session.mic().wakeError}`);
    await feed(session, await speech('你好，今天天气怎么样？'), 1500);
    await sleep(1500);
    check(!session.isActive && link.count('wake') === 0, '没有被唤醒');
    check(!link.events.some((e) => e.ch === 'caption'), '没有任何声音被送去云端识别');
  }, wakeCfg, true);

  await scenario('唤醒：说“你好艾薇”后对话，安静一会儿自动回到待命', async (link, session) => {
    await feed(session, await speech('你好艾薇'), 1600);
    await waitFor(() => link.count('wake') > 0 && session.isActive, 5000, '被唤醒');
    check(true, '说“你好艾薇”后被唤醒');
    check(link.count('tts-audio') > 0, `唤醒后先应了一声：${link.events.find((e) => e.ch === 'caption' && e.data.role === 'assistant')?.data.text}`);
    await feed(session, await speech('现在几点了？'), 1200);
    await waitFor(() => session.entries.some((e) => e.kind === 'assistant' && !e.partial), 30000, '回答问题');
    check(true, `回答：${String(session.entries.find((e) => e.kind === 'assistant')?.text ?? '').slice(0, 40)}`);
    await waitFor(() => link.count('sleep') > 0, 12000, '自动回到待命');
    check(!session.isActive && session.mic().mode === 'standby', '安静 3 秒后自动回到待命（测试里把等待时间设成 3 秒）');
  }, wakeCfg, true);

  await scenario('唤醒：唤醒后只听到“你好，艾薇”不会抢话或自我介绍', async (link, session) => {
    await feed(session, await speech('你好艾薇'), 600);
    await waitFor(() => session.isActive, 5000, '被唤醒');
    await sleep(1500); // 让“我在”应答过去
    const before = link.count('metrics');
    await feed(session, await speech('你好，艾薇。'), 1000);
    await sleep(3000);
    check(link.count('metrics') === before && !session.entries.some((e) => e.kind === 'assistant'), '没有把招呼当成一句话去回答');
    check(session.isActive, '仍在对话窗口里等用户继续说');
  }, { wake: { followupMs: 15000 } }, true);

  await scenario('唤醒：说“没事了”立即回到待命', async (link, session) => {
    await feed(session, await speech('你好艾薇'), 600);
    await waitFor(() => session.isActive, 5000, '被唤醒');
    await feed(session, await speech('没事了。'), 1000);
    await waitFor(() => link.count('sleep') > 0, 6000, '回到待命');
    check(!session.isActive && !session.entries.some((e) => e.kind === 'assistant'), '回到待命，而且没有发起一轮回答');
  }, { wake: { followupMs: 30000 } }, true);

  await scenario('麦克风关闭时完全不响应', async (link, session) => {
    session.setMicMode('off');
    await feed(session, await speech('你好艾薇'), 800);
    await sleep(800);
    check(!session.isActive && link.count('wake') === 0, '关闭时说唤醒词也不会唤醒');
  }, wakeCfg, true);

  await scenario('打断', async (link, session) => {
    const ask = await speech('给我讲一个六十字左右的小故事。');
    const stop = await speech('等一下，先停一停。');
    const feeding = feed(session, ask, 800);
    await waitFor(() => link.count('tts-audio') > 0, 20000, '开始播报');
    await waitFor(() => session.state === 'speaking', 5000, '进入说话状态');
    await feeding;
    check(session.state === 'speaking' || link.count('tts-end') === 0, '故事还在播报中');
    const t0 = performance.now();
    session.onVad(); // 渲染进程检测到能量
    const clearsBefore = link.count('clear');
    await feed(session, stop, 800);
    const interrupted = link.count('clear') > clearsBefore;
    check(interrupted, `用户开口后触发打断（clear 事件 +${link.count('clear') - clearsBefore}），用时 ${Math.round(performance.now() - t0)}ms 含整句送音频时间`);
    const idx = link.events.findIndex((e) => e.ch === 'clear' && e.at > t0);
    const stateAfter = link.events.slice(idx).find((e) => e.ch === 'state');
    check(stateAfter?.data === 'listening' || stateAfter?.data === 'thinking', `打断后状态：${stateAfter?.data}`);
  });

  await scenario('换声音讲故事（Breeze 配了 voices 才跑）', async (link, session) => {
    const names = Object.keys(cfg.tts.breeze?.voices ?? {});
    if (!names.length) { console.log('  （没配 tts.breeze.voices，跳过）'); return; }
    const used: (string | undefined)[] = [];
    const proto = BreezeTtsClient.prototype as any;
    const orig = proto.newSession;
    proto.newSession = function (this: BreezeTtsClient, opts: { voice?: string } = {}) { used.push(opts.voice); return orig.call(this, opts); };
    try {
      await feed(session, await speech(process.env.STORY_ASK ?? '你能用多角色吗？讲一个短一点的故事，用不同角色的声音演绎出来。'), 1500);
      await waitFor(() => link.count('tts-audio') > 0, 30000, '开始讲故事');
      await waitFor(() => link.count('tts-end') > 0 && session.state !== 'speaking' && session.state !== 'thinking', 120000, '讲完');
      const reply = session.entries.filter((e) => e.kind === 'assistant').map((e) => e.text).join(' ');
      console.log(`  回复：${reply}`);
      console.log(`  每段的声音：${used.map((v) => v ?? '本来的').join(' → ')}`);
      const other = used.filter((v) => v && names.some((n) => v.includes(n) || n.includes(v)));
      check(new Set(other).size >= 2, `讲故事时用了至少两种别的声音（${[...new Set(other)].join('、')}）`);
      check(used.some((v, i) => i > 1 && used[i - 1] !== v && used.slice(0, i - 1).includes(v)), '角色说完换回了旁白的声音');
      if (process.env.STORY_NARRATOR) check(used.includes(process.env.STORY_NARRATOR) && used.filter((v) => v === process.env.STORY_NARRATOR).length >= 2, `旁白用了${process.env.STORY_NARRATOR}`);
      console.log(`  结尾${used.at(-1) === undefined ? '换回了自己的声音' : `停在「${used.at(-1)}」（故事以台词结尾，下一轮会自动回到本音）`}`);
      check(!/〔/.test(reply), '字幕里没有声音标签');
      const pcm = Buffer.concat(link.events.filter((e) => e.ch === 'tts-audio').map((e) => Buffer.from(e.data.pcm)));
      const hdr = Buffer.alloc(44);
      hdr.write('RIFF', 0); hdr.writeUInt32LE(36 + pcm.length, 4); hdr.write('WAVEfmt ', 8); hdr.writeUInt32LE(16, 16); hdr.writeUInt16LE(1, 20); hdr.writeUInt16LE(1, 22);
      hdr.writeUInt32LE(24000, 24); hdr.writeUInt32LE(48000, 28); hdr.writeUInt16LE(2, 32); hdr.writeUInt16LE(16, 34); hdr.write('data', 36); hdr.writeUInt32LE(pcm.length, 40);
      mkdirSync('.cache', { recursive: true });
      writeFileSync('.cache/voice-story.wav', Buffer.concat([hdr, pcm]));
      console.log('  音频：.cache/voice-story.wav');
    } finally { proto.newSession = orig; }
  });

  await scenario('换声音讲故事时能打断（Breeze 配了 voices 才跑）', async (link, session) => {
    if (!Object.keys(cfg.tts.breeze?.voices ?? {}).length) { console.log('  （没配 tts.breeze.voices，跳过）'); return; }
    const ask = await speech('用不同角色的声音给我讲一个长一点的故事，里面有老爷爷、小男孩和大灰狼。');
    const stop = await speech('等一下，先停一停。');
    await feed(session, ask, 1500);
    await waitFor(() => (session as any).ttsLive.size >= 3, 40000, '排上了好几段不同声音的会话');
    await sleep(1500);
    check(session.state === 'speaking', `正在讲（排着 ${(session as any).ttsLive.size} 段）`);
    const storyTurn = (session as any).turn as number;
    const clearsBefore = link.count('clear');
    session.onVad();
    await feed(session, stop, 800);
    check(link.count('clear') > clearsBefore, '用户开口后触发打断');
    const t = [...link.events].reverse().find((e) => e.ch === 'clear')!.at;
    await sleep(4000);
    const late = link.events.filter((e) => e.ch === 'tts-audio' && e.data.turn === storyTurn && e.at > t + 300);
    check(late.length === 0, `打断后故事不再出声（打断 0.3 秒后还收到 ${late.length} 块这一轮的语音）`);
    check((session as any).ttsLive.size === 0 || (session as any).turn !== storyTurn, '排着的会话都取消了');
  });

  await scenario('识别：她说完换了带新上下文的识别会话，马上接着说也不丢字', async (link, session) => {
    await feed(session, await speech('我刚看完兰小欢写的那本书。'), 1500);
    await waitFor(() => link.count('tts-end') > 0, 30000, '第一句的回答');
    const before = (session as any).asr;
    await waitFor(() => session.state === 'listening', 20000, '说完回到聆听');
    check((session as any).asr !== before, '说完以后换了一个识别会话');
    const ctx = (session as any).asrContext();
    check(ctx.hotwords.includes('澈') && ctx.dialog[0]?.startsWith(`${(session as any).name}：`) && ctx.dialog.some((d: string) => d.startsWith('用户：')), `新会话带着热词和刚才的对话：${ctx.dialog.slice(0, 2).join(' / ').slice(0, 80)}`);
    const n = session.entries.filter((e) => e.kind === 'user' && !e.partial).length;
    await feed(session, await speech('今天晚上北京冷不冷？'), 1500); // 换会话的同时就开口
    await waitFor(() => session.entries.filter((e) => e.kind === 'user' && !e.partial).length > n, 20000, '第二句识别出来');
    const second = session.entries.filter((e) => e.kind === 'user' && !e.partial).at(-1)?.text ?? '';
    check(/今天/.test(second) && /北京/.test(second) && /冷/.test(second), `第二句完整：${second}`);
    await done(link, session);
  });

  await scenario('回声不应误触发打断（没有 onVad 时播放期间的识别结果被忽略）', async (link, session) => {
    const ask = await speech('讲个很短的笑话。');
    const echo = await speech('从前有一只小猫在窗台上晒太阳。');
    await feed(session, ask, 1500); // 静音要比判停窗口（audio.endWindowMs，默认 700ms）长，这句才会确定下来
    await waitFor(() => session.state === 'speaking', 20000, '进入说话状态');
    link.hold = true; // 播放一直在进行，此时识别到的内容是回声
    const turnsBefore = link.count('clear');
    await feed(session, echo, 1200); // 没有 VAD，视为回声
    check(link.count('clear') === turnsBefore, '没有 VAD 事件时不会被回声打断');
  });

  await scenario('工具：按中文名打开已在运行的应用、查看运行中的应用', async (link, session) => {
    await session.say('打开访达', false);
    await done(link, session);
    const open = session.entries.find((e) => e.kind === 'tool' && e.tool?.name === 'open_target');
    check(open?.tool?.status === 'done' && /本来就开着|已打开/.test(open.tool.result ?? ''), `“访达”（Finder.app）能打开：${open?.tool?.result}`);
    await session.say('我现在开着哪些软件？', false);
    await done(link, session);
    check(session.entries.some((e) => e.kind === 'tool' && e.tool?.name === 'list_running_apps' && e.tool.status === 'done'), '用 list_running_apps 查看');
    console.log(`  回复：${link.last('caption')?.text}`);
  });

  await scenario('工具：问现在放的是什么歌', async (link, session) => {
    await session.say('现在在放什么歌？', false);
    await done(link, session);
    const t = session.entries.find((e) => e.kind === 'tool' && e.tool?.name === 'media_control');
    check(t?.tool?.status === 'done', `用 media_control 查看：${t?.tool?.result}`);
    console.log(`  回复：${link.last('caption')?.text}`);
  });

  // 会真的在网易云里开始放歌，默认不跑：E2E_MEDIA=1 npm run e2e
  const KIDS = /儿童|幼儿|宝宝|儿歌|童谣|早教|启蒙/;
  /** 放歌：一步放起来；记录从说完到确认在播的时间；工具确认之前说的话不能说“已经放了” */
  const musicTurn = async (link: FakeLink, session: Session, ask: string) => {
    const t0 = Date.now();
    await session.say(ask);
    await done(link, session);
    const tools = session.entries.filter((e) => e.kind === 'tool').map((e) => e.tool!);
    const play = tools.find((t) => t.name === 'play_music');
    const doneAt = link.events.findIndex((e) => e.ch === 'entry' && e.data.tool?.name === 'play_music' && e.data.tool.status === 'done');
    const early = [...link.events.slice(0, Math.max(0, doneAt))].reverse().find((e) => e.ch === 'caption' && e.data.role === 'assistant')?.data.text ?? '';
    const np = await platform().media?.nowPlaying();
    console.log(`  工具：${tools.map((t) => `${t.name}(${t.ms}ms)`).join(' → ')}｜整轮 ${((Date.now() - t0) / 1000).toFixed(1)} 秒｜放之前说：${early || '（没说）'}｜回复：${link.last('caption')?.text}`);
    return { tools, play, early, np };
  };
  const EARLY_DONE = /好啦|已经|放上了|放好了|在放了/;

  if (process.env.E2E_MEDIA) await scenario('工具：放儿歌（要儿歌就挑儿歌）', async (link, session) => {
    const r = await musicTurn(link, session, '给小朋友放点儿歌吧');
    check(r.play?.status === 'done' && !!r.np?.playing && KIDS.test(r.play.result ?? ''), `放了儿歌：${r.play?.result?.slice(0, 60)}`);
    check(!EARLY_DONE.test(r.early), '确认放起来之前没说“已经放了”');
  });

  if (process.env.E2E_MEDIA) await scenario('工具：放点动感的音乐（网易云）', async (link, session) => {
    const r = await musicTurn(link, session, '放点动感的音乐');
    check(r.play?.status === 'done' && !/没放起来/.test(r.play.result ?? '') && !!r.np?.playing && !!r.np.title && !KIDS.test(r.play.result ?? ''), `放起来了，不是儿歌：${r.play?.result?.slice(0, 60)}`);
    check(!r.tools.some((t) => t.name === 'search_music'), '一步放起来（没有多走“先搜候选”）');
    check(!EARLY_DONE.test(r.early), '确认放起来之前没说“已经放了”');
  });

  if (process.env.E2E_MEDIA) await scenario('工具：放歌还在加载时问“在放了吗”', async (link, session) => {
    void session.say('放点舒缓的轻音乐');
    await waitFor(() => session.entries.some((e) => e.kind === 'tool' && e.tool?.name === 'play_music' && e.tool.status === 'running'), 20000, '开始放歌');
    const from = link.events.length;
    await session.say('在放了吗？', false);
    await done(link, session);
    const reply = String([...link.events.slice(from)].reverse().find((e) => e.ch === 'caption' && e.data.role === 'assistant')?.data.text ?? '（没回答）');
    // 被打断的放歌还在继续（第一个放不了会换第二个），等它真的做完再看
    await waitFor(() => session.entries.some((e) => e.kind === 'tool' && e.tool?.name === 'play_music' && e.tool.status === 'done'), 20000, '放歌做完');
    await sleep(1500);
    const np = await platform().media?.nowPlaying();
    const result = session.entries.find((e) => e.kind === 'tool' && e.tool?.name === 'play_music' && e.tool.status === 'done')?.tool?.result ?? '';
    console.log(`  放歌结果：${result.slice(0, 80)}`);
    check(!!np?.playing && !/取消|你暂停|没打开|打不开|失败/.test(reply), `插话后没把还在做的事说成失败 / 取消：${reply}（现在：${np?.title ?? '没在放'}）`);
  });

  if (process.env.E2E_MEDIA) await scenario('工具：放点舒缓的音乐（网易云）', async (link, session) => {
    await session.say('放点适合专注工作的音乐', false);
    await done(link, session);
    const t = session.entries.find((e) => e.kind === 'tool' && e.tool?.name === 'play_music');
    check(t?.tool?.status === 'done' && (t.tool.result ?? '').includes('正在播放'), `play_music 核实在播：${t?.tool?.result}`);
    console.log(`  回复：${link.last('caption')?.text}`);
  });

  // 读写系统「提醒事项」「日历」（需要 npm run setup:native 并授权），测试条目都带“小蓝莓”，结束后删除
  const cal = platform().calendar;
  if (cal?.available && (await cal.status().catch(() => ({ reminders: '' }))).reminders === 'full') {
    const created: { kind: 'reminder' | 'event'; id: string }[] = [];
    const cleanup = async () => {
      for (const r of await cal.call<Reminder[]>('search-reminders', { query: '小蓝莓' }).catch(() => [])) created.push({ kind: 'reminder', id: r.id });
      for (const c of created.splice(0)) await cal.call(c.kind === 'reminder' ? 'delete-reminder' : 'delete-event', { id: c.id }).catch(() => {});
    };
    const calOpts = { calendar: cal, agendaTickMs: 0, dataDir: mkdtempSync(path.join(tmpdir(), 'stardust-agenda-')) };
    const tomorrow = new Date(); tomorrow.setDate(tomorrow.getDate() + 1);
    const day = fmtMinute(tomorrow).slice(0, 10);
    const used = (session: Session, name: string) => session.entries.some((e) => e.kind === 'tool' && e.tool?.name === name && e.tool.status === 'done');

    await scenario('日程：语音记待办 → 查安排 → 推迟 → 完成', async (link, session) => {
      try {
        await session.say('提醒我明天下午三点给测试员小蓝莓发周报', false);
        await done(link, session);
        let found = await cal.call<Reminder[]>('search-reminders', { query: '小蓝莓' });
        found.forEach((r) => created.push({ kind: 'reminder', id: r.id }));
        check(found.length === 1 && found[0].due === `${day} 15:00`, `建好了提醒：${found.map((r) => `${r.title} @ ${r.due}`).join('；')}`);
        console.log(`  回复：${link.last('caption')?.text}`);
        await session.say('明天我有什么安排？', false);
        await done(link, session);
        check(used(session, 'agenda') && /小蓝莓|周报/.test(String(link.last('caption')?.text)), `查安排提到了它：${link.last('caption')?.text}`);
        await session.say('小蓝莓那个改到明天下午四点', false);
        await done(link, session);
        found = await cal.call<Reminder[]>('search-reminders', { query: '小蓝莓' });
        check(found[0]?.due === `${day} 16:00`, `改到四点：${found[0]?.due}`);
        await session.say('小蓝莓那个周报我已经发了', false);
        await done(link, session);
        found = await cal.call<Reminder[]>('search-reminders', { query: '小蓝莓' });
        check(found.length === 0, '标记完成后不在未完成列表里');
        console.log(`  回复：${link.last('caption')?.text}`);
      } finally { await cleanup(); }
    }, undefined, false, calOpts);

    await scenario('日程：语音加日程', async (link, session) => {
      try {
        await session.say('后天上午十点帮我在日历上加个日程，和测试员小蓝莓开会，一个半小时', false);
        await done(link, session);
        const after = new Date(); after.setDate(after.getDate() + 2);
        const from = new Date(after.getFullYear(), after.getMonth(), after.getDate());
        const evs = (await cal.agenda(from, new Date(from.getTime() + 86_400_000), { reminders: false })).events ?? [];
        const ev = evs.find((e) => e.title.includes('小蓝莓'));
        if (ev) created.push({ kind: 'event', id: ev.id });
        check(!!ev && ev.start.endsWith('10:00') && ev.end.endsWith('11:30'), `日历里有了：${ev ? `${ev.title} ${ev.start}–${ev.end.slice(11)}（${ev.calendar}）` : '没有'}`);
        console.log(`  回复：${link.last('caption')?.text}`);
      } finally { await cleanup(); }
    }, undefined, false, calOpts);

    await scenario('日程：到点出声提醒 → 推迟十分钟', async (link, session) => {
      try {
        const r = await cal.call<Reminder>('add-reminder', { title: '给测试员小蓝莓回电话', due: fmtMinute(new Date(Date.now() - 60_000)) });
        created.push({ kind: 'reminder', id: r.id });
        await (session as any).agendaTick();
        const said = link.events.find((e) => e.ch === 'caption' && e.data.role === 'assistant' && String(e.data.text).includes('小蓝莓'))?.data.text;
        check(!!said, `到点说了：${said}`);
        await (session as any).agendaTick();
        check(link.events.filter((e) => e.ch === 'caption' && String(e.data.text).includes('提醒你一下')).length === 1, '同一条不会重复提醒');
        await waitFor(() => session.state === 'listening' || session.state === 'idle', 15000, '提醒说完');
        await session.say('推迟十分钟', false);
        await done(link, session);
        const now = await cal.call<Reminder[]>('search-reminders', { query: '小蓝莓' });
        const due = parseLocal(now[0]?.due)?.getTime() ?? 0;
        check(used(session, 'update_reminder') && Math.abs(due - (Date.now() + 10 * 60_000)) < 2.5 * 60_000, `推迟到了 ${now[0]?.due}`);
        console.log(`  回复：${link.last('caption')?.text}`);
      } finally { await cleanup(); }
    }, undefined, false, calOpts);

    await scenario('日程：今日简报', async (link, session) => {
      try {
        // 今天还剩的时间里放一条（太晚了就放到 23:59）
        const later = new Date(Math.min(Date.now() + 2 * 3_600_000, new Date(new Date().setHours(23, 59, 0, 0)).getTime()));
        const r = await cal.call<Reminder>('add-reminder', { title: '和测试员小蓝莓对账', due: fmtMinute(later) });
        created.push({ kind: 'reminder', id: r.id });
        session.stop();
        await session.briefingNow();
        await done(link, session);
        const said = String(link.last('caption')?.text ?? '');
        check(said.includes('小蓝莓') && !/我是艾薇|多多关照|自我介绍/.test(said), `简报说到了今天的待办：${said}`);
        check(session.isActive, '简报后打开对话，可以直接接话');
      } finally { await cleanup(); }
    }, undefined, false, calOpts);
  } else console.log('\n（跳过日程场景：日程助手未安装或未授权）');

  // 读书：测试文档放在临时目录（加进可读目录）
  const docDir = mkdtempSync(path.join(tmpdir(), 'stardust-docs-'));
  writeFileSync(path.join(docDir, '小蓝莓.txt'), '第一章 出发\n小蓝莓一早就出门了。她要去城东的书店买一本《活着》。路上下起了小雨，她在报刊亭下躲了一会儿。\n');
  const story = Array.from({ length: 3 }, (_, i) => `第${i + 1}节\n${`这是第${i + 1}节的内容，小蓝莓走在路上，看见了第${i + 1}棵树。`.repeat(12)}`).join('\n');
  writeFileSync(path.join(docDir, '散步.txt'), story);
  const docCfg = { tools: { readRoots: [docDir] } };

  await scenario('读书：读文件内容来讲解', async (link, session) => {
    await session.say(`读一下 ${path.join(docDir, '小蓝莓.txt')}，告诉我讲了什么`, false);
    await done(link, session);
    const reply = String(link.last('caption')?.text ?? '');
    check(session.entries.some((e) => e.kind === 'tool' && /^read_(document|text_file)$/.test(e.tool?.name ?? '') && e.tool!.status === 'done') && /小蓝莓|书店|活着/.test(reply), `读了文件并讲出内容：${reply}`);
  }, docCfg);

  await scenario('读书：读给我听 → 插话停下 → 继续读', async (link, session) => {
    const readings = () => session.entries.filter((e) => e.id.startsWith('r') && e.kind === 'assistant').map((e) => e.text);
    await session.say(`把 ${path.join(docDir, '散步.txt')} 读给我听`);
    await done(link, session);
    await waitFor(() => readings().length >= 2, 120000, '读到第 2 页');
    check(!!readings()[0]?.includes('第 1 段') && !!readings()[1]?.includes('第 2 段'), `一页页往下读：${readings().join(' | ')}`);
    const spoke = link.events.filter((e) => e.ch === 'caption' && e.data.role === 'assistant').map((e) => String(e.data.text));
    check(spoke.some((t) => t.includes('第1节的内容')), '读出了正文');
    await session.say('停一下', false);
    await done(link, session);
    const toolsBefore = session.entries.filter((e) => e.kind === 'tool').length;
    await session.say('刚才读的这一段讲了什么？', false);
    await done(link, session);
    const answer = String(link.last('caption')?.text ?? '');
    const looked = session.entries.filter((e) => e.kind === 'tool').slice(toolsBefore).map((e) => e.tool?.name);
    check(/树/.test(answer) && !looked.some((n) => /read_document|read_text_file|browser_read/.test(n ?? '')), `打断后知道刚才读了什么（没再去读文件）：${answer}`);
    const paused = readings().length;
    await sleep(3000);
    check(readings().length === paused && /停下|一半/.test(session.selfStatus()), `插话后停下，等着继续：${session.selfStatus().split('；').find((s) => s.includes('散步'))}`);
    void session.say('好，继续读吧'); // 读起来会一直在说话，不等“这一轮结束”
    await waitFor(() => readings().length > paused, 90000, '接着读');
    check(true, `接着读：${readings().slice(paused).join(' | ')}`);
    await session.say('不读了', false);
    await done(link, session);
    const stopped = readings().length;
    await sleep(3000);
    check(readings().length === stopped && /停下/.test(session.selfStatus()), '说“不读了”就停，位置还记着');
  }, docCfg);

  // 会真实改动系统音量，结束后恢复
  const osa = (script: string) => execFileSync('osascript', ['-e', script]).toString().trim();
  const volume = () => Number(osa('output volume of (get volume settings)'));
  await scenario('工具：调音量（按百分比、相对、静音）', async (link, session) => {
    const before = volume(), mutedBefore = osa('output muted of (get volume settings)') === 'true';
    try {
      await session.say('把音量调到百分之三十', false);
      await done(link, session);
      check(volume() === 30, `“调到百分之三十”后系统音量是 ${volume()}`);
      await session.say('大声点', false);
      await done(link, session);
      check(volume() > 30 && volume() <= 50, `“大声点”后音量 ${volume()}（30 往上一档）`);
      await session.say('静音', false);
      await done(link, session);
      check(osa('output muted of (get volume settings)') === 'true', '“静音”后系统静音');
      const calls = session.entries.filter((e) => e.kind === 'tool' && e.tool?.name === 'set_volume' && e.tool.status === 'done');
      check(calls.length >= 3, `调用了 ${calls.length} 次 set_volume`);
      console.log(`  回复：${link.last('caption')?.text}`);
    } finally {
      osa(`set volume output volume ${before}`);
      osa(`set volume output muted ${mutedBefore}`);
    }
  });

  await scenario('陪伴：见面——打招呼、不下线、道别、关窗回到助手', async (link, session) => {
    check(session.characterId === 'ivy' && !session.switchCharacter('wen'), '助手模式里换不到小雯');
    session.enterCompanion();
    check(session.characterId === 'wen' && session.isActive && session.meetingInfo().on, '进陪伴模式：换成小雯，开始见面，在听');
    session.avatarReady();
    await waitFor(() => link.events.some((e) => e.ch === 'caption' && e.data.role === 'assistant' && String(e.data.text).length > 2), 20000, '小雯先开口');
    await waitFor(() => session.state === 'listening' && !session.busy, 30000, '招呼说完');
    check(true, `开场白：${link.last('caption')?.text}`);
    await sleep(2500); // 配置里的跟进超时是 1 秒：助手早就回待命了
    check(session.isActive && session.meetingInfo().on, '安静了一阵也不下线');
    session.setMicMode('off');
    check(!session.isActive && session.meetingInfo().on, '静音：不听了，但见面还在');
    session.setMicMode('standby');
    check(session.isActive, '取消静音：接着听');
    await session.say('好困啊，我先去睡了，拜拜');
    await waitFor(() => !session.meetingInfo().on, 30000, '道别后见面结束');
    check(!session.isActive && session.meetingInfo().companion, `她道别了：${link.last('caption')?.text}`);
    await session.toggleConversation();
    check(session.meetingInfo().on && session.isActive, '道别后点她：再见一次');
    await waitFor(() => session.state === 'listening' && !session.busy, 30000, '再见面的招呼说完');
    check(true, `再见面：${link.last('caption')?.text}`);
    session.leaveCompanion();
    check(session.characterId === 'ivy' && !session.meetingInfo().companion && !session.isActive, '关窗：回到艾薇，不在对话中');
  }, { wake: { followupMs: 1000 } } as Partial<AppConfig>);

  await scenario('陪伴：冷场——接一句、换话题、问在不在忙，之后安静陪着', async (link, session) => {
    session.enterCompanion();
    session.avatarReady();
    await waitFor(() => link.events.some((e) => e.ch === 'caption' && e.data.role === 'assistant' && String(e.data.text).length > 2), 20000, '小雯先开口');
    await waitFor(() => session.state === 'listening' && !session.busy, 30000, '招呼说完');
    await session.say('今天上班好累，开了一下午的会');
    await waitFor(() => session.state === 'listening' && !session.busy, 60000, '她回完');
    const from = link.events.length;
    // 她说的话（每一轮最后完整的那条）
    const lines = () => [...new Map(link.events.slice(from).filter((e) => e.ch === 'entry' && e.data.kind === 'assistant' && !e.data.partial).map((e) => [e.data.id, String(e.data.text)])).values()];
    // 时间缩短了：2 秒接一句、5 秒换话题、9 秒问在不在忙；他一直不接
    await waitFor(() => lines().length >= 1, 40000, '冷场时她开口');
    await sleep(25000);
    await waitFor(() => session.state === 'listening' && !session.busy, 30000, '说完');
    const said = lines();
    check(said.length >= 1 && said.length <= 2, `冷场时说了 ${said.length} 句（连着两次没接就停）：${said.join(' / ')}`);
    const n = said.length;
    await sleep(12000);
    check(lines().length === n, '之后安静陪着，不再找话说');
    check(session.meetingInfo().on && session.isActive, '冷场不会让见面结束');
    // 他接话了：重新计
    await session.say('嗯，刚才在回消息');
    await waitFor(() => session.state === 'listening' && !session.busy, 60000, '她回完');
    const k = lines().length;
    await waitFor(() => lines().length > k, 30000, '他接过话后，再冷场她又会开口');
    check(true, `又开口：${lines().at(-1)}`);
    session.leaveCompanion();
  }, { wake: { followupMs: 1000 }, companion: { ...cfg.companion, silence: { followupSec: 2, topicSec: 5, checkinSec: 9 } } } as Partial<AppConfig>, false, { silenceTickMs: 250 });

  await scenario('角色：用语音换成澈，再换回艾薇', async (link, session) => {
    await session.say('换澈来陪我吧');
    await done(link, session);
    await waitFor(() => session.characterId === 'che', 15000, '换成澈');
    const ev = link.last('character');
    check(ev?.id === 'che' && ev?.name === '澈', `通知界面换成了 ${ev?.name}`);
    await waitFor(() => !!link.events.find((e) => e.ch === 'caption' && e.data.role === 'assistant' && e.data.text === '我在。有什么事，说吧。'), 5000, '澈打招呼');
    check(true, '澈上场打了招呼');
    check(session.mic().wakeWord === '你好澈', `唤醒词换成 ${session.mic().wakeWord}`);
    await session.say('你叫什么名字？');
    await done(link, session);
    const reply = String(link.last('caption')?.text ?? '');
    check(reply.includes('澈') && !reply.includes('艾薇'), `换完后以澈的身份回答：${reply}`);
    await session.say('让艾薇回来吧');
    await done(link, session);
    await waitFor(() => session.characterId === 'ivy', 15000, '换回艾薇');
    check(session.mic().wakeWord === '你好艾薇', '换回了艾薇，唤醒词也换回来了');
  }, undefined, false, { wakeModelDir: path.join(process.cwd(), MODEL_DIR) });

  let fake: AppStatus = { mode: 'compact', fullscreen: false, docked: false };
  const app = {
    status: () => fake,
    setMode: async (mode: AppStatus['mode']) => { fake = { ...fake, mode, fullscreen: false }; },
    setFullscreen: async (on: boolean) => { fake = { ...fake, mode: on ? 'bench' : fake.mode, fullscreen: on }; },
  };
  // 桌面感知：假的桌面（不读这台电脑真实的窗口），真的大脑
  {
    const real = platform();
    const looks: string[] = [];
    const desktop: DesktopControl = {
      front: async () => ({ win: { app: 'Code', bundle: 'com.microsoft.VSCode', pid: 4242, windowId: 7, title: 'parser.ts — my-app' }, access: { accessibility: true, screen: true } }),
      look: async () => { looks.push('look'); return { win: { app: 'Code', bundle: 'com.microsoft.VSCode', pid: 4242, windowId: 7, title: 'parser.ts — my-app', selection: "TypeError: Cannot read properties of undefined (reading 'map')\n    at parseRows (parser.ts:42:18)" }, access: { accessibility: true, screen: true } }; },
    };
    setPlatform({ ...real, desktop });
    const aw = { awareness: { enabled: true, pollMs: 3_600_000 } };
    await scenario('桌面感知：问她我在干嘛，她知道', async (link, session) => {
      await sleep(300);
      await session.say('你知道我现在在干嘛吗？', false);
      await done(link, session);
      const reply = String(link.last('caption')?.text ?? '');
      console.log(`  回复：${reply}`);
      check(/parser|代码|VS ?Code|Code|写/i.test(reply), '回答里说到了正在用的编辑器或文件');
    }, aw);
    await scenario('桌面感知：这个报错是什么意思，先看再答', async (link, session) => {
      await session.say('帮我看看这个报错是什么意思？', false);
      await done(link, session);
      const reply = String(link.last('caption')?.text ?? '');
      console.log(`  回复：${reply}`);
      const tool = session.entries.find((e) => e.kind === 'tool' && e.tool?.name === 'look_at_screen');
      check(tool?.tool?.status === 'done' && looks.length > 0, `调用了 look_at_screen：${session.entries.filter((e) => e.kind === 'tool').map((e) => e.tool?.name).join('、') || '没有'}`);
      check(/undefined|map|未定义|空/i.test(reply), '按看到的报错解释（undefined 上读 map）');
    }, aw);
    setPlatform(real);
  }
  // 一起看：假的桌面（用户在 Pages 里写简历），真的大脑
  {
    const real = platform();
    const looks: string[] = [];
    let resume = '张三的简历\n求职意向：产品经理\n工作经历\n2021–2024 某科技公司 产品经理\n负责公司的一些项目，参与了很多会议，和团队一起完成了任务，工作认真负责。\n2019–2021 某互联网公司 产品助理\n协助产品经理写需求文档，跟进开发进度。\n教育背景\n2015–2019 某大学 计算机科学与技术 本科\n技能：Axure、SQL、英语六级';
    const win = { app: 'Pages', bundle: 'com.apple.iWork.Pages', pid: 4343, windowId: 9, title: '简历.pages' };
    const desktop: DesktopControl = {
      front: async () => ({ win, access: { accessibility: true, screen: true } }),
      look: async () => { looks.push('look'); return { win: { ...win, text: `文件 编辑 插入 格式\n${resume}` }, access: { accessibility: true, screen: true } }; },
    };
    setPlatform({ ...real, desktop });
    await scenario('桌面感知：问能不能看到屏幕，先看一眼再答', async (link, session) => {
      await session.say('你能看得到我屏幕吗？', false);
      await done(link, session);
      const reply = String(link.last('caption')?.text ?? '');
      console.log(`  回复：${reply}`);
      const tools = session.entries.filter((e) => e.kind === 'tool').map((e) => e.tool?.name);
      check(tools.includes('look_at_screen') || tools.includes('watch_screen'), `先看了一眼：${tools.join('、') || '没有调用工具'}`);
      check(/简历|Pages|张三/.test(reply) && !/没有权限|权限还没/.test(reply), '按看到的说（在写简历），不说没权限');
    });
    await scenario('桌面感知：一起看，看着我写简历，后面不说“这个”也能看', async (link, session) => {
      (session as any).awareness.watchPollMs = 300;
      await session.say('我在写简历，你看着我的屏幕，帮我一起改改吧', false);
      await done(link, session);
      const tools1 = session.entries.filter((e) => e.kind === 'tool').map((e) => e.tool?.name);
      console.log(`  回复：${String(link.last('caption')?.text ?? '')}`);
      check(tools1.includes('watch_screen'), `开始一起看：${tools1.join('、') || '没有调用工具'}`);
      check(link.events.some((e) => e.ch === 'watching' && e.data === true), '告诉界面她在看');
      resume = resume.replace('工作认真负责。', '工作认真负责。主导了会员体系改版，三个月付费转化率从 2% 提到 3.5%。');
      await sleep(1200); // 一起看时每隔一阵读一眼窗口里的字，知道他改过了
      const lookTools = () => session.entries.filter((e) => e.kind === 'tool' && e.tool?.name === 'look_at_screen' && e.tool?.status === 'done').length;
      const before = lookTools();
      await session.say('我刚加了一句，工作经历那块现在写得有说服力吗？', false);
      await done(link, session);
      const reply = String(link.last('caption')?.text ?? '');
      console.log(`  回复：${reply}`);
      const denied = session.entries.filter((e) => e.kind === 'tool' && e.tool?.status === 'denied').map((e) => e.tool?.name);
      check(!denied.length, `没被拦下：${denied.join('、') || '无'}`);
      check(lookTools() > before, `第二句没说“这个”，他改过了，她又看了最新的（看了 ${lookTools() - before} 次）`);
      check(/会员|转化|3\.5|付费/.test(reply), '说到了他刚加的那句');
      await session.say('好了，不用看了', false);
      await done(link, session);
      check(link.events.filter((e) => e.ch === 'watching').at(-1)?.data === false, '说不用看了：结束一起看');
    });
    setPlatform(real);
  }

  await scenario('自身状态：知道自己的模式，能切换工作台、全屏、免打扰', async (link, session) => {
    await session.say('你现在是什么显示模式？', false);
    await done(link, session);
    const r1 = String(link.last('caption')?.text ?? '');
    check(r1.includes('小助手'), `知道自己是小助手模式：${r1}`);
    await session.say('切到工作台，然后全屏', false);
    await done(link, session);
    check(fake.mode === 'bench' && fake.fullscreen, `切换后：${JSON.stringify(fake)}`);
    await session.say('开启免打扰', false);
    await done(link, session);
    check(session.doNotDisturb && link.last('dnd') === true, '免打扰已开启');
    await session.say('退出全屏，回到小助手模式，免打扰也关掉', false);
    await done(link, session);
    check(fake.mode === 'compact' && !fake.fullscreen && !session.doNotDisturb, `恢复后：${JSON.stringify(fake)} 免打扰=${session.doNotDisturb}`);
  }, undefined, false, { app });
}

try { await main(); } catch (e) { console.log('✗ 异常：', (e as Error).message); failed++; }
userTts.close();
guestTts.close();
if (process.env.E2E_LIST) process.exit(0);
const total = ran.reduce((n, r) => n + r.ms, 0);
console.log(`\n跑了 ${ran.length} 个场景，用时 ${Math.round(total / 1000)} 秒${ran.length ? `；最慢：${[...ran].sort((a, b) => b.ms - a.ms).slice(0, 3).map((r) => `${r.name}（${Math.round(r.ms / 1000)}s）`).join('、')}` : ''}`);
const bad = ran.filter((r) => r.failed);
if (bad.length) console.log(`有失败的场景：${bad.map((r) => r.name).join('、')}\n只重跑它们：npm run e2e -- ${bad.map((r) => `"${r.name}"`).join(' ')}`);
console.log(failed ? `\n${failed} 项失败` : (ran.length ? '\n全部通过' : '\n没有匹配的场景'));
process.exit(failed ? 1 : 0);
