import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';

export interface BridgeOptions {
  /** dsh 可执行文件（node_modules/.bin/dsh） */
  dshBin: string;
  /** dsh/ivy-bridge/index.js 的绝对路径 */
  pluginPath: string;
  /** DSH_HOME：配置、会话持久化目录 */
  home: string;
  apiKey: string;
  /** 系统提示（人设） */
  persona: string;
  model?: string;
  /** 推理强度，语音默认 off */
  effort?: string;
  maxTokens?: number;
  /** 要关掉的 sdk-minimal 行（默认去掉 bash、会话标题、会话日志） */
  disable?: string[];
  /** 固定的会话 id：重启后接着上次的聊天记录（存在 home 里）；不给就每次启动开新会话 */
  sessionId?: string;
  /** 联网查询：web_search / web_fetch（DeepSeek Search 与 Fetch API，用同一个 DeepSeek 密钥），默认开 */
  web?: boolean;
  /** 空闲压缩：一轮结束后多久没人说话、上下文过了多少 token 才压（测试里调小） */
  idleCompact?: { ms: number; minTokens: number };
  /** DSH 会话里发生的事（请求、回复耗时与用量、工具、重试、回合结束），给日志 */
  onLog?: (e: { level: 'error' | 'warn' | 'info' | 'debug'; text: string; detail?: string }) => void;
}

export interface BridgeTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export type TurnEvent =
  | { delta: string }
  | { toolCall: { id: string; name: string; args: unknown } }
  /** DSH 自己执行的工具（自带工具、MCP）要执行了，先问艾薇；用 approvalResult 回答 */
  | { approval: { id: string; name: string; args: unknown } }
  | { error: string };

const DEFAULT_DISABLE = ['session-log-deepseek', 'session-title', 'session-title-llm', 'persistent-bash', 'terminal-bash'];
const START_TIMEOUT_MS = 30_000;
/**
 * 会话压缩。DSH 的自动压缩发生在回合里、模型请求之前：一次摘要要等 8～10 秒，用户说完话只能干等（带工具的回合每一步都要等）。
 * 以前阈值压得很低（2.4 万），几乎隔几轮就压一次；摘要又常被 1500 的输出上限截断而失败，失败了下一轮再试，结果每句话都多等 9 秒。
 * 现在平时由空闲压缩负责（没人说话 IDLE_COMPACT_MS 后、上下文过了 IDLE_COMPACT_TOKENS 才压，有人开口立刻让路）；
 * 回合里的自动压缩只作兜底：到 15 万 token 才触发。上下文长了有缓存命中，首字照样 0.5 秒左右，主要是贵一点。
 * 摘要上限 4000：带着上次的摘要一起重写，1500 不够。
 */
const COMPACTION = { thresholdRatio: 0.15, retainTokens: 12000, maxTokens: 4000 };
const IDLE_COMPACT_MS = 120_000;
const IDLE_COMPACT_TOKENS = 60_000;
/**
 * DeepSeek 请求失败快速放弃：默认最多重试 5 次、退避到 10 秒，服务繁忙（503）时一句话要卡 17 秒以上才报错。
 * 语音等不起：只快速重试一次，再失败就结束这一轮，交给会话改用备用大脑（豆包）。
 * 流卡住 20 秒没有新内容也算失败（默认 48 小时，等于永远不超时）。其余照抄 sdk-minimal 的设置。
 */
const LLM_PATCH = `
- id: llm-deepseek
  config:
    apiKeyEnv: DEEPSEEK_API_KEY
    defaultContextWindow: 1000000
    streamIdleTimeoutMs: 20000
    retryPolicy:
      mode: normal
      maxRetries: 1
      backoff:
        initialDelayMs: 300
        maxDelayMs: 300
        jitterRatio: 0.1
`;
/**
 * 联网查询：DeepSeek 的 Search API（一次请求约 0.35 s，结果带摘要，天气这类问题摘要里就有答案）和 Fetch API（约 0.25 s，返回网页正文 Markdown）。
 * 语音回答用不了太多来源：每次最多 5 条、一次最多 2 个查询；网页正文截到 2 万字，免得一页撑大上下文。
 */
const WEB_PATCH = `
    - id: ivy-web
      name: '@deepseek-ai/dsh-web'
      config:
        searchProvider: deepseek-search-api
        fetchProvider: deepseek-fetch-api
    - id: ivy-web-deepseek-api
      name: '@deepseek-ai/dsh-web-deepseek-api'
      config:
        count: 5
    - id: ivy-tool-web
      name: '@deepseek-ai/dsh-tool-web'
      config:
        searchMaxResults: 5
        searchMaxQueries: 2
        searchTimeoutMs: 15000
        fetchTimeoutMs: 15000
        fetchMaxOutputChars: 20000
`;

/**
 * 艾薇与 DeepSeek Harness 之间的桥：派生 dsh 子进程（加载 ivy-bridge 插件），
 * 通过本机 TCP 收发流式文本、代理工具调用与取消。
 */
export class DshBridge {
  private child?: ChildProcess;
  private sock?: net.Socket;
  private starting?: Promise<void>;
  private tools: BridgeTool[] = [];
  private listeners = new Set<(m: any) => void>();
  private sessionId: string;
  private activeSid: string;
  /** 上一轮被取消、还在等 turn-end：新一轮要等它落地，避免串线 */
  private draining?: Promise<void>;
  /** 正在进行的那一轮；取消只针对它，旧一轮迟到的清理不能误伤新一轮 */
  private current?: symbol;
  /** 一轮结束后等着没人说话再压缩历史 */
  private idleTimer?: NodeJS.Timeout;

  constructor(private opts: BridgeOptions) {
    this.sessionId = opts.sessionId ?? `ivy-${Date.now()}`;
    this.activeSid = this.sessionId;
  }

  /** 预热：启动 dsh 并建立连接（重复调用无副作用；进程退出后会重新拉起） */
  start(): Promise<void> {
    if (this.sock && !this.sock.destroyed) return Promise.resolve();
    this.starting ??= this.launch().finally(() => { this.starting = undefined; });
    return this.starting;
  }

  setTools(tools: BridgeTool[]) {
    this.tools = tools;
    this.write({ type: 'tools', tools });
  }

  private write(o: unknown) {
    if (this.sock && !this.sock.destroyed) this.sock.write(JSON.stringify(o) + '\n');
  }

  private async launch() {
    const o = this.opts;
    mkdirSync(o.home, { recursive: true });
    const patch = path.join(o.home, 'ivy.patch.yml');
    const rows = (o.disable ?? DEFAULT_DISABLE).map((id) => `\n- id: ${id}\n  disabled: true\n`).join('');
    const compaction = `\n- id: compaction-basic\n  config:\n${Object.entries(COMPACTION).map(([k, v]) => `    ${k}: ${v}\n`).join('')}`;
    writeFileSync(patch, `- insert:\n    - id: ivy-bridge\n      name: '${o.pluginPath}'\n${o.web === false ? '' : WEB_PATCH}${rows}${compaction}${LLM_PATCH}`);
    // DSH 按工作目录分组存会话：固定在 home 里，不随启动位置（开发目录、打包后的应用）变化，否则重启后找不到存档
    const cwd = path.join(o.home, 'workspace');
    mkdirSync(cwd, { recursive: true });
    const child = spawn(o.dshBin, ['--profile', 'sdk-minimal', '--patch', patch], {
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        DSH_HOME: o.home,
        DEEPSEEK_API_KEY: o.apiKey,
        DSH_SYSTEM_PROMPT: o.persona,
        IVY_MODEL: o.model ?? 'deepseek-v4-flash',
        IVY_EFFORT: o.effort ?? 'off',
        IVY_MAX_TOKENS: String(o.maxTokens ?? 400),
      },
    });
    this.child = child;
    child.stdout?.resume(); // stdout 是 SDK 协议通道，不用但必须排空
    let tail = '';
    const port = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`DSH 启动超时\n${tail}`)), START_TIMEOUT_MS);
      child.stderr?.on('data', (d: Buffer) => {
        tail = (tail + d).slice(-1500);
        for (const line of d.toString().split('\n')) if (line.startsWith('[ivy-bridge]')) console.log(line);
        const m = /IVY_BRIDGE_PORT=(\d+)/.exec(d.toString());
        if (m) { clearTimeout(timer); resolve(+m[1]); }
      });
      child.once('error', (e) => { clearTimeout(timer); reject(e); });
      child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`DSH 退出（${code}）\n${tail}`)); });
    }).catch((e) => { child.kill(); this.child = undefined; throw e; });
    child.once('exit', () => {
      if (this.child === child) this.child = undefined;
      this.emit({ type: 'exit' });
    });

    const sock = net.connect(port, '127.0.0.1');
    await new Promise<void>((res, rej) => { sock.once('connect', res); sock.once('error', rej); });
    this.sock = sock;
    let buf = '';
    sock.on('data', (d) => {
      buf += d;
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (!line) continue;
        let m: any;
        try { m = JSON.parse(line); } catch { continue; /* 忽略坏行 */ }
        if (m.type === 'log') this.opts.onLog?.(m); else this.emit(m);
      }
    });
    sock.on('close', () => { if (this.sock === sock) this.sock = undefined; this.emit({ type: 'exit' }); });
    sock.on('error', () => {});
    if (this.tools.length) this.write({ type: 'tools', tools: this.tools });
  }

  private emit(m: any) { for (const l of [...this.listeners]) l(m); }

  /** 发一句话（context 是本轮动态上下文：记忆、情绪、时间等），流式产出文本增量与工具调用，直到这一轮结束或被取消 */
  async *turn(text: string, signal: AbortSignal, context = ''): AsyncGenerator<TurnEvent> {
    const sid = this.sessionId;
    clearTimeout(this.idleTimer);
    await this.draining;
    await this.start();
    if (signal.aborted) return;
    const tok = Symbol('turn');
    this.current = tok;
    this.activeSid = sid;

    const queue: any[] = [];
    let wake: (() => void) | undefined;
    const listener = (m: any) => {
      if (m.type === 'exit' || m.sessionId === undefined || m.sessionId === sid) { queue.push(m); wake?.(); }
    };
    const onAbort = () => wake?.();
    signal.addEventListener('abort', onAbort);
    this.listeners.add(listener);
    let finished = false;
    try {
      this.write({ type: 'context', text: context });
      this.write({ type: 'prompt', sessionId: sid, text });
      while (!signal.aborted) {
        const m = queue.shift();
        if (!m) { await new Promise<void>((r) => { wake = r; if (queue.length || signal.aborted) r(); }); continue; }
        if (m.type === 'delta') yield { delta: m.text };
        else if (m.type === 'tool-call') yield { toolCall: { id: m.id, name: m.name, args: m.args } };
        else if (m.type === 'approval') yield { approval: { id: m.id, name: m.name, args: m.args } };
        else if (m.type === 'error') yield { error: m.message };
        else if (m.type === 'exit') { yield { error: 'DSH 进程已退出' }; finished = true; return; }
        else if (m.type === 'turn-end') {
          finished = true;
          this.scheduleIdleCompact(sid);
          if (m.reason && m.reason !== 'completed' && m.reason !== 'aborted') yield { error: `回合异常结束：${m.reason}` };
          return;
        }
      }
    } finally {
      signal.removeEventListener('abort', onAbort);
      this.listeners.delete(listener);
      if (!finished && this.current === tok) this.cancel(); // 已经被取消过（或已有新一轮）就别再取消，否则会取消掉新一轮
      if (this.current === tok) this.current = undefined;
    }
  }

  private scheduleIdleCompact(sessionId: string) {
    clearTimeout(this.idleTimer);
    const { ms, minTokens } = this.opts.idleCompact ?? { ms: IDLE_COMPACT_MS, minTokens: IDLE_COMPACT_TOKENS };
    this.idleTimer = setTimeout(() => this.write({ type: 'compact', sessionId, minTokens }), ms);
    this.idleTimer.unref?.();
  }

  /** 回答 DSH 的审批：允许就由 DSH 执行，不允许把 reason 告诉模型（DSH 那边已放弃的审批，迟到的回答会被忽略） */
  approvalResult(id: string, allow: boolean, reason?: string) { this.write({ type: 'approval-result', id, allow, reason }); }

  /** 把代理工具的执行结果交还给 DSH */
  toolResult(id: string, ok: boolean, text: string) { this.write({ type: 'tool-result', id, ok, text }); }

  /**
   * 取消当前回合；下一轮会先等旧回合真正落地（收到它的 turn-end，最多 5 秒），否则旧回合迟到的 turn-end 会被新一轮当成自己的结束，
   * 新一轮的回答就丢了（工具还在执行时取消，落地常常要几百毫秒以上）
   */
  cancel() {
    if (!this.sock || this.sock.destroyed || !this.current) return;
    this.current = undefined;
    const sid = this.activeSid, t0 = Date.now();
    this.write({ type: 'cancel', sessionId: sid });
    this.draining = new Promise<void>((resolve) => {
      const done = (why: string) => {
        clearTimeout(timer); this.listeners.delete(l); this.draining = undefined;
        if (process.env.E2E_TRACE || Date.now() - t0 > 1000) console.log(`[dsh] 取消落地：${why}（${Date.now() - t0}ms）`);
        resolve();
      };
      const l = (m: any) => { if ((m.type === 'turn-end' && (m.sessionId === undefined || m.sessionId === sid)) || m.type === 'exit') done(m.type); };
      const timer = setTimeout(() => done('超时'), 5000);
      this.listeners.add(l);
    });
  }

  close() {
    clearTimeout(this.idleTimer);
    this.sock?.destroy();
    this.sock = undefined;
    const c = this.child;
    this.child = undefined;
    if (c) {
      c.stdin?.end();
      c.kill('SIGTERM'); // 立刻通知退出；进程若在忙（比如工具执行中）就补一刀，避免留下孤儿进程
      setTimeout(() => c.kill('SIGKILL'), 1500).unref();
    }
  }
}
