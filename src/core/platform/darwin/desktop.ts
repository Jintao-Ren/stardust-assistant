import { existsSync } from 'node:fs';
import { exec } from '../exec';
import { Notice, type BrowserTab, type DesktopAccess, type DesktopControl, type FrontWindow, type WindowLook } from '../types';

/**
 * 桌面情境（macOS）：最前面的窗口、选中的文字、窗口里的字经 bin/ivy-context（辅助功能 + CGWindowList），
 * 浏览器标签页、访达选中的文件经 AppleScript（第一次会问“允许控制 X 吗”），剪贴板用 pbpaste。
 */

/** 认得的浏览器（bundle id → 用哪套 AppleScript 词汇） */
export const BROWSERS: Record<string, 'chromium' | 'safari'> = {
  'com.google.Chrome': 'chromium',
  'com.google.Chrome.beta': 'chromium',
  'com.microsoft.edgemac': 'chromium',
  'com.brave.Browser': 'chromium',
  'com.vivaldi.Vivaldi': 'chromium',
  'company.thebrowser.Browser': 'chromium',
  'com.apple.Safari': 'safari',
};

type Exec = (file: string, args: string[], timeout?: number, maxBuffer?: number) => Promise<string>;

interface HelperOut {
  ok: boolean; error?: string; code?: string;
  axTrusted?: boolean; screenOK?: boolean;
  app?: string; bundle?: string; pid?: number; windowId?: number; title?: string; document?: string; fullscreen?: boolean;
  selection?: string; text?: string;
}

/** 解析 ivy-context 的输出 */
export function parseHelper(out: string): { win?: WindowLook; access: DesktopAccess } {
  const j = JSON.parse(out.trim().split('\n').pop() || '{}') as HelperOut;
  if (!j.ok) throw new Error(j.error || '读不到桌面情境');
  const access = { accessibility: !!j.axTrusted, screen: !!j.screenOK };
  if (!j.app || j.pid === undefined) return { access };
  const win: WindowLook = { app: j.app, pid: j.pid };
  for (const k of ['bundle', 'windowId', 'title', 'document', 'fullscreen', 'selection', 'text'] as const) if (j[k] !== undefined && j[k] !== '') (win as any)[k] = j[k];
  if (win.document?.startsWith('file://')) { try { win.document = decodeURIComponent(new URL(win.document).pathname); } catch { /* 原样 */ } }
  return { win, access };
}

const tabScript = (bundle: string, kind: 'chromium' | 'safari') => kind === 'safari'
  ? `tell application id "${bundle}"\nif (count of windows) is 0 then return ""\nset t to current tab of front window\nreturn (URL of t) & linefeed & (name of t) & linefeed & "normal"\nend tell`
  : `tell application id "${bundle}"\nif (count of windows) is 0 then return ""\nset t to active tab of front window\nset m to "normal"\ntry\nset m to mode of front window\nend try\nreturn (URL of t) & linefeed & (title of t) & linefeed & m\nend tell`;

export function parseTab(out: string): BrowserTab | undefined {
  const [url, title, mode] = out.replace(/\r/g, '').split('\n');
  if (!url?.trim()) return undefined;
  return { url: url.trim(), title: title?.trim() || undefined, private: mode?.trim() === 'incognito' || undefined };
}

export function darwinDesktop(o: { helper: string; exec?: Exec }): DesktopControl | undefined {
  const run = o.exec ?? exec;
  if (!o.exec && !existsSync(o.helper)) return undefined;
  /** 用户拒绝了“控制这个浏览器”：这次运行里不再问 */
  const denied = new Set<string>();
  const helper = async (args: string[], timeout = 4000) => parseHelper(await run(o.helper, args, timeout, 4 << 20));
  const skip = (pid?: number) => (pid ? ['--skip-pid', String(pid)] : []);
  return {
    front: async (pid) => helper(['front', ...skip(pid)]) as Promise<{ win?: FrontWindow; access: DesktopAccess }>,
    look: (pid, opts) => helper(['look', ...skip(pid), ...(opts?.textLimit ? ['--limit', String(opts.textLimit)] : [])], 8000),
    async capture(windowId, file) {
      const out = await run(o.helper, ['capture', String(windowId), file], 10_000);
      const j = JSON.parse(out.trim().split('\n').pop() || '{}') as HelperOut;
      if (j.code === 'screen_permission') throw new Notice('截不了屏幕：还没有“录屏与系统录音”权限。系统可能已经弹了授权框；也可以在 系统设置 → 隐私与安全性 → 录屏与系统录音 里打开（开发时是运行她的终端或 Electron），打开后要重启她才生效。');
      if (!j.ok) throw new Error(j.error || '截图失败');
    },
    async browserTab(bundle) {
      const kind = BROWSERS[bundle];
      if (!kind || denied.has(bundle)) return undefined;
      try {
        return parseTab(await run('osascript', ['-e', tabScript(bundle, kind)], 3000));
      } catch (e) {
        if (/-1743|not authori[sz]ed|不允许/i.test((e as Error).message)) denied.add(bundle);
        return undefined;
      }
    },
    async finderSelection() {
      const out = await run('osascript', ['-e', 'tell application "Finder"\nset out to ""\nrepeat with a in (selection as alias list)\nset out to out & POSIX path of a & linefeed\nend repeat\nreturn out\nend tell'], 4000);
      return out.split('\n').map((s) => s.trim()).filter(Boolean);
    },
    clipboard: () => run('pbpaste', [], 3000, 1 << 20),
  };
}
