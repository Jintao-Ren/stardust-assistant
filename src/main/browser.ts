import { BrowserWindow, session, type WebContents } from 'electron';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { linesToText, type OcrLine } from '../core/reading/text';
import type { BrowserControl, PageSnapshot, VideoAction, VideoState } from '../core/tools/browser';

/**
 * 艾薇自带的浏览器窗口：独立的持久化会话（登录一次以后都在），真实的鼠标 / 键盘事件，
 * 视频播放与全屏都由页面内脚本以“用户手势”执行，并读回状态核实。
 */

const PARTITION = 'persist:ivy-browser';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 页面内：给可操作元素编号（data-ivy），返回摘要。同一链接只留一条，文字合并 */
const SNAPSHOT_JS = (withText: boolean) => `(() => {
  const clean = (t) => (t || '').replace(/\\s+/g, ' ').trim();
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4) return false;
    const s = getComputedStyle(el);
    return s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) > 0.05;
  };
  document.querySelectorAll('[data-ivy]').forEach((e) => e.removeAttribute('data-ivy'));
  const els = document.querySelectorAll('a[href], button, input:not([type=hidden]), textarea, [role=button], [role=link], [role=tab], [contenteditable=true]');
  const items = [], byHref = new Map();
  let id = 0;
  for (const el of els) {
    if (!visible(el)) continue;
    const r = el.getBoundingClientRect();
    if (r.bottom < -innerHeight || r.top > innerHeight * 3) continue; // 只看当前位置附近几屏
    const tag = el.tagName.toLowerCase();
    const kind = tag === 'input' || tag === 'textarea' || el.isContentEditable ? 'input' : tag === 'a' || el.getAttribute('role') === 'link' ? 'link' : 'button';
    const img = el.querySelector && el.querySelector('img[alt]');
    let text = kind === 'input'
      ? clean(el.placeholder || el.getAttribute('aria-label') || el.title || el.value)
      : clean(el.innerText || el.getAttribute('aria-label') || el.title || (img && img.alt));
    if (!text) continue;
    const href = tag === 'a' ? el.href : undefined;
    if (href && byHref.has(href)) {
      const it = byHref.get(href);
      if (!it.text.includes(text) && it.text.length < 110) it.text = clean(it.text + ' · ' + text).slice(0, 140);
      continue;
    }
    el.setAttribute('data-ivy', String(++id));
    const it = { id, kind, text: text.slice(0, 120), href };
    if (href) byHref.set(href, it);
    items.push(it);
    if (items.length >= 70) break;
  }
  const v = [...document.querySelectorAll('video, bwp-video')].sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight)[0];
  const video = v ? { paused: !!v.paused, currentTime: Number(v.currentTime) || 0, duration: Number(v.duration), muted: !!v.muted, fullscreen: !!document.fullscreenElement } : undefined;
  const main = document.querySelector('article, main, [role=main]') || document.body;
  return { title: document.title, url: location.href, items, video, text: ${withText} ? clean(main.innerText).slice(0, 1500) : undefined };
})()`;

/** 压低 / 恢复页面里所有视频和音频的音量；原音量记在元素上，只恢复自己压过的 */
const DUCK_JS = (level: number | null) => `(() => {
  for (const m of document.querySelectorAll('video, audio')) {
    if (${level === null ? 'true' : 'false'}) {
      if (m.dataset.ivyVolume !== undefined) { m.volume = Number(m.dataset.ivyVolume); delete m.dataset.ivyVolume; }
    } else {
      if (m.dataset.ivyVolume === undefined) m.dataset.ivyVolume = String(m.volume);
      m.volume = Number(m.dataset.ivyVolume) * ${level ?? 1};
    }
  }
})()`;

const VIDEO_JS = (action: VideoAction) => `(async () => {
  const v = [...document.querySelectorAll('video, bwp-video')].sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight)[0];
  if (!v) return null;
  const action = ${JSON.stringify(action)};
  try {
    if (action === 'play') await v.play();
    if (action === 'pause') v.pause();
    if (action === 'fullscreen' && !document.fullscreenElement) {
      // 优先用网站播放器自己的全屏按钮（B站、YouTube），它的控件和弹幕跟着全屏；没有再让播放器容器全屏
      const btn = document.querySelector('.bpx-player-ctrl-full, .ytp-fullscreen-button');
      if (btn) btn.click();
      await new Promise((r) => setTimeout(r, 600));
      if (!document.fullscreenElement) await (document.querySelector('.bpx-player-container, #bilibili-player, .html5-video-player') || v).requestFullscreen();
    }
    if (action === 'exit_fullscreen' && document.fullscreenElement) await document.exitFullscreen();
  } catch (e) { /* 读回的状态会说明有没有生效 */ }
  await new Promise((r) => setTimeout(r, 400));
  return { paused: !!v.paused, currentTime: Number(v.currentTime) || 0, duration: Number(v.duration), muted: !!v.muted, fullscreen: !!document.fullscreenElement };
})()`;

export class AssistantBrowser implements BrowserControl {
  private win?: BrowserWindow;
  private playing = false;

  /** ocr：识别图片里的文字（bin/ivy-ocr）；没有就读不了画在 canvas 上的正文 */
  constructor(private opts: { muted?: boolean; show?: boolean; ocr?: (pngs: string[]) => Promise<OcrLine[][]> } = {}) {}

  private ensure(): BrowserWindow {
    if (this.win && !this.win.isDestroyed()) return this.win;
    const ses = session.fromPartition(PARTITION);
    // 只放行全屏；摄像头、麦克风、定位、通知一律不给
    ses.setPermissionRequestHandler((_wc, permission, cb) => cb(permission === 'fullscreen'));
    const win = new BrowserWindow({
      width: 1280, height: 820, title: '艾薇的浏览器', show: this.opts.show !== false, backgroundColor: '#ffffff',
      webPreferences: { partition: PARTITION, contextIsolation: true, sandbox: true, autoplayPolicy: 'no-user-gesture-required' },
    });
    const wc = win.webContents;
    // 去掉 UA 里的 Electron 标记，网站按普通 Chrome 对待
    wc.setUserAgent(wc.getUserAgent().replace(/\s(Electron|stardust-assistant)\/\S+/g, ''));
    if (this.opts.muted) wc.setAudioMuted(true);
    // 网站在新标签页打开的链接（B站的视频卡片就是），在同一个窗口里打开
    wc.setWindowOpenHandler(({ url }) => { if (/^https?:/i.test(url)) void wc.loadURL(url); return { action: 'deny' }; });
    wc.on('media-started-playing', () => { this.playing = true; });
    wc.on('media-paused', () => { this.playing = false; });
    wc.on('did-start-navigation', (_e, _url, _inPlace, isMainFrame) => { if (isMainFrame) this.playing = false; });
    win.on('closed', () => { if (this.win === win) { this.win = undefined; this.playing = false; } });
    this.win = win;
    return win;
  }

  private get wc(): WebContents | undefined {
    return this.win && !this.win.isDestroyed() ? this.win.webContents : undefined;
  }

  /** 等页面稳定：如果开始加载就等加载完，再给前端渲染留一点时间 */
  private async settle(wc: WebContents, startWithin = 800, max = 12000) {
    const started = wc.isLoading() || await new Promise<boolean>((resolve) => {
      const t = setTimeout(() => { wc.off('did-start-loading', on); resolve(false); }, startWithin);
      const on = () => { clearTimeout(t); resolve(true); };
      wc.once('did-start-loading', on);
    });
    if (started && wc.isLoading()) {
      await new Promise<void>((resolve) => {
        const t = setTimeout(done, max);
        function done() { clearTimeout(t); wc.off('did-stop-loading', done); resolve(); }
        wc.once('did-stop-loading', done);
      });
    }
    await sleep(started ? 900 : 400);
  }

  private async snapshot(withText = false): Promise<PageSnapshot> {
    const wc = this.wc;
    if (!wc) throw new Error('浏览器窗口没有打开');
    return wc.executeJavaScript(SNAPSHOT_JS(withText));
  }

  async open(url: string): Promise<PageSnapshot> {
    const win = this.ensure();
    if (win.isMinimized()) win.restore();
    if (this.opts.show !== false) win.show();
    await win.loadURL(url).catch((e) => { if (!/ERR_ABORTED/.test(String(e))) throw new Error(`打不开这个网址：${(e as Error).message}`); });
    await this.settle(win.webContents, 300);
    return this.snapshot();
  }

  async read(opts: { scroll?: 'down' | 'up' | 'top'; withText?: boolean } = {}): Promise<PageSnapshot> {
    const wc = this.wc;
    if (!wc) throw new Error('浏览器窗口没有打开，先用 browser_open 打开网址');
    if (opts.scroll) {
      await wc.executeJavaScript(opts.scroll === 'top' ? 'scrollTo(0, 0)' : `scrollBy(0, ${opts.scroll === 'down' ? '' : '-'}innerHeight * 0.85)`);
      await sleep(700); // 等懒加载
    }
    return this.snapshot(opts.withText);
  }

  /** 找到编号元素，滚到可见位置，返回中心点坐标 */
  private async locate(wc: WebContents, id: number): Promise<{ x: number; y: number } | null> {
    return wc.executeJavaScript(`(() => {
      const el = document.querySelector('[data-ivy="${id}"]');
      if (!el) return null;
      el.scrollIntoView({ block: 'center', inline: 'center' });
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + Math.min(r.height / 2, 40)) };
    })()`);
  }

  /** 真实的鼠标点击（网站看到的是可信事件） */
  private async mouseClick(wc: WebContents, p: { x: number; y: number }) {
    wc.sendInputEvent({ type: 'mouseMove', x: p.x, y: p.y });
    wc.sendInputEvent({ type: 'mouseDown', x: p.x, y: p.y, button: 'left', clickCount: 1 });
    await sleep(40);
    wc.sendInputEvent({ type: 'mouseUp', x: p.x, y: p.y, button: 'left', clickCount: 1 });
  }

  async click(id: number): Promise<PageSnapshot> {
    const wc = this.wc;
    if (!wc) throw new Error('浏览器窗口没有打开');
    const p = await this.locate(wc, id);
    if (!p) throw new Error(`页面上没有编号 ${id} 的元素，请先读一下页面`);
    await sleep(250); // 滚动后坐标稳定
    await this.mouseClick(wc, (await this.locate(wc, id)) ?? p);
    await this.settle(wc);
    return this.snapshot();
  }

  async type(id: number, text: string, submit: boolean): Promise<PageSnapshot> {
    const wc = this.wc;
    if (!wc) throw new Error('浏览器窗口没有打开');
    const p = await this.locate(wc, id);
    if (!p) throw new Error(`页面上没有编号 ${id} 的输入框，请先读一下页面`);
    await sleep(200);
    await this.mouseClick(wc, p);
    await wc.executeJavaScript(`(() => { const el = document.querySelector('[data-ivy="${id}"]'); if (el && 'select' in el) el.select(); })()`);
    await wc.insertText(text);
    if (submit) {
      await sleep(150);
      wc.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' });
      wc.sendInputEvent({ type: 'char', keyCode: '\r' });
      wc.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' });
      await this.settle(wc);
    } else await sleep(300);
    return this.snapshot();
  }

  async video(action: VideoAction): Promise<VideoState | undefined> {
    const wc = this.wc;
    if (!wc) return undefined;
    if (action === 'fullscreen' && this.win?.isMinimized()) this.win.restore();
    // 第二个参数 true：按用户手势执行，播放和全屏不会被浏览器拦下
    const v: VideoState | null = await wc.executeJavaScript(VIDEO_JS(action), true);
    if (!v) return undefined;
    if (action === 'fullscreen' && v.fullscreen) await sleep(800); // 等窗口的全屏动画
    return { ...v, fullscreen: v.fullscreen || !!this.win?.isFullScreen() };
  }

  async pageText(): Promise<{ text: string; paged: boolean }> {
    const wc = this.wc;
    if (!wc) throw new Error('浏览器窗口没有打开');
    // 眼前的大块 canvas（从左到右，比如微信读书的左右两页）
    const rects: { x: number; y: number; width: number; height: number }[] = await wc.executeJavaScript(`[...document.querySelectorAll('canvas')]
      .map((c) => c.getBoundingClientRect())
      .filter((r) => r.width >= 200 && r.height >= 200 && r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth)
      .sort((a, b) => a.left - b.left)
      .map((r) => ({ x: Math.max(0, Math.round(r.left)), y: Math.max(0, Math.round(r.top)), width: Math.round(Math.min(r.width, innerWidth - r.left)), height: Math.round(Math.min(r.height, innerHeight - r.top)) }))`);
    if (rects.length) {
      if (!this.opts.ocr) throw new Error('这个页面的正文是画出来的，需要文字识别工具（npm run setup:native）');
      const dir = mkdtempSync(path.join(tmpdir(), 'ivy-page-'));
      try {
        const files: string[] = [];
        for (const [i, r] of rects.entries()) {
          const f = path.join(dir, `${i}.png`);
          writeFileSync(f, (await wc.capturePage(r)).toPNG());
          files.push(f);
        }
        // 每栏拼成段落；上一栏没在句末结束就直接接上（跨栏的半句）
        const text = (await this.opts.ocr(files)).map((lines) => linesToText(lines)).filter(Boolean)
          .reduce((acc, t) => (!acc ? t : acc + (/[。！？!?…”」）]$/.test(acc) ? '\n' : '') + t), '');
        return { text, paged: true };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    const text: string = await wc.executeJavaScript(`(document.querySelector('article, main, [role=main]') || document.body).innerText`);
    return { text: text.replace(/\n{3,}/g, '\n\n').trim(), paged: false };
  }

  async duck(level: number | null): Promise<void> {
    const wc = this.wc;
    if (!wc) return;
    await wc.executeJavaScript(DUCK_JS(level)).catch(() => {}); // 页面正在跳转之类：这次就不压了
  }

  async turnPage(dir: 'next' | 'prev'): Promise<'button' | 'key'> {
    const wc = this.wc;
    if (!wc) throw new Error('浏览器窗口没有打开');
    const re = dir === 'next' ? '^(下一页|下一章|下页|next( page)?)$' : '^(上一页|上一章|上页|prev(ious)?( page)?)$';
    const p: { x: number; y: number } | null = await wc.executeJavaScript(`(() => {
      const re = new RegExp(${JSON.stringify(re)}, 'i');
      // 取最小的那个：外层容器的文字可能也只有“下一页”，点它的中心会点空
      const area = (e) => { const r = e.getBoundingClientRect(); return r.width * r.height; };
      const el = [...document.querySelectorAll('button, a, [role=button], [class*=pager] *, [class*=Pager] *')]
        .filter((e) => re.test((e.innerText || e.getAttribute('aria-label') || e.title || '').trim()) && area(e) > 0)
        .sort((x, y) => area(x) - area(y))[0];
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`);
    if (p) await this.mouseClick(wc, p);
    else {
      const keyCode = dir === 'next' ? 'Right' : 'Left';
      wc.sendInputEvent({ type: 'keyDown', keyCode });
      wc.sendInputEvent({ type: 'keyUp', keyCode });
    }
    await this.settle(wc, 600);
    await sleep(900); // 等新的一页画出来（跨章时要先加载）
    return p ? 'button' : 'key';
  }

  async fetchText(url: string): Promise<string> {
    const wc = this.wc;
    if (!wc) throw new Error('浏览器窗口没有打开');
    return wc.executeJavaScript(`fetch(${JSON.stringify(url)}, { credentials: 'include' }).then((r) => r.text())`);
  }

  async clickText(text: string, scope?: string): Promise<string | undefined> {
    const wc = this.wc;
    if (!wc) throw new Error('浏览器窗口没有打开');
    const hit: { x: number; y: number; text: string } | null = await wc.executeJavaScript(`(() => {
      const want = ${JSON.stringify(text.trim())};
      const root = ${scope ? `document.querySelector(${JSON.stringify(scope)})` : 'document'};
      if (!root) return null;
      const area = (e) => { const r = e.getBoundingClientRect(); return r.width * r.height; };
      const shown = (e) => { const s = getComputedStyle(e); return area(e) > 0 && s.visibility !== 'hidden' && Number(s.opacity) > 0.05; };
      // 图标按钮没有文字，名字在 aria-label / title 里
      const label = (e) => ((e.innerText || '').trim() || e.getAttribute('aria-label') || e.getAttribute('title') || '').trim();
      const all = [...root.querySelectorAll('*')].filter((e) => { const t = label(e); return t && t.length <= want.length + 40 && shown(e); });
      const pick = (f) => all.filter(f).sort((x, y) => area(x) - area(y))[0];
      const el = pick((e) => label(e) === want) || pick((e) => label(e).includes(want));
      if (!el) return null;
      el.scrollIntoView({ block: 'center' });
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), text: label(el).slice(0, 60) };
    })()`);
    if (!hit) return undefined;
    await sleep(200);
    await this.mouseClick(wc, hit);
    await this.settle(wc, 600);
    return hit.text;
  }

  close() {
    const w = this.win;
    this.win = undefined;
    this.playing = false;
    if (w && !w.isDestroyed()) w.close();
  }

  status() {
    const wc = this.wc;
    if (!wc) return { open: false };
    return { open: true, title: wc.getTitle(), url: wc.getURL(), videoPlaying: this.playing };
  }
}
