import { createServer, type IncomingMessage, type Server } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import { WebSocketServer, type WebSocket } from 'ws';
import type { AssistantState, Entry } from '../../shared/types';
import { remotePage } from './page';

/** 手机遥控要用到的那部分会话（和电脑上是同一个会话：同一份记忆、同一套工具） */
export interface RemoteSession {
  snapshot(): Entry[];
  readonly state: AssistantState;
  say(text: string, speak: boolean, via: 'phone'): Promise<void> | void;
  confirmReply(id: string, ok: boolean): void;
}

export interface RemoteOptions {
  port?: number;
  host?: string;
  token: string;
  /** 现在的会话（换配置等情况下可能没有） */
  session: () => RemoteSession | undefined;
  /** 现在是哪个角色（名字显示在手机页面顶上） */
  character: () => { id: string; name: string };
  log?: (level: 'info' | 'warn', text: string) => void;
}

/** 转给手机的事件（其余的——声音、口型、窗口布局——手机用不上） */
const FORWARD = new Set(['entry', 'entry-remove', 'state', 'activity', 'character', 'confirm-close', 'error', 'clear']);
const MAX_TEXT = 2000;
/** 同一个地址连续认证失败这么多次就先拒掉一阵（防止在局域网里猜口令） */
const MAX_FAILS = 20;
const FAIL_WINDOW_MS = 10 * 60_000;

export const newToken = () => randomBytes(18).toString('base64url');

function sameToken(a: string, b: string) {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** 这台电脑在局域网里的 IPv4 地址（手机连同一个 Wi-Fi 时用） */
export function lanAddresses(): string[] {
  const out: string[] = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) if (a.family === 'IPv4' && !a.internal) out.push(a.address);
  }
  // 常见家用网段排前面（192.168 / 10.），虚拟网卡、VPN 的排后面
  return out.sort((a, b) => Number(!/^(192\.168|10)\./.test(a)) - Number(!/^(192\.168|10)\./.test(b)));
}

/**
 * 手机遥控：一个只有一页的网站 + WebSocket。手机打开链接（带口令）就能打字和她聊，
 * 她能照常操作电脑；电脑上的对话、手机上的对话是同一条时间线。
 */
export class RemoteServer {
  private http?: Server;
  private wss?: WebSocketServer;
  private clients = new Set<WebSocket>();
  private fails = new Map<string, { n: number; since: number }>();

  constructor(private o: RemoteOptions) {}

  get port() { const a = this.http?.address(); return typeof a === 'object' && a ? a.port : this.o.port ?? 8787; }

  /** 手机上打开的地址（每个局域网地址一个） */
  urls(): string[] {
    const host = this.o.host ?? '0.0.0.0';
    const hosts = host === '0.0.0.0' ? lanAddresses() : [host];
    return (hosts.length ? hosts : ['127.0.0.1']).map((h) => `http://${h}:${this.port}/?t=${this.o.token}`);
  }

  get connected() { return this.clients.size; }

  async start(): Promise<void> {
    const http = this.http = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://x');
      if (url.pathname === '/' || url.pathname === '/index.html') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer' });
        res.end(remotePage());
        return;
      }
      if (url.pathname === '/manifest.json') {
        res.writeHead(200, { 'content-type': 'application/manifest+json' });
        res.end(JSON.stringify({ name: this.o.character().name, short_name: this.o.character().name, display: 'standalone', background_color: '#070b14', theme_color: '#070b14', start_url: '/' }));
        return;
      }
      res.writeHead(404); res.end();
    });
    const wss = this.wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
    http.on('upgrade', (req, socket, head) => {
      if (!this.authorized(req)) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); socket.destroy(); return; }
      wss.handleUpgrade(req, socket, head, (ws) => this.onClient(ws, req));
    });
    await new Promise<void>((resolve, reject) => {
      http.once('error', reject);
      http.listen(this.o.port ?? 8787, this.o.host ?? '0.0.0.0', () => { http.off('error', reject); resolve(); });
    });
  }

  private authorized(req: IncomingMessage): boolean {
    const ip = req.socket.remoteAddress ?? '?', now = Date.now();
    const f = this.fails.get(ip);
    if (f && now - f.since > FAIL_WINDOW_MS) this.fails.delete(ip);
    if ((this.fails.get(ip)?.n ?? 0) >= MAX_FAILS) return false;
    const t = new URL(req.url ?? '/', 'http://x').searchParams.get('t') ?? '';
    if (t && sameToken(t, this.o.token)) return true;
    const cur = this.fails.get(ip) ?? { n: 0, since: now };
    cur.n++; this.fails.set(ip, cur);
    if (cur.n === MAX_FAILS) this.o.log?.('warn', `手机遥控：${ip} 口令错了太多次，先拒绝它 10 分钟`);
    return false;
  }

  private onClient(ws: WebSocket, req: IncomingMessage) {
    this.clients.add(ws);
    this.o.log?.('info', `手机遥控：${req.socket.remoteAddress} 连上了`);
    const s = this.o.session();
    this.send(ws, 'hello', { character: this.o.character(), state: s?.state ?? 'idle', entries: (s?.snapshot() ?? []).slice(-200), ready: !!s });
    ws.on('message', (raw) => {
      let m: { type?: string; text?: unknown; id?: unknown; ok?: unknown };
      try { m = JSON.parse(String(raw)); } catch { return; }
      const sess = this.o.session();
      if (!sess) { this.send(ws, 'error', '助手还没准备好（看看电脑上的配置）'); return; }
      if (m.type === 'say' && typeof m.text === 'string' && m.text.trim()) {
        void Promise.resolve(sess.say(m.text.trim().slice(0, MAX_TEXT), false, 'phone')).catch((e) => this.send(ws, 'error', (e as Error).message));
      } else if (m.type === 'confirm' && typeof m.id === 'string') {
        sess.confirmReply(m.id, m.ok === true);
      } else if (m.type === 'ping') this.send(ws, 'pong');
    });
    ws.on('close', () => this.clients.delete(ws));
    ws.on('error', () => this.clients.delete(ws));
  }

  private send(ws: WebSocket, channel: string, data?: unknown) {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ channel, data }));
  }

  /** 会话发给界面的事件，挑手机用得上的转过去 */
  forward(channel: string, data?: unknown) {
    if (!this.clients.size || !FORWARD.has(channel)) return;
    const msg = JSON.stringify({ channel, data });
    for (const ws of this.clients) if (ws.readyState === ws.OPEN) ws.send(msg);
  }

  async stop() {
    for (const ws of this.clients) ws.terminate();
    this.clients.clear();
    this.wss?.close();
    await new Promise<void>((r) => (this.http ? this.http.close(() => r()) : r()));
  }
}
