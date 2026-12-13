// 手机遥控（离线）：页面、口令、发话、转发时间线、确认按钮。npm run e2e remote-test
// 加 --serve：用一个假会话一直开着（端口 8788），在浏览器里看页面
import WebSocket from 'ws';
import { RemoteServer, type RemoteSession } from '../src/core/remote/server';
import type { AssistantState, Entry } from '../src/shared/types';

let fails = 0;
const check = (name: string, ok: boolean, detail = '') => { if (!ok) fails++; console.log(`${ok ? '✓' : '✗'} ${name}${detail ? '：' + detail : ''}`); };

const said: { text: string; speak: boolean; via: string }[] = [];
const confirms: { id: string; ok: boolean }[] = [];
const entries: Entry[] = [{ id: 'u1', kind: 'user', text: '早上好', at: Date.now() - 3600_000 }, { id: 'a1.0', kind: 'assistant', text: '早呀～', at: Date.now() - 3590_000 }];
let server!: RemoteServer;
const fake: RemoteSession & { state: AssistantState } = {
  state: 'idle',
  snapshot: () => entries,
  say(text, speak, via) {
    said.push({ text, speak, via });
    if (!serve) return;
    // 假装她回了一句，还要确认一次操作
    const at = Date.now(), n = entries.length;
    const push = (e: Entry) => { entries.push(e); server.forward('entry', e); };
    push({ id: `u${n}`, kind: 'user', text, at, via });
    server.forward('state', 'acting');
    push({ id: `t${n}`, kind: 'tool', at, tool: { name: 'play_music', title: '放音乐', risk: 'confirm', status: 'waiting', confirmId: `c${n}`, confirmQ: '要在电脑上放歌吗？', confirmText: '打开音乐播放“晴天”' } });
    setTimeout(() => { server.forward('state', 'idle'); push({ id: `a${n}`, kind: 'assistant', text: `收到：「${text}」。（这是假会话的回复）`, at: Date.now() }); }, 600);
  },
  confirmReply(id, ok) {
    confirms.push({ id, ok });
    const e = entries.find((x) => x.tool?.confirmId === id);
    if (e?.tool) { e.tool = { ...e.tool, status: ok ? 'done' : 'denied', confirmId: undefined, ms: 800 }; server.forward('entry', e); }
  },
};

const serve = process.argv.includes('--serve');
server = new RemoteServer({ port: serve ? 8788 : 0, host: serve ? '0.0.0.0' : '127.0.0.1', token: serve ? 'test-token' : 'secret-token-123', session: () => fake, character: () => ({ id: 'ivy', name: '艾薇' }) });
await server.start();
if (serve) {
  console.log('假会话在跑：', server.urls().join('  '));
  await new Promise(() => {});
}
const base = `http://127.0.0.1:${server.port}`;

// ---- 页面 ----
const page = await fetch(base + '/');
const html = await page.text();
check('首页是 HTML', page.ok && /<textarea/.test(html) && page.headers.get('content-type')!.includes('text/html'));
check('页面里没留下模板字符串的插值（脚本里不能用 ${）', !/\$\{/.test(html));
check('别的路径 404', (await fetch(base + '/etc/passwd')).status === 404);
check('manifest 用角色名', (await (await fetch(base + '/manifest.json')).json()).name === '艾薇');

// ---- 口令 ----
const open = (t: string) => new Promise<{ ws?: WebSocket; status?: number; first?: { channel: string; data: any } }>((resolve) => {
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws?t=${encodeURIComponent(t)}`);
  ws.once('unexpected-response', (_req, res) => resolve({ status: res.statusCode }));
  ws.once('message', (m) => resolve({ ws, first: JSON.parse(String(m)) }));
  ws.once('error', () => resolve({}));
});
check('没口令连不上', (await open('')).status === 401);
check('口令错连不上', (await open('secret-token-12X')).status === 401);
const c = await open('secret-token-123');
check('口令对能连上，先收到 hello 和已有的时间线', c.first?.channel === 'hello' && c.first.data.entries.length === 2 && c.first.data.character.name === '艾薇');
check('服务端记着连上了一个', server.connected === 1);

// ---- 发话、确认 ----
const ws = c.ws!;
const got: { channel: string; data: any }[] = [];
ws.on('message', (m) => got.push(JSON.parse(String(m))));
ws.send(JSON.stringify({ type: 'say', text: '  帮我放首歌  ' }));
ws.send(JSON.stringify({ type: 'say', text: '   ' }));
ws.send('不是 JSON');
ws.send(JSON.stringify({ type: 'confirm', id: 'c9', ok: true }));
ws.send(JSON.stringify({ type: 'confirm', id: 'c10', ok: 'yes' }));
await new Promise((r) => setTimeout(r, 150));
check('手机上的话交给会话：去掉空白、不出声、标记来自手机', said.length === 1 && said[0].text === '帮我放首歌' && said[0].speak === false && said[0].via === 'phone', JSON.stringify(said));
check('空话和坏消息被忽略', said.length === 1);
check('确认按钮转给会话（ok 只认 true）', confirms.length === 2 && confirms[0].ok === true && confirms[1].ok === false, JSON.stringify(confirms));

// ---- 转发 ----
server.forward('entry', { id: 'a2.0', kind: 'assistant', text: '好，在放了', at: Date.now() });
server.forward('tts-audio', { turn: 1, pcm: new Uint8Array(4) });
server.forward('state', 'speaking');
await new Promise((r) => setTimeout(r, 150));
check('时间线和状态转给手机', got.some((m) => m.channel === 'entry' && m.data.text === '好，在放了') && got.some((m) => m.channel === 'state' && m.data === 'speaking'));
check('声音之类的不转', !got.some((m) => m.channel === 'tts-audio'));

// ---- 猜口令 ----
for (let i = 0; i < 20; i++) await open('wrong' + i);
check('猜错太多次后，同一地址连口令对也先拒掉', (await open('secret-token-123')).status === 401);

ws.close();
await server.stop();
console.log(fails ? `\n${fails} 项失败` : '\n全部通过');
process.exit(fails ? 1 : 0);
