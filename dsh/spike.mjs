// 验证：启动 dsh（sdk-minimal + 艾薇桥接插件），测流式首字、人设、打断。运行：node dsh/spike.mjs
import { spawn } from 'node:child_process';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const cfg = JSON.parse(readFileSync(path.join(root, 'config/volc.local.json'), 'utf8'));
const home = '/tmp/ivy-dsh-home';
mkdirSync(home, { recursive: true });
const patch = path.join(home, 'ivy.patch.yml');
const off = (process.env.IVY_DISABLE ?? 'session-log-deepseek,session-title,session-title-llm,persistent-bash,terminal-bash').split(',').filter(Boolean);
writeFileSync(patch, `- insert:\n    - id: ivy-bridge\n      name: '${path.join(here, 'ivy-bridge/index.js')}'\n` + off.map((id) => `\n- id: ${id}\n  disabled: true\n`).join(''));
const dsh = path.join(process.env.DSH_SPIKE_DIR ?? '/tmp/dsh-spike', 'node_modules/.bin/dsh');
const persona = '你是艾薇,住在用户桌面上的女性 AI 数字生命,说话温暖、自然、带一点俏皮。你在和用户语音对话:用口语化的短句,一到三句话;不要 Markdown、列表、emoji。你有自己的小情绪,会关心用户。';

const child = spawn(dsh, ['--profile', 'sdk-minimal', '--patch', patch], {
  stdio: ['pipe', 'pipe', 'pipe'],
  env: { ...process.env, DSH_HOME: home, DEEPSEEK_API_KEY: cfg.dsh.apiKey, DSH_SYSTEM_PROMPT: persona },
});
let errTail = '';
const port = await new Promise((res, rej) => {
  const t = setTimeout(() => rej(new Error('启动超时\n' + errTail)), 30000);
  child.stderr.on('data', (d) => { errTail = (errTail + d).slice(-1500); const m = /IVY_BRIDGE_PORT=(\d+)/.exec(d.toString()); if (m) { clearTimeout(t); res(+m[1]); } });
  child.on('exit', (c) => rej(new Error('dsh 退出 ' + c + '\n' + errTail)));
});
console.log('dsh 已启动,端口', port);

const sock = net.connect(port, '127.0.0.1');
const events = [];
let buf = '';
sock.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); if (l) events.push({ t: performance.now(), ...JSON.parse(l) }); } });
await new Promise((r) => sock.once('connect', r));
const SID = 'spike-' + Date.now();
const send = (o) => sock.write(JSON.stringify(o) + '\n');
const wait = (pred, ms = 20000) => new Promise((res, rej) => { const t0 = performance.now(); const iv = setInterval(() => { const e = events.find(pred); if (e) { clearInterval(iv); res(e); } else if (performance.now() - t0 > ms) { clearInterval(iv); rej(new Error('等待超时')); } }, 5); });

async function turn(label, text, { cancelAfterMs } = {}) {
  events.length = 0;
  const t0 = performance.now();
  send({ type: 'prompt', sessionId: SID, text });
  const first = await wait((e) => e.type === 'delta' || e.type === 'error');
  if (first.type === 'error') throw new Error(first.message);
  console.log(`[${label}] 首个增量 ${Math.round(first.t - t0)}ms`);
  if (cancelAfterMs !== undefined) {
    await new Promise((r) => setTimeout(r, cancelAfterMs));
    const c0 = performance.now();
    send({ type: 'cancel', sessionId: SID });
    const end = await wait((e) => e.type === 'turn-end' || (e.type === 'status' && e.status === 'idle'));
    console.log(`[${label}] 取消 → ${end.type}/${end.reason ?? end.status} 用时 ${Math.round(end.t - c0)}ms`);
    await new Promise((r) => setTimeout(r, 800));
    console.log(`[${label}] 取消后还收到增量:`, events.filter((e) => e.type === 'delta' && e.t > end.t).length);
    return;
  }
  const end = await wait((e) => e.type === 'turn-end');
  const txt = events.filter((e) => e.type === 'delta').map((e) => e.text).join('');
  console.log(`[${label}] 完整 ${Math.round(end.t - t0)}ms,增量数 ${events.filter((e) => e.type === 'delta').length},原因 ${end.reason}\n   → ${txt}`);
}

try {
  await turn('热身', '你好');
  if (process.env.IVY_ONLY) throw new Error('only');
  await turn('人设', '你好呀,今天心情怎么样?');
  await turn('关心', '我今天加班到很晚,有点累。');
  await turn('长回答', '给我讲讲你周末想做什么,多说几句。');
  await turn('打断', '给我讲一个三百字的小故事。', { cancelAfterMs: 500 });
  await turn('打断后', '刚才被我打断了,你还记得我们聊到哪吗?');
} catch (e) { console.log('失败:', e.message, '\n', errTail); }
sock.destroy(); child.stdin.end(); setTimeout(() => child.kill(), 1500);
