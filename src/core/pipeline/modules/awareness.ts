import { createHash } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ActivityTracker, isSensitive, type Sample } from '../../awareness/activity';
import { imageDescriber, visionConfig, type DescribeImage } from '../../awareness/vision';
import { Notice, platform, type DesktopAccess, type DesktopControl, type WindowLook } from '../../platform';
import { DOC_EXT, extractDocument } from '../../reading/documents';
import type { OcrLine } from '../../reading/text';
import type { Tool } from '../../tools';
import type { SessionHost, SessionModule } from '../host';

/** 选中的字、剪贴板，给模型的最多这么长 */
const TEXT_LIMIT = 3500;
/** 窗口里读到的字、窗口对应文件的全文：最多这么长（一份简历、几页文档能放下，讨论时要的是原文） */
const WINDOW_TEXT_LIMIT = 12000;
/** 窗口里读到这么多字就够了，不再截图（截图再给看图模型看要多等一两秒）；问的是样子、排版时照样截 */
const ENOUGH_TEXT = 300;
const VISUAL = /(排版|版式|版面|格式|样式|样子|好看|难看|美观|布局|对齐|字体|字号|颜色|配色|图片|图表|照片|头像|截图|图里|图上|长什么样|看起来)/;
/** 一起看：这么久没说话就自动结束 */
const WATCH_IDLE_MS = 15 * 60_000;
/** 窗口内容和上次看的一样：这么久之内直接说“没变”，不重看 */
const SAME_MS = 10 * 60_000;
/** 一起看时多久读一次窗口里的字（只读字、不截图），用来知道他改没改 */
const WATCH_POLL_MS = 4000;
/** 用户说不用看了：代码里直接结束（模型常常只应一声、忘了调用工具） */
export const STOP_WATCH = /(不用(再)?看了|别看了|不看了|不用盯|别盯|不用帮我看|先(看)?到这|就这样吧|就先这样|今天就到这|改完了|写完了)/;

export interface AwarenessDeps {
  desktop?: DesktopControl;
  /** 看截图（不给就按配置找能看图的模型；没有就只用文字识别） */
  describe?: DescribeImage;
  ocr?: (pngs: string[]) => Promise<OcrLine[][]>;
  /** 她自己的进程（她的窗口不算用户眼前的窗口） */
  selfPid?: number;
  /** 一起看多久没说话就结束（测试用） */
  watchIdleMs?: number;
  /** 一起看时多久读一次窗口里的字（测试用） */
  watchPollMs?: number;
}

const LOOK_TAIL = '\n（这是你刚才亲眼看的。回答时自然说“我看到……”，抓住用户问的重点，别念网址和整段原文；讨论他写的东西时具体到哪一句、怎么改，一次说一两处要紧的；看不清的地方就直说。）';

/** 用户提到了电脑上的东西：这一轮才把“在干嘛”给她 */
export const MENTIONS_DESKTOP = /(电脑|桌面|屏幕|屏上|窗口|界面|网页|页面|网站|浏览器|标签页|应用|软件|程序|打开的|开着的|在干嘛|在干什么|在做什么|在看|在用|在写|刚才看|刚才用|刚刚看|刚刚用|待了多久|看了多久|用了多久|Mac|mac)/;

/** 窗口的指纹：同一个窗口、标题和字都没变就一样 */
const fingerprint = (w: WindowLook) => createHash('sha1').update(`${w.pid}|${w.windowId}|${w.title ?? ''}|${w.selection ?? ''}|${w.text ?? ''}`).digest('hex');

const cut = (s: string, n = TEXT_LIMIT) => (s.length > n ? `${s.slice(0, n)}…（后面还有，没给全）` : s);

/**
 * 桌面感知：
 * - 开着“桌面感知”时，每隔几秒看一眼最前面的窗口，记下用户在用什么、看什么网站（只在内存里，最近半小时）；
 *   只在用户这句话提到电脑、窗口、网页这些时才作为背景给她（平时多半只是语音聊天，和电脑无关）；开会、全屏时她不主动开口。
 * - 用户说“这个是什么意思”“帮我看看屏幕上这个报错”时，她用 look_at_screen 去看：选中的文字、窗口里的字、截图（能看图的模型看，或本机文字识别）。
 *   这是用户当场要求的，不受开关限制。
 * - 一起看（watch_screen）：用户说“看着我写”“陪我一起改简历”后，接下来他说到屏幕上的东西都可以看，不用每句都说“这个”；
 *   他说“不用看了”或 15 分钟没说话就结束。界面上显示她在看（link 的 watching 事件）。也不受开关限制，是用户当场要的。
 * - 看的时候文字优先：窗口里读得到的字、窗口对应文件的全文是原文；字够了就不截图（问排版、样子时照样截）；内容没变就不重看。
 */
export class AwarenessModule implements SessionModule {
  readonly tracker = new ActivityTracker();
  private timer?: ReturnType<typeof setInterval>;
  private polling = false;
  private lastTitle = '';
  private lastUrl?: string;
  private lastPrivate?: boolean;
  private warned = '';
  private disposed = false;
  private readonly desktop?: DesktopControl;
  private readonly describe?: DescribeImage;
  private readonly ocr?: (pngs: string[]) => Promise<OcrLine[][]>;
  private readonly selfPid: number;
  private readonly watchIdleMs: number;
  /** 正在一起看：从什么时候开始、上次用户说话的时间、上次看到的是哪个窗口 */
  private watch?: { since: number; lastAt: number; where?: string };
  private watchTimer?: ReturnType<typeof setTimeout>;
  private watchPoll?: ReturnType<typeof setInterval>;
  private readonly watchPollMs: number;
  /** 一起看时最近读到的窗口（指纹），和她上次看的比，知道他改没改 */
  private watchNow?: string;
  private lookedAt?: string;
  /** 看屏幕的权限（每次进入对话、每次看都重新查；以前没看成不代表现在不行） */
  private access?: DesktopAccess;
  /** 上次看到的窗口内容（只记摘要，用来判断没变） */
  private lastSeen?: { key: string; at: number };

  constructor(private host: SessionHost, deps: AwarenessDeps = {}) {
    const p = deps.desktop ? undefined : platform();
    this.desktop = deps.desktop ?? p?.desktop;
    const vc = visionConfig(host.cfg);
    this.describe = deps.describe ?? (vc ? imageDescriber(vc) : undefined);
    this.ocr = deps.ocr ?? p?.ocr;
    this.selfPid = deps.selfPid ?? process.pid;
    this.watchIdleMs = deps.watchIdleMs ?? WATCH_IDLE_MS;
    this.watchPollMs = deps.watchPollMs ?? WATCH_POLL_MS;
    if (!this.desktop) return;
    host.switches.onChange((k, on) => { if (k === 'awareness') on ? this.startPolling() : this.stopPolling(); });
    if (host.switches.get('awareness')) this.startPolling();
  }

  tools(): Tool[] { return this.desktop ? [this.lookTool(this.desktop), this.watchTool(this.desktop)] : []; }

  /** 正在和用户一起看屏幕 */
  get watching() { return !!this.watch; }

  /** 一起看时，用户这句话不带“这个”也可以看屏幕（是他让她看着的） */
  allowTool(name: string) { return name === 'look_at_screen' && this.watching; }

  status() {
    const parts: string[] = [];
    if (this.access) {
      const a = this.access;
      parts.push(a.accessibility && a.screen ? '看屏幕的权限刚查过都有（辅助功能、录屏），能看他的屏幕；以前没看成的事已经过去了'
        : `看屏幕的权限刚查过：${a.accessibility ? '有' : '没有'}辅助功能（读字）、${a.screen ? '有' : '没有'}录屏（截图）`);
    }
    if (this.watch) parts.push(`你正在和用户一起看他的屏幕（${Math.max(1, Math.round((Date.now() - this.watch.since) / 60_000))} 分钟了），他说“不用看了”就结束`);
    return parts.length ? parts.join('；') : undefined;
  }

  /** 查一下看屏幕的权限（轻量，不读内容） */
  async checkAccess() {
    if (!this.desktop) return;
    try { this.access = (await this.desktop.front(this.selfPid)).access; } catch { /* 查不到就不说 */ }
  }

  /** 开会、全屏时不主动开口 */
  quiet() { return this.host.switches.get('awareness') ? !!this.tracker.busyReason() : false; }

  /** 只在用户这句话提到电脑、屏幕、窗口、网页这些时才给（平时只是语音聊天，和电脑上的东西无关）；她自己发起的轮次不给 */
  context() {
    const parts: string[] = [];
    if (this.watch && this.host.turnText && STOP_WATCH.test(this.host.turnText)) {
      this.stopWatch();
      parts.push('【一起看屏幕】用户说不用看了，你已经不再看他的屏幕（不用再调用 watch_screen），应一声就行。');
    } else if (this.watch && this.host.turnText) {
      this.touch(); // 用户又说话了：一起看接着算
      const changed = this.watchNow !== undefined && this.watchNow !== this.lookedAt;
      const fresh = this.watchNow !== undefined && this.watchNow === this.lookedAt;
      parts.push(`【一起看屏幕】用户让你看着他的屏幕一起弄${this.watch.where ? `（上次看到的是${this.watch.where}）` : ''}。` +
        (changed ? '他的屏幕在你上次看过之后变了（改了字或换了窗口）：这句话只要和屏幕上的东西有关（写得怎么样、怎么改、这里、那段、第几条），一定先调用 look_at_screen 看最新的再答，别凭记忆说。'
          : fresh ? '他的屏幕和你上次看的一样，没改过：按你上次看到的原文回答，不用再看。'
          : '他这句话只要和屏幕上的东西有关（写得怎么样、怎么改、这里、那段、第几条），先调用 look_at_screen 看最新的再答。') +
        '回答具体到原文的哪一句；纯闲聊、和屏幕无关就不用看。他说“不用看了”就调用 watch_screen 结束。');
    }
    if (this.host.switches.get('awareness') && MENTIONS_DESKTOP.test(this.host.turnText)) {
      const d = this.tracker.describe();
      if (d) parts.push(`【用户在电脑上干嘛（桌面感知，观察到的事实）】${d}用户这句话提到了电脑上的事，需要时用上；别据此猜他的心情、工作状态。要看窗口里的具体内容用 look_at_screen。`);
    }
    return parts.length ? parts.join('\n') : undefined;
  }

  /** 界面可能刚重载过（换了窗口模式）：再告诉它一次在看 */
  onConversationStart() {
    if (this.watch) this.host.link?.emit('watching', true);
    void this.checkAccess();
  }

  /** 换角色：不再看（新角色不知道刚才在一起看） */
  onReset() { this.stopWatch(); }

  dispose() { this.disposed = true; this.stopPolling(); this.stopWatch(); }

  // ---------- 一起看 ----------

  startWatch(now = Date.now()) {
    if (!this.watch) {
      this.watch = { since: now, lastAt: now };
      this.lastSeen = undefined; this.watchNow = undefined; this.lookedAt = undefined;
      this.host.link?.emit('watching', true);
      if (this.desktop && this.watchPollMs > 0) {
        this.watchPoll = setInterval(() => void this.peek(), this.watchPollMs);
        this.watchPoll.unref?.();
      }
    }
    this.touch(now);
  }

  stopWatch() {
    clearTimeout(this.watchTimer); this.watchTimer = undefined;
    clearInterval(this.watchPoll); this.watchPoll = undefined;
    if (!this.watch) return;
    this.watch = undefined;
    this.host.link?.emit('watching', false);
  }

  /** 一起看时读一眼窗口里的字（不截图、不给模型），记下指纹：他改没改 */
  private peeking = false;
  async peek() {
    if (!this.desktop || !this.watch || this.peeking) return;
    this.peeking = true;
    try {
      const { win } = await this.desktop.look(this.selfPid, { textLimit: WINDOW_TEXT_LIMIT });
      if (this.watch) this.watchNow = win && !isSensitive(win) ? fingerprint(win) : 'none';
    } catch { /* 读不到就算了，下次再读 */ } finally { this.peeking = false; }
  }

  /** 用户说话了：重新计时（没说话一阵就自动结束） */
  private touch(now = Date.now()) {
    if (!this.watch || this.disposed) return;
    this.watch.lastAt = now;
    clearTimeout(this.watchTimer);
    this.watchTimer = setTimeout(() => this.stopWatch(), this.watchIdleMs);
    this.watchTimer.unref?.();
  }

  // ---------- 定时看一眼 ----------

  private startPolling() {
    if (this.timer || !this.desktop || this.disposed) return;
    const ms = this.host.cfg.awareness?.pollMs ?? 5000;
    this.timer = setInterval(() => void this.poll(), ms);
    this.timer.unref?.();
    void this.poll();
  }

  private stopPolling() {
    clearInterval(this.timer);
    this.timer = undefined;
    this.tracker.clear();
    this.lastTitle = ''; this.lastUrl = undefined;
  }

  /** 看一眼（测试里直接调） */
  async poll(now = Date.now()) {
    if (this.polling || !this.desktop || !this.host.switches.get('awareness')) return;
    this.polling = true;
    try {
      const { win, access } = await this.desktop.front(this.selfPid);
      if (!access.accessibility && this.warned !== 'ax') { this.warned = 'ax'; console.log('[awareness] 没有辅助功能权限，只知道应用名，读不到窗口标题'); }
      if (!win) return;
      const s: Sample = { app: win.app, bundle: win.bundle, title: win.title, fullscreen: win.fullscreen };
      // 浏览器：标题或应用变了才去问网址（AppleScript 比较慢，也免得一直打扰浏览器）
      if (this.desktop.browserTab && win.bundle && !isSensitive(win)) {
        const key = `${win.bundle}|${win.title ?? ''}`;
        if (key !== this.lastTitle) {
          this.lastTitle = key;
          const tab = await this.desktop.browserTab(win.bundle).catch(() => undefined);
          this.lastUrl = tab?.url; this.lastPrivate = tab?.private;
        }
        s.url = this.lastUrl; s.private = this.lastPrivate;
      }
      this.tracker.observe(s, now);
    } catch (e) {
      if (this.warned !== 'err') { this.warned = 'err'; console.error('[awareness]', (e as Error).message); }
    } finally { this.polling = false; }
  }

  // ---------- 用户叫她看 ----------

  private lookTool(desktop: DesktopControl): Tool {
    return {
      name: 'look_at_screen',
      description: '看用户电脑屏幕上此刻的东西：最前面的窗口（应用、标题、网页网址）、用户选中的文字、窗口里的文字和截图。' +
        '用户说“这个是什么意思”“帮我看看这个报错”“屏幕上这段怎么翻译”“我选中的这段”“我现在在看的这个网页讲了啥”这类、指着眼前的东西问你时，先调用它看清楚再回答；' +
        '用户问“你能看到我屏幕吗”“现在能看了吗”也直接调用它看一眼再答：能不能看以这次的结果为准，以前没看成（比如当时缺权限）不代表现在不行，别凭记忆说没权限。' +
        '只在用户的话指向屏幕上的东西时用，不要为了聊天自己去看。source：auto=有选中的文字就看选中的，否则看整个窗口（默认）；selection=只看选中的文字；window=看整个窗口（截图）；finder=访达里选中的文件（看完要讲内容再用 read_document）；clipboard=剪贴板里复制的文字（用户说“我复制的”时）。',
      parameters: {
        type: 'object',
        properties: {
          question: { type: 'string', description: '用户想知道什么（用他的原话或概括），看截图时按这个找重点' },
          source: { type: 'string', enum: ['auto', 'selection', 'window', 'finder', 'clipboard'], description: '看哪里，默认 auto' },
        },
        required: ['question'],
      },
      risk: 'safe',
      title: (a) => ({ selection: '看你选中的文字', finder: '看访达里选中的文件', clipboard: '看剪贴板', window: '看屏幕' } as Record<string, string>)[a.source] ?? '看屏幕',
      run: (a, ctx) => this.look(desktop, String(a.question ?? ''), String(a.source ?? 'auto'), ctx.signal),
    };
  }

  private watchTool(desktop: DesktopControl): Tool {
    const mins = Math.round(this.watchIdleMs / 60_000);
    return {
      name: 'watch_screen',
      description: '和用户“一起看”他的屏幕。用户说“看着我写”“帮我看着点”“陪我一起改简历”“你看着我屏幕，我们边看边聊”这类、要你接下来一段时间都看着他在弄的东西时，action=start（会顺便先看一眼，结果和 look_at_screen 一样）；' +
        '开始以后他说到屏幕上的东西，你直接用 look_at_screen 看最新的，不用他每句都说“这个”。用户说“不用看了”“好了，就这样”时 action=stop。只是问一次“这个是什么”用 look_at_screen 就行，不用开始一起看。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['start', 'stop'], description: 'start=开始一起看，stop=不看了' },
          question: { type: 'string', description: '开始时用户想一起弄什么（用他的原话或概括）' },
        },
        required: ['action'],
      },
      risk: 'safe',
      title: (a) => (a.action === 'stop' ? '不再看屏幕' : '开始一起看屏幕'),
      run: async (a, ctx) => {
        if (a.action === 'stop') {
          const was = this.watching;
          this.stopWatch();
          return was ? '不再看他的屏幕了。简短应一声就行。' : '本来就没在看他的屏幕。简短应一声就行。';
        }
        this.startWatch();
        const seen = await this.look(desktop, String(a.question ?? '') || '他现在在弄什么', 'auto', ctx.signal, true);
        return `开始和用户一起看屏幕了：接下来他说到屏幕上的东西你都可以看；他说不用看了、或者 ${mins} 分钟没说话就结束。界面上会显示你在看。先简短说一句你看到他在弄什么。\n${seen}`;
      },
    };
  }

  private async look(desktop: DesktopControl, question: string, source: string, signal: AbortSignal, fresh = false): Promise<string> {
    if (source === 'clipboard') {
      if (!desktop.clipboard) return '这台电脑上读不了剪贴板。';
      const t = (await desktop.clipboard()).trim();
      return t ? `剪贴板里复制的文字：\n${cut(t)}` : '剪贴板里没有文字（可能复制的是图片或文件）。';
    }
    if (source === 'finder') {
      if (!desktop.finderSelection) return '这台电脑上读不了访达的选择。';
      const files = await desktop.finderSelection().catch((e) => { throw new Notice(`读不到访达里选中的文件：${(e as Error).message}（第一次要在弹出的框里允许她控制“访达”）`); });
      return files.length ? `访达里选中了 ${files.length} 个：${files.slice(0, 20).join('、')}${files.length > 20 ? '……' : ''}。要讲内容就用 read_document。` : '访达里没有选中文件。';
    }

    const { win, access } = await desktop.look(this.selfPid, { textLimit: WINDOW_TEXT_LIMIT });
    this.access = access;
    if (!win) return '没看到用户眼前有窗口（可能在桌面上，或者没有打开的窗口）。';
    if (isSensitive(win)) return `用户眼前是「${win.app}」，这是放密码的应用，你不看里面的内容。直接告诉用户这个不方便看。`;
    if (this.watch) { this.watch.where = `「${win.app}」${win.title ? `“${win.title}”` : ''}`; this.touch(); this.lookedAt = this.watchNow = fingerprint(win); }

    const parts: string[] = [];
    let where = `「${win.app}」${win.title ? `，窗口“${win.title}”` : ''}`;
    if (win.document) where += `，对应文件 ${win.document}`;
    if (win.bundle && desktop.browserTab) {
      const tab = await desktop.browserTab(win.bundle).catch(() => undefined);
      if (tab && !tab.private) where += `，网页 ${tab.url}${tab.title && tab.title !== win.title ? `（${tab.title}）` : ''}`;
      else if (tab?.private) where += '（无痕窗口）';
    }
    parts.push(`用户眼前：${where}。`);
    if (!access.accessibility) parts.push('（没有“辅助功能”权限，读不到选中的文字和窗口里的字；可以请用户在 系统设置 → 隐私与安全性 → 辅助功能 里允许她。）');

    if (win.selection && source !== 'window') {
      parts.push(`用户选中的文字：\n${cut(win.selection)}`);
      return parts.join('\n') + LOOK_TAIL;
    }
    if (source === 'selection') parts.push('没读到选中的文字（有些应用不提供），下面是整个窗口。');

    // 文字优先：窗口里读得到的字、窗口对应文件的全文都是原文；字够了就不截图，问的是样子、排版时照样截
    const text = win.text?.trim() ?? '';
    const doc = await this.documentText(win, text);
    const visual = source === 'window' || VISUAL.test(question);
    const textual = !visual && (text.length >= ENOUGH_TEXT || !!doc);
    // 内容没变就不重看：只在靠文字就够的时候判断（只有截图时看不出变没变）
    const key = textual ? createHash('sha1').update(`${win.pid}|${win.windowId}|${win.title}|${text}|${doc ?? ''}`).digest('hex') : undefined;
    if (key && !fresh && this.lastSeen?.key === key && Date.now() - this.lastSeen.at < SAME_MS) {
      const ago = Math.max(1, Math.round((Date.now() - this.lastSeen.at) / 1000));
      return `${parts[0]}\n窗口里的内容和你 ${ago} 秒前看的一样，没有变化：直接按那次看到的原文回答，不用再看。`;
    }
    if (text) parts.push(`窗口里读到的文字（从上到下，含界面上的按钮菜单）：\n${cut(text, WINDOW_TEXT_LIMIT)}`);
    if (doc) parts.push(doc);
    let image = false;
    if (!textual) {
      const seen = await this.seeWindow(desktop, win, question, signal);
      if (seen.image) { parts.push(seen.image); image = true; }
      if (seen.note) parts.push(seen.note);
    }
    if (!image && !text && !doc) return parts.join('\n') + '\n看不到窗口里的内容。如实告诉用户只看到了是哪个应用，并说缺什么权限。';
    this.lastSeen = key ? { key, at: Date.now() } : undefined;
    return parts.join('\n') + LOOK_TAIL;
  }

  /** 窗口对应的文件（文稿类应用会给）：窗口里读到的字不全时，读文件的全文（存盘的版本） */
  private async documentText(win: WindowLook, text: string): Promise<string | undefined> {
    const f = win.document;
    if (!f || !DOC_EXT.has(path.extname(f).toLowerCase()) || !existsSync(f)) return undefined;
    try {
      const d = await extractDocument(f);
      const full = d.pages.join('\n').replace(/\n{3,}/g, '\n\n').trim();
      if (!full || text.length >= full.length) return undefined; // 窗口里已经读全了
      return `这个窗口对应的文件「${path.basename(f)}」的全文（存盘的版本；刚改了还没保存的地方以窗口里的为准）：\n${cut(full, WINDOW_TEXT_LIMIT)}`;
    } catch (e) {
      console.error('[awareness] 读不了窗口对应的文件：', (e as Error).message);
      return undefined;
    }
  }

  /** 截窗口：能看图就让模型看，否则本机文字识别；截不了就说明原因 */
  private async seeWindow(desktop: DesktopControl, win: WindowLook, question: string, signal: AbortSignal): Promise<{ image?: string; note?: string }> {
    if (!desktop.capture || win.windowId === undefined) return {};
    const file = path.join(tmpdir(), `ivy-look-${process.pid}-${Date.now()}.png`);
    try {
      try { await desktop.capture(win.windowId, file); } catch (e) {
        if (e instanceof Notice) { if (this.access) this.access = { ...this.access, screen: false }; }
        if (e instanceof Notice) return { note: win.text ? `（${e.message} 这次先用读到的文字。）` : e.message };
        return { note: `（截图失败：${(e as Error).message}）` };
      }
      const hint = `${win.app}${win.title ? ` - ${win.title}` : ''}`;
      if (this.describe) {
        try { return { image: `你看了一眼窗口截图，看到：${await this.describe(file, question, hint, signal)}` }; } catch (e) {
          if (signal.aborted) throw e;
          console.error('[awareness] 看图失败，改用文字识别：', (e as Error).message);
        }
      }
      if (this.ocr && !win.text) {
        const lines = (await this.ocr([file]))[0] ?? [];
        const text = lines.map((l) => l.text).join('\n').trim();
        if (text) return { image: `截图里识别出的文字（从上到下）：\n${cut(text)}` };
      }
      return {};
    } finally { rmSync(file, { force: true }); }
  }
}

