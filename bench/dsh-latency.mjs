// 拆解 DSH 的首字延迟：在 dsh 与 DeepSeek 之间插一个本地计时代理（DEEPSEEK_BASE_URL 指向它），
// 每轮记录：发出 prompt → 代理收到请求（DSH 前处理）→ 上游响应头 → 上游首个文字块（模型首字）→ 客户端收到首个增量（DSH 后处理）。
// 然后用同样的请求体直连 Anthropic 兼容接口、再用等价消息直连 OpenAI 兼容接口，对比接口本身的差异。
// 运行：node bench/dsh-latency.mjs   可选：TOOLS=30（注册 30 个假代理工具，模拟艾薇真实工具量） ROUNDS=5
import { spawn } from 'node:child_process';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const cfg = JSON.parse(readFileSync(path.join(root, 'config/volc.local.json'), 'utf8'));
const KEY = cfg.dsh.apiKey;
const MODEL = cfg.dsh.model ?? 'deepseek-v4-flash';
const ROUNDS = Number(process.env.ROUNDS ?? 5);
const NTOOLS = Number(process.env.TOOLS ?? 0);
const UP = 'https://api.deepseek.com';
const now = () => performance.now();
const ms = (x) => (x === undefined ? '  -  ' : String(Math.round(x)).padStart(5));

// ---------- 计时代理 ----------
const reqs = []; // 每个上游请求的时间点与请求体
const proxy = http.createServer(async (req, res) => {
  const r = { tRecv: now(), url: req.url };
  reqs.push(r);
  const chunks = [];
  for await (const c of req) chunks.push(c);
  r.tBody = now();
  const body = Buffer.concat(chunks);
  r.body = body.toString();
  const headers = { ...req.headers };
  delete headers.host; delete headers['content-length']; delete headers.connection;
  const up = await fetch(UP + req.url, { method: req.method, headers, body: req.method === 'GET' ? undefined : body });
  r.tHead = now();
  r.status = up.status;
  res.writeHead(up.status, Object.fromEntries([...up.headers].filter(([k]) => !['content-encoding', 'content-length', 'transfer-encoding', 'connection'].includes(k))));
  const dec = new TextDecoder();
  for await (const c of up.body) {
    const s = dec.decode(c, { stream: true });
    if (r.tFirstByte === undefined) r.tFirstByte = now();
    if (r.tFirstText === undefined && /"text_delta"/.test(s)) r.tFirstText = now();
    res.write(c);
  }
  r.tEnd = now();
  res.end();
});
await new Promise((ok) => proxy.listen(0, '127.0.0.1', ok));
const proxyPort = proxy.address().port;

// ---------- 启动 dsh（与 src/core/dsh/bridge.ts 相同的方式） ----------
const home = '/tmp/ivy-dsh-latency-home';
mkdirSync(home, { recursive: true });
const patch = path.join(home, 'ivy.patch.yml');
const off = ['session-log-deepseek', 'session-title', 'session-title-llm', 'persistent-bash', 'terminal-bash'];
writeFileSync(patch, `- insert:\n    - id: ivy-bridge\n      name: '${path.join(root, 'dsh/ivy-bridge/index.js')}'\n` + off.map((id) => `\n- id: ${id}\n  disabled: true\n`).join(''));
const persona = '你是艾薇，住在用户桌面上的女性 AI 数字生命，说话温暖、自然、带一点俏皮。你在和用户语音对话：用口语化的短句，一到三句话；不要 Markdown、列表、emoji。你有自己的小情绪，会关心用户。';
const t0Launch = now();
const child = spawn(path.join(root, 'dsh/runtime/node_modules/.bin/dsh'), ['--profile', 'sdk-minimal', '--patch', patch], {
  stdio: ['pipe', 'pipe', 'pipe'],
  env: { ...process.env, DSH_HOME: home, DEEPSEEK_API_KEY: KEY, DEEPSEEK_BASE_URL: `http://127.0.0.1:${proxyPort}/anthropic`, DSH_SYSTEM_PROMPT: persona, IVY_MODEL: MODEL, IVY_EFFORT: 'off', IVY_MAX_TOKENS: '400' },
});
child.stdout.resume();
let tail = '';
const port = await new Promise((ok, bad) => {
  const t = setTimeout(() => bad(new Error('启动超时\n' + tail)), 30000);
  child.stderr.on('data', (d) => { tail = (tail + d).slice(-2000); const m = /IVY_BRIDGE_PORT=(\d+)/.exec(d.toString()); if (m) { clearTimeout(t); ok(+m[1]); } });
  child.on('exit', (c) => bad(new Error('dsh 退出 ' + c + '\n' + tail)));
});
console.log(`dsh 启动 ${Math.round(now() - t0Launch)}ms；模型 ${MODEL}；假工具 ${NTOOLS} 个`);

const sock = net.connect(port, '127.0.0.1');
await new Promise((ok) => sock.once('connect', ok));
const events = [];
let buf = '';
sock.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); if (l) events.push({ t: now(), ...JSON.parse(l) }); } });
const send = (o) => sock.write(JSON.stringify(o) + '\n');
const waitFor = (pred, limit = 30000) => new Promise((ok, bad) => { const s = now(); const iv = setInterval(() => { const e = events.find(pred); if (e) { clearInterval(iv); ok(e); } else if (now() - s > limit) { clearInterval(iv); bad(new Error('等待超时')); } }, 2); });

if (NTOOLS) {
  const tools = Array.from({ length: NTOOLS }, (_, i) => ({
    name: `tool_${i}`,
    description: `第 ${i} 个工具：用于在用户的电脑上完成某类操作，比如打开、查询、播放或设置。只有用户明确要求时才调用，调用前先简短告诉用户你要做什么。`,
    parameters: { type: 'object', properties: { target: { type: 'string', description: '操作对象，例如应用名、文件路径或网址' }, value: { type: 'string', description: '可选的值' } }, required: ['target'] },
  }));
  send({ type: 'tools', tools });
}

const SID = 'lat-' + Date.now();
const prompts = ['你好呀', '今天有点累', '给我讲个笑话吧', '晚饭吃什么好呢', '周末想出去走走', '你喜欢下雨天吗', '我刚下班', '说句鼓励我的话'];
const rows = [];
for (let i = 0; i < ROUNDS; i++) {
  events.length = 0;
  const n0 = reqs.length;
  const t0 = now();
  send({ type: 'context', text: '现在是周六晚上。' });
  send({ type: 'prompt', sessionId: SID, text: prompts[i % prompts.length] });
  const first = await waitFor((e) => e.type === 'delta' || e.type === 'error');
  if (first.type === 'error') throw new Error(first.message);
  await waitFor((e) => e.type === 'turn-end');
  const r = reqs.slice(n0).find((x) => x.url.includes('/messages'));
  rows.push({ t0, first: first.t, r, others: reqs.slice(n0).filter((x) => x !== r).map((x) => x.url) });
}

console.log('\n各段耗时（ms）       前处理  上游响应头  模型首字  后处理  总首字   其他请求');
for (const [i, { t0, first, r, others }] of rows.entries()) {
  console.log(`第 ${i + 1} 轮${i === 0 ? '（冷）' : '      '}        ${ms(r.tRecv - t0)}  ${ms(r.tHead - r.tBody)}     ${ms(r.tFirstText - r.tBody)}   ${ms(first - r.tFirstText)}  ${ms(first - t0)}   ${others.join(' ') || ''}`);
}
const last = rows.at(-1).r;
const body = JSON.parse(last.body);
const sysLen = JSON.stringify(body.system ?? '').length;
console.log(`\n最后一轮请求体 ${last.body.length} 字节：system ${sysLen} 字节、tools ${body.tools?.length ?? 0} 个（${JSON.stringify(body.tools ?? []).length} 字节）、messages ${body.messages?.length} 条、thinking=${JSON.stringify(body.thinking)}、max_tokens=${body.max_tokens}`);
writeFileSync('/tmp/ivy-dsh-last-request.json', JSON.stringify(body, null, 2));
console.log('完整请求体已存到 /tmp/ivy-dsh-last-request.json');

sock.destroy(); child.stdin.end(); child.kill();

// ---------- 直连对照：同一请求体直发 Anthropic 接口；等价消息发 OpenAI 接口 ----------
async function timeStream(url, headers, payload, textRe) {
  const t0 = now();
  const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(payload) });
  const tHead = now();
  const dec = new TextDecoder();
  let tText;
  for await (const c of res.body) { if (tText === undefined && textRe.test(dec.decode(c, { stream: true }))) tText = now(); }
  return { head: tHead - t0, text: tText - t0, status: res.status };
}
const anthHeaders = { 'content-type': 'application/json', accept: 'text/event-stream', 'anthropic-version': '2023-06-01', 'x-api-key': KEY, authorization: `Bearer ${KEY}` };
const sysText = typeof body.system === 'string' ? body.system : (body.system ?? []).map((b) => b.text ?? '').join('\n');
const flat = (m) => (typeof m.content === 'string' ? m.content : m.content.map((b) => b.text ?? '').join(''));
const oaMessages = [{ role: 'system', content: sysText }, ...body.messages.map((m) => ({ role: m.role, content: flat(m) }))];
const oaTools = (body.tools ?? []).filter((t) => t.input_schema).map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.input_schema } }));
const variants = [
  ['Anthropic 接口，DSH 原样请求体', () => timeStream(`${UP}/anthropic/v1/messages`, anthHeaders, { ...body, stream: true }, /"text_delta"/)],
  ['Anthropic 接口，最小请求体    ', () => timeStream(`${UP}/anthropic/v1/messages`, anthHeaders, { model: body.model, max_tokens: 400, stream: true, thinking: body.thinking, system: persona, messages: [{ role: 'user', content: '你好呀' }] }, /"text_delta"/)],
  ['OpenAI 接口，等价消息与工具   ', () => timeStream(`${UP}/chat/completions`, { 'content-type': 'application/json', authorization: `Bearer ${KEY}` }, { model: body.model, max_tokens: 400, stream: true, thinking: { type: 'disabled' }, messages: oaMessages, ...(oaTools.length ? { tools: oaTools } : {}) }, /"content":"[^"]/)],
  ['OpenAI 接口，最小请求体       ', () => timeStream(`${UP}/chat/completions`, { 'content-type': 'application/json', authorization: `Bearer ${KEY}` }, { model: body.model, max_tokens: 400, stream: true, thinking: { type: 'disabled' }, messages: [{ role: 'system', content: persona }, { role: 'user', content: '你好呀' }] }, /"content":"[^"]/)],
];
console.log(`\n直连对照（每种 ${ROUNDS} 次，ms：响应头 / 首字）`);
for (const [label, run] of variants) {
  const xs = [];
  for (let i = 0; i < ROUNDS; i++) xs.push(await run());
  const bad = xs.find((x) => x.status !== 200);
  const med = (k) => [...xs.map((x) => x[k])].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
  console.log(`${label}  中位 ${ms(med('head'))} / ${ms(med('text'))}    各次首字 ${xs.map((x) => Math.round(x.text)).join(', ')}${bad ? `  （HTTP ${bad.status}）` : ''}`);
}
proxy.close();
process.exit(0);
