// 会话恢复验证（真实调用 DeepSeek）：npm run e2e dsh-resume-test
// 1. 重启后接着聊；2. 不给固定 id 就是新会话；3. dsh 被强杀后仍能恢复；4. 每轮背景变化不让历史膨胀；5. 空闲时后台压缩；6. 压缩中开口立刻让路
import { mkdtempSync, readFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DshBridge } from '../src/core/dsh/bridge';

const root = process.cwd();
const cfg = JSON.parse(readFileSync(path.join(root, 'config/volc.local.json'), 'utf8'));

// 记录 DSH 发给 DeepSeek 的每个请求（大小、消息数、是否压缩请求）
interface Req { bytes: number; messages: number; compact: boolean; inputTokens?: number; roles?: string }
const reqs: Req[] = [];
const proxy = http.createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const body = Buffer.concat(chunks);
  const r: Req = { bytes: body.length, messages: 0, compact: req.headers['x-deepseek-harness-compact'] === '1' };
  try {
    const j = JSON.parse(body.toString());
    r.messages = j.messages?.length ?? 0;
    r.roles = (j.messages ?? []).map((m: any) => `${m.role[0]}:${(typeof m.content === 'string' ? m.content : m.content.map((c: any) => c.text ?? c.type).join('|')).slice(0, 14)}`).join(' / ');
  } catch { /* 非 JSON */ }
  if (process.env.TRACE && req.url?.endsWith('/messages')) console.log(`  [req] ${r.compact ? '压缩 ' : ''}${r.bytes}B ${r.messages}条 ${r.roles}`);
  if (req.url?.endsWith('/messages')) reqs.push(r);
  const headers = { ...req.headers } as Record<string, string>;
  delete headers.host; delete headers['content-length']; delete headers.connection;
  const up = await fetch('https://api.deepseek.com' + req.url, { method: req.method, headers, body: req.method === 'GET' ? undefined : body });
  res.writeHead(up.status, Object.fromEntries([...up.headers].filter(([k]) => !['content-encoding', 'content-length', 'transfer-encoding', 'connection'].includes(k))));
  const dec = new TextDecoder();
  for await (const c of up.body as any) {
    const m = /"input_tokens":(\d+)/.exec(dec.decode(c, { stream: true }));
    if (m) r.inputTokens = Math.max(r.inputTokens ?? 0, +m[1]);
    res.write(c);
  }
  res.end();
});
await new Promise<void>((ok) => proxy.listen(0, '127.0.0.1', ok));
process.env.DEEPSEEK_BASE_URL = `http://127.0.0.1:${(proxy.address() as any).port}/anthropic`;

const home = mkdtempSync(path.join(tmpdir(), 'ivy-dsh-resume-'));
const persona = '你是艾薇，用户桌面上的语音助手。口语短句，一两句话，不用 Markdown。';
const make = (sessionId?: string) => new DshBridge({
  dshBin: path.join(root, 'dsh/runtime/node_modules/.bin/dsh'),
  pluginPath: path.join(root, 'dsh/ivy-bridge/index.js'),
  home, apiKey: cfg.dsh!.apiKey, persona, model: cfg.dsh!.model, effort: 'off', maxTokens: 400, sessionId,
});
async function say(b: DshBridge, text: string, context = '') {
  let out = '';
  for await (const ev of b.turn(text, new AbortController().signal, context)) {
    if ('delta' in ev) out += ev.delta;
    else if ('error' in ev) throw new Error(ev.error);
  }
  return out;
}
let fails = 0;
const check = (name: string, ok: boolean, detail = '') => { if (!ok) fails++; console.log(`${ok ? '✓' : '✗'} ${name}${detail ? '：' + detail : ''}`); };

let b: DshBridge;
let a: string;
if (process.env.ONLY !== 'compact') {
// 1. 重启后接着聊
b = make('ivy-test');
await say(b, '记住一件事：我养了一只柯基，叫豆豆。你回答“好的”就行。', '现在是周六晚上八点。');
b.close();
await new Promise((r) => setTimeout(r, 1500));
b = make('ivy-test');
a = await say(b, '我养的狗叫什么名字？', '现在是周六晚上八点零五分。');
check('重启后记得上文', a.includes('豆豆'), a);

// 4. 背景每轮变化：请求里的消息数应只随对话轮次增长（每轮 +2），不因背景变化额外膨胀
const n0 = reqs.length;
for (const [i, q] of ['今天有点累', '晚饭吃什么好', '你喜欢下雨天吗'].entries()) await say(b, q, `现在是周六晚上八点${10 + i}分。用户心情：${['一般', '有点低落', '好一点了'][i]}。`);
const ms = reqs.slice(n0).filter((r) => !r.compact).map((r) => r.messages);
check('背景变化不让消息数额外增长', ms.every((m, i) => i === 0 || m - ms[i - 1] === 2), `各轮消息数 ${ms.join(' → ')}`);

// 3. 强杀后恢复（会留下 session.lock）
(b as any).child?.kill('SIGKILL');
await new Promise((r) => setTimeout(r, 1000));
b.close();
b = make('ivy-test');
a = await say(b, '再说一次，我的狗叫什么？');
check('dsh 被强杀后仍能恢复', a.includes('豆豆'), a);
b.close();

// 2. 不给固定 id：新会话
b = make();
a = await say(b, '我养的狗叫什么名字？知道就说名字，不知道就说不知道。');
check('不开持久化就是新会话', !a.includes('豆豆'), a);
b.close();

}

// 5. 空闲压缩：一轮结束后没人说话一阵、上下文够长就在后台压成摘要，不占用回合
const logs: string[] = [];
const makeIdle = (sessionId: string) => new DshBridge({
  dshBin: path.join(root, 'dsh/runtime/node_modules/.bin/dsh'),
  pluginPath: path.join(root, 'dsh/ivy-bridge/index.js'),
  home, apiKey: cfg.dsh!.apiKey, persona, model: cfg.dsh!.model, effort: 'off', maxTokens: 400, sessionId,
  idleCompact: { ms: 1500, minTokens: 3000 },
  onLog: (e) => logs.push(e.text),
});
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (ok: () => boolean, ms: number) => { const t = Date.now(); while (!ok() && Date.now() - t < ms) await wait(100); return ok(); };
b = makeIdle('ivy-long');
const para = '这是一段很长的流水账，用来把对话历史撑大。'.repeat(120);
await say(b, '记住：我最喜欢的水果是山竹。你只回答“收到”。');
for (let i = 0; i < 3; i++) await say(b, `第 ${i + 1} 段：${para} 你只回答“收到”。`);
const before = Math.max(...reqs.filter((r) => !r.compact).map((r) => r.bytes));
check('回合里不再压缩', !reqs.some((r) => r.compact));
const done = await until(() => logs.some((l) => l.includes('空闲时压缩历史')), 60_000);
check('空闲一阵后在后台压缩', done, logs.filter((l) => l.includes('压缩')).join(' | '));
let t0 = Date.now();
a = await say(b, '我最喜欢的水果是什么？一句话说。');
const after = reqs.filter((r) => !r.compact).at(-1)!;
check('压缩后请求变小、还记得前面的事', after.bytes < before / 2 && a.includes('山竹'), `压缩前 ${Math.round(before / 1024)}KB → 压缩后 ${Math.round(after.bytes / 1024)}KB，${Date.now() - t0}ms：${a}`);

// 6. 压缩进行中有人开口：压缩让路，这句话不用等摘要
for (let i = 0; i < 3; i++) await say(b, `再补第 ${i + 1} 段：${para} 你只回答“收到”。`);
const nc = reqs.filter((r) => r.compact).length;
check('又一阵没人说话就开始压缩', await until(() => reqs.filter((r) => r.compact).length > nc, 10_000));
await wait(300); // 摘要请求已经发出去了
t0 = Date.now();
a = await say(b, '你好呀，一句话回我。');
const took = Date.now() - t0;
check('压缩中开口立刻让路', took < 5000 && logs.some((l) => l.includes('让路')), `${took}ms：${a}`);
b.close();

console.log(fails ? `\n${fails} 项失败（存档目录 ${home}）` : `\n全部通过（存档目录 ${home}）`);
proxy.close();
process.exit(fails ? 1 : 0);
