/**
 * 用户在电脑上干嘛：定时看一眼最前面的窗口，记成一段一段的时间线（只在内存里，最多留最近一段时间，关掉桌面感知就清空）。
 * 只记应用、窗口标题、网站域名，不记屏幕内容，也不猜用户在不在电脑前（常常只是在跟她语音聊天）；密码管理器、无痕窗口只记“在用”不记标题。
 */

export interface Sample {
  app: string;
  bundle?: string;
  title?: string;
  /** 浏览器当前标签页的网址 */
  url?: string;
  /** 无痕 / 隐私窗口 */
  private?: boolean;
  fullscreen?: boolean;
}

export interface Segment {
  app: string;
  bundle?: string;
  /** 网站域名（浏览器） */
  host?: string;
  /** 最近的窗口标题 */
  title?: string;
  /** 这一段里出现过的不同标题（最近的在后，最多几个） */
  titles: string[];
  fullscreen?: boolean;
  start: number;
  end: number;
}

/** 时间线留多久 */
export const KEEP_MS = 45 * 60_000;
const MAX_TITLES = 4;

/** 只记“在用”、不记标题的应用（密码、钥匙串） */
export const SENSITIVE_BUNDLES = new Set(['com.1password.1password', 'com.agilebits.onepassword7', 'com.bitwarden.desktop', 'com.apple.keychainaccess', 'com.apple.Passwords', 'com.lastpass.LastPass', 'org.keepassxc.keepassxc', 'com.dashlane.dashlanephonefinal']);
/** 开会的应用：在前台时她不主动开口 */
export const MEETING_BUNDLES = new Set(['com.tencent.meeting', 'us.zoom.xos', 'com.microsoft.teams', 'com.microsoft.teams2', 'com.apple.FaceTime', 'com.cisco.webexmeetingsapp', 'com.ss.android.lark.meeting']);
const MEETING_TITLE = /(腾讯会议|飞书会议|视频会议|会议中|Zoom Meeting|Google Meet|Meet -|Microsoft Teams 会议|Teams Meeting|Webex)/i;

export function isSensitive(s: { bundle?: string; app: string }) {
  return (s.bundle && SENSITIVE_BUNDLES.has(s.bundle)) || /(1Password|Bitwarden|钥匙串|Keychain|密码)/i.test(s.app);
}

export function hostOf(url?: string): string | undefined {
  if (!url) return undefined;
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol)) return u.protocol === 'file:' ? '本地文件' : undefined;
    return u.hostname.replace(/^www\./, '');
  } catch { return undefined; }
}

/** 去掉标题里重复的应用名后缀（“xxx - Google Chrome”“xxx — Visual Studio Code”），截短 */
export function cleanTitle(title: string | undefined, app: string): string | undefined {
  if (!title) return undefined;
  let t = title.replace(/\s+/g, ' ').trim();
  const esc = app.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  t = t.replace(new RegExp(`\\s*[-–—|·]\\s*${esc}$`, 'i'), '').replace(/\s*[-–—]\s*(Google Chrome|Microsoft Edge|Safari|Arc|Brave)$/i, '');
  if (!t || t === app) return undefined;
  return t.length > 60 ? `${t.slice(0, 58)}…` : t;
}

export class ActivityTracker {
  private segs: Segment[] = [];

  constructor(private keepMs = KEEP_MS) {}

  get segments(): readonly Segment[] { return this.segs; }
  get current(): Segment | undefined { return this.segs[this.segs.length - 1]; }
  clear() { this.segs = []; }

  /** 看一眼的结果；now 是这一眼的时间 */
  observe(s: Sample | undefined, now = Date.now()) {
    const cur = this.current;
    if (!s) return;
    const hidden = isSensitive(s) || s.private;
    const host = hidden ? undefined : hostOf(s.url);
    const title = hidden ? undefined : cleanTitle(s.title, s.app);
    if (cur && cur.app === s.app && cur.host === host) {
      cur.end = now;
      cur.fullscreen = s.fullscreen;
      if (title && title !== cur.title) {
        cur.title = title;
        cur.titles = [...cur.titles.filter((x) => x !== title), title].slice(-MAX_TITLES);
      }
    } else {
      if (cur) cur.end = Math.max(cur.end, now - 1);
      this.segs.push({ app: s.app, bundle: s.bundle, host, title, titles: title ? [title] : [], fullscreen: s.fullscreen, start: now, end: now });
    }
    this.prune(now);
  }

  /** 正在开会、全屏看东西或演示：不适合主动开口 */
  busyReason(now = Date.now()): string | undefined {
    const c = this.current;
    if (!c || now - c.end > 60_000) return undefined;
    if ((c.bundle && MEETING_BUNDLES.has(c.bundle)) || (c.title && MEETING_TITLE.test(c.title))) return '用户在开会';
    if (c.fullscreen) return '用户在全屏用应用';
    return undefined;
  }

  /** 给模型看的几句话：此刻在干嘛、最近一段时间在干嘛 */
  describe(now = Date.now()): string | undefined {
    const c = this.current;
    if (!c) return undefined;
    const lines: string[] = [];
    if (now - c.end > 90_000) return undefined; // 太久没看到了，不作数
    lines.push(`用户此刻在用${label(c)}${c.fullscreen ? '（全屏）' : ''}，这样已经 ${mins(now - c.start)}${c.titles.length > 1 ? `；这期间还看过${c.titles.slice(0, -1).map((t) => `“${t}”`).join('、')}` : ''}。`);
    // 最近的：同一个应用（同一网站）合在一起算时长，按时长排，最多几项
    const before = new Map<string, { label: string; ms: number; last: number }>();
    for (const s of this.segs.slice(0, -1)) {
      const k = `${s.app}|${s.host ?? ''}`;
      const e = before.get(k) ?? { label: s.host ? `${s.app}（${s.host}）` : s.app, ms: 0, last: 0 };
      e.ms += s.end - s.start; e.last = Math.max(e.last, s.end);
      if (s.title) e.label = s.host ? `${s.app}（${s.host}，“${s.title}”）` : `${s.app}（“${s.title}”）`;
      before.set(k, e);
    }
    const top = [...before.values()].filter((e) => e.ms >= 60_000).sort((a, b) => b.ms - a.ms).slice(0, 4);
    if (top.length) lines.push(`在这之前的半小时左右：${top.map((e) => `${e.label}约 ${mins(e.ms)}`).join('；')}。`);
    return lines.join('');
  }

  private prune(now: number) {
    const cut = now - this.keepMs;
    while (this.segs.length > 1 && this.segs[0].end < cut) this.segs.shift();
    if (this.segs.length > 200) this.segs.splice(0, this.segs.length - 200);
  }
}

function label(s: Segment) {
  if (isSensitive(s)) return `「${s.app}」`;
  const where = s.host ? `，网站 ${s.host}` : '';
  return s.title ? `「${s.app}」，窗口是“${s.title}”${where}` : `「${s.app}」${where}`;
}

function mins(ms: number) {
  const m = Math.round(ms / 60_000);
  if (m < 1) return '不到 1 分钟';
  if (m < 60) return `${m} 分钟`;
  return `${Math.floor(m / 60)} 小时${m % 60 ? ` ${m % 60} 分钟` : ''}`;
}
