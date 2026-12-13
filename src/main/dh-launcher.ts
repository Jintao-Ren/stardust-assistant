import { spawn, type ChildProcess } from 'node:child_process';
import net from 'node:net';
import type { DhStatus } from '../shared/types';

/**
 * 应用自己把真人数字人服务拉起来：跑配置里的 digitalHuman.launch（一般是 ssh 端口转发 + 在显卡机上跑 start-wen.sh）。
 * 那条命令要一直开着（端口转发靠它），应用退出时一起结束。显卡机重启过、隧道断了，点一下“连接”就重新来。
 */
export class DhLauncher {
  private child?: ChildProcess;
  private status: DhStatus = { state: 'off', canLaunch: true };
  private lastLines: string[] = [];

  constructor(private command: string, private url: string, private onStatus: (s: DhStatus) => void, private log: (level: 'info' | 'warn', text: string) => void) {}

  get current(): DhStatus { return this.status; }

  private set(s: Omit<DhStatus, 'canLaunch'>) {
    this.status = { ...s, canLaunch: true };
    this.onStatus(this.status);
  }

  /** 端口已经通（别的地方开了隧道、或者服务就在本机）：不用再拉 */
  private portOpen(): Promise<boolean> {
    const u = new URL(this.url.replace(/^ws/, 'http'));
    return new Promise((resolve) => {
      const s = net.connect({ host: u.hostname, port: Number(u.port || 80) });
      const done = (ok: boolean) => { s.destroy(); resolve(ok); };
      s.setTimeout(800, () => done(false));
      s.once('connect', () => done(true));
      s.once('error', () => done(false));
    });
  }

  /** 没在跑就拉起来；force：已经在跑也重来一遍（点了“连接”说明现在连不上） */
  async start(force = false) {
    if (this.child && !force) return;
    if (!force && await this.portOpen()) return;
    await this.stop();
    this.lastLines = [];
    this.set({ state: 'starting', detail: '正在连显卡机…' });
    this.log('info', '启动真人数字人服务');
    const child = spawn(this.command, { shell: true, stdio: ['ignore', 'pipe', 'pipe'] });
    this.child = child;
    const onLine = (raw: string) => {
      // WSL 从 Windows 那边转出来的字常夹着 \0（UTF-16 的残留）
      const line = raw.replace(/\0/g, '').trim();
      if (!line || this.child !== child) return;
      this.lastLines = [...this.lastLines.slice(-4), line];
      if (/server listening|数字人服务在 ws/.test(line)) { if (this.status.state !== 'running') { this.set({ state: 'running' }); this.log('info', '真人数字人服务起来了'); } }
      else if (/正在启动数字人服务/.test(line)) this.set({ state: 'starting', detail: '显卡机上正在加载（约一分钟）…' });
    };
    let buf = '';
    const feed = (d: Buffer) => { buf += d.toString('utf8'); const lines = buf.split(/\r?\n/); buf = lines.pop() ?? ''; lines.forEach(onLine); };
    child.stdout?.on('data', feed);
    child.stderr?.on('data', feed);
    child.on('exit', (code) => {
      if (this.child !== child) return;
      this.child = undefined;
      const wasUp = this.status.state === 'running';
      const why = this.lastLines.filter((l) => !/^\d\d:\d\d:\d\d /.test(l) || /Error|错误/.test(l)).at(-1) ?? `退出码 ${code}`;
      const said = friendly(why);
      this.set({ state: 'failed', detail: said === why.slice(0, 80) && wasUp ? '显卡机上的服务停了' : said });
      this.log('warn', `真人数字人服务断了：${why}`);
    });
  }

  stop(): Promise<void> {
    const c = this.child;
    this.child = undefined;
    if (!c || c.exitCode !== null) return Promise.resolve();
    return new Promise((resolve) => {
      const t = setTimeout(() => { c.kill('SIGKILL'); resolve(); }, 2000);
      c.once('exit', () => { clearTimeout(t); resolve(); });
      c.kill('SIGTERM');
    });
  }
}

/** ssh 的报错翻成人话 */
function friendly(line: string): string {
  if (/timed out|No route|Network is unreachable|Host is down/i.test(line)) return '连不上显卡机，看看它开机了没有、在不在同一个网络';
  if (/Connection refused/i.test(line)) return '显卡机开着，但 SSH 没开';
  if (/Permission denied/i.test(line)) return '显卡机拒绝登录（SSH 密钥不对）';
  if (/Address already in use|forwarding failed|local forwarding|cannot listen to port/i.test(line)) return '本机 8020 端口被别的程序占了';
  if (/Connection reset|Broken pipe|closed by remote/i.test(line)) return '和显卡机的连接断了';
  return line.slice(0, 80);
}
