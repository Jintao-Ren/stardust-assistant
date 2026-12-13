import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { exec } from '../exec';
import { resolveApp } from '../apps';
import { describeNowPlaying, DONE_WORD, settle as settleWith } from '../media';
import type { MediaAction, MediaControl, NowPlaying } from '../types';
import { darwinApps } from './apps';

/**
 * 播放控制（macOS）。
 * - 状态：读系统的“正在播放”（MediaRemote，经 osascript 读取，不需要额外权限），每次操作后都读回核实。
 * - 控制：Apple Music / Spotify 走 AppleScript；其他播放器（网易云音乐等）先点它菜单栏里的对应项，再模拟媒体键，需要“辅助功能”权限。
 */

const osa = async (args: string[], timeout = 6000) => (await exec('osascript', args, timeout)).trim();
const jxa = (script: string, ...argv: string[]) => osa(['-l', 'JavaScript', '-e', script, ...argv]);

const NOW_PLAYING_JXA = `function run() {
  ObjC.import('Foundation');
  $.NSBundle.bundleWithPath('/System/Library/PrivateFrameworks/MediaRemote.framework/').load;
  const MR = $.NSClassFromString('MRNowPlayingRequest');
  if (!MR) return '{}';
  const item = MR.localNowPlayingItem, path = MR.localNowPlayingPlayerPath;
  const info = item && !item.isNil() ? item.nowPlayingInfo : null;
  const get = (k) => (info && !info.isNil() ? ObjC.unwrap(info.objectForKey(k)) : undefined);
  const client = path && !path.isNil() ? path.client : null;
  return JSON.stringify({
    playing: !!MR.localIsPlaying || get('kMRMediaRemoteNowPlayingInfoPlaybackRate') > 0,
    title: get('kMRMediaRemoteNowPlayingInfoTitle'),
    artist: get('kMRMediaRemoteNowPlayingInfoArtist'),
    app: client ? ObjC.unwrap(client.displayName) : undefined,
    bundle: client ? ObjC.unwrap(client.bundleIdentifier) : undefined,
  });
}`;

/** 系统当前的“正在播放”；没有任何播放器时返回 undefined */
export async function nowPlaying(): Promise<NowPlaying | undefined> {
  const j = JSON.parse(await jxa(NOW_PLAYING_JXA)) as NowPlaying;
  return j.app || j.title ? j : undefined;
}

const settle = (action: MediaAction, before: NowPlaying | undefined, ms?: number) => settleWith(nowPlaying, action, before, ms);

const SCRIPTABLE: Record<string, string> = { 'com.apple.Music': 'Music', 'com.spotify.client': 'Spotify' };
const APPLESCRIPT_VERB: Record<MediaAction, string> = { play: 'play', pause: 'pause', toggle: 'playpause', next: 'next track', previous: 'previous track' };

/** 媒体键：NX_KEYTYPE_PLAY / NEXT / PREVIOUS。播放键本身是切换 */
const MEDIA_KEY: Record<MediaAction, number> = { play: 16, pause: 16, toggle: 16, next: 17, previous: 18 };

const MEDIA_KEY_JXA = `function run(argv) {
  ObjC.import('AppKit');
  ObjC.import('ApplicationServices');
  if (!$.AXIsProcessTrusted()) return 'untrusted';
  const key = Number(argv[0]);
  for (const down of [true, false]) {
    const ev = $.NSEvent.otherEventWithTypeLocationModifierFlagsTimestampWindowNumberContextSubtypeData1Data2(14, $.NSMakePoint(0, 0), down ? 0xa00 : 0xb00, 0, 0, $(), 8, (key << 16) | ((down ? 0xa : 0xb) << 8), -1);
    $.CGEventPost(0, ev.CGEvent);
  }
  return 'ok';
}`;

export const ACCESSIBILITY_HINT =
  '控制这个播放器需要“辅助功能”权限。已经帮用户打开了 系统设置 → 隐私与安全性 → 辅助功能，请用户在里面打开运行艾薇的程序（打包后是艾薇本身；用 npm run dev 启动时是用户用的终端应用），打开后再试一次。';
const ACCESSIBILITY_PANE = 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility';

export async function controlMedia(action: MediaAction, appName?: string): Promise<string> {
  const before = await nowPlaying().catch(() => undefined);
  // 目标播放器：用户点名的 > 系统当前的“正在播放” > 开着的网易云 / 音乐
  let bundle = before?.bundle, name = before?.app;
  if (appName) {
    const app = await resolveApp(darwinApps, appName);
    if (!app) throw new Error(`没找到叫“${appName}”的播放器`);
    bundle = app.bundleId ?? (app.path.endsWith('/Music.app') ? 'com.apple.Music' : app.path.endsWith('/Spotify.app') ? 'com.spotify.client' : undefined);
    name = app.name;
  } else if (!bundle) {
    const running = await darwinApps.running().catch(() => []);
    const pick = running.find((a) => a.bundleId === NETEASE_ID) ?? running.find((a) => a.bundleId && SCRIPTABLE[a.bundleId]);
    if (!pick) return '现在没有打开任何播放器。可以先用 play_music 按用户想听的放一些，或者打开一个播放器。';
    bundle = pick.bundleId; name = pick.name;
  }
  // 已经是想要的状态就不再按（媒体键是切换，多按一次反而停了）
  const sameApp = !!before && (!bundle || before.bundle === bundle);
  if (sameApp && action === 'play' && before!.playing) return `本来就在播放。${describeNowPlaying(before)}`;
  if (sameApp && action === 'pause' && !before!.playing) return `本来就是暂停的。${describeNowPlaying(before)}`;

  if (bundle && SCRIPTABLE[bundle]) {
    await osa(['-e', `tell application id "${bundle}" to ${APPLESCRIPT_VERB[action]}`]);
    const { ok, after } = await settle(action, before);
    if (ok) return `已${DONE_WORD[action]}。${describeNowPlaying(after)}`;
    return `已经向${name ?? '播放器'}发出“${DONE_WORD[action]}”，但读回的播放状态没有变化，可能没有生效。${describeNowPlaying(after)}`;
  }

  // 其他播放器：先点它自己菜单栏里的对应项（不依赖它是否响应媒体键），没找到或没生效再按媒体键
  const tried: string[] = [];
  if (bundle) {
    const r = await clickMenu(bundle, action);
    if (r.clicked) {
      const { ok, after } = await settle(action, before);
      if (ok) return `已${DONE_WORD[action]}。${describeNowPlaying(after)}`;
      tried.push(`点了菜单“${r.clicked}”但状态没变`);
    } else tried.push(r.error ?? '菜单里没找到对应的项');
  }
  // 媒体键发给系统当前的“正在播放”。点名的播放器不是它时先打开，提高命中率
  if (appName && before?.bundle && before.bundle !== bundle) {
    const app = await resolveApp(darwinApps, appName);
    if (app) await new Promise<void>((resolve) => execFile('open', [app.path], () => resolve()));
  }
  if (!(await sendMediaKey(action))) {
    execFile('open', [ACCESSIBILITY_PANE], () => {}); // 只是打开设置页，开关由用户自己拨
    throw new Error(ACCESSIBILITY_HINT);
  }
  const { ok, after } = await settle(action, before);
  if (ok) return `已${DONE_WORD[action]}。${describeNowPlaying(after)}`;
  tried.push('按了媒体键但状态没变');
  return `没能${DONE_WORD[action]}：${tried.join('；')}。${describeNowPlaying(after)}如实告诉用户没成功，可以请他在${name ?? '播放器'}里手动操作。`;
}

/**
 * 安静地暂停 / 继续某个播放器（她说话时给声音让路用）：先点播放器自己的菜单，再试媒体键；
 * 没权限、没生效都只返回 false，不弹设置页、不报错（这不是用户要求的操作）
 */
export async function quietControl(action: 'play' | 'pause', bundle: string): Promise<boolean> {
  const before = await nowPlaying().catch(() => undefined);
  if (before?.bundle === bundle && before.playing === (action === 'play')) return true;
  const r = await clickMenu(bundle, action).catch(() => ({ clicked: undefined }));
  if (r.clicked && (await settle(action, before, 2000)).ok) return true;
  if (before?.bundle !== bundle) return false; // 媒体键只发给系统当前的“正在播放”，不是它就别按
  if (!(await sendMediaKey(action).catch(() => false))) return false;
  return (await settle(action, before, 2000)).ok;
}

/** 运行艾薇的程序（osascript 的“负责进程”）有没有辅助功能权限 */
export async function accessibilityTrusted(): Promise<boolean> {
  return (await jxa(`function run() { ObjC.import('ApplicationServices'); return String($.AXIsProcessTrusted()); }`)) === 'true';
}

/** 按媒体键；没有辅助功能权限返回 false */
export async function sendMediaKey(action: MediaAction): Promise<boolean> {
  return (await jxa(MEDIA_KEY_JXA, String(MEDIA_KEY[action]))) !== 'untrusted';
}

/** 播放器菜单里各操作的常见叫法（中英文）。play / pause 也接受“播放/暂停”这种切换项 */
export const MENU_PATTERNS: Record<MediaAction, string> = {
  play: '^(播放|继续播放|继续|play|resume|播放\\s*/\\s*暂停|play\\s*/\\s*pause)$',
  pause: '^(暂停|暂停播放|pause|播放\\s*/\\s*暂停|play\\s*/\\s*pause)$',
  toggle: '^(播放|暂停|继续|播放\\s*/\\s*暂停|play|pause|play\\s*/\\s*pause)$',
  next: '^(下一首|下一曲|下一个|next|next track|next song)$',
  previous: '^(上一首|上一曲|上一个|previous|previous track|previous song)$',
};

const MENU_JXA = `function run(argv) {
  const bundle = argv[0], re = argv[1] ? new RegExp(argv[1], 'i') : null;
  const procs = Application('System Events').applicationProcesses.whose({ bundleIdentifier: bundle });
  if (!procs.length) return JSON.stringify({ error: 'no-process' });
  const tops = procs[0].menuBars[0].menuBarItems;
  const titles = tops.name(), all = [];
  for (let i = 1; i < titles.length; i++) { // 跳过苹果菜单
    let names;
    try { names = tops[i].menus[0].menuItems.name(); } catch (e) { continue; }
    for (let j = 0; j < names.length; j++) {
      const n = (names[j] || '').trim();
      if (!n) continue;
      all.push(titles[i] + ' > ' + n);
      if (re && re.test(n)) {
        const item = tops[i].menus[0].menuItems[j];
        if (!item.enabled()) continue;
        item.click();
        return JSON.stringify({ clicked: titles[i] + ' > ' + n });
      }
    }
  }
  return JSON.stringify({ items: all });
}`;

/** 读辅助功能 / 自动化报错，换成用户听得懂的话 */
function menuError(e: Error): string {
  const m = e.message;
  if (/-1719|辅助访问|assistive/i.test(m)) return '没有辅助功能权限，没法点菜单';
  if (/-1743|not authorized|未获得授权|不允许.*发送/i.test(m)) return '没有“控制 System Events”的自动化权限（系统设置 → 隐私与安全性 → 自动化）';
  return `点菜单出错：${m.slice(0, 80)}`;
}

/** 在播放器的菜单栏里找并点击对应操作；没找到时返回菜单清单（诊断用） */
export async function clickMenu(bundle: string, action?: MediaAction): Promise<{ clicked?: string; items?: string[]; error?: string }> {
  try {
    const r = JSON.parse(await jxa(MENU_JXA, bundle, action ? MENU_PATTERNS[action] : ''));
    if (r.error === 'no-process') return { error: '播放器没有在运行' };
    return r;
  } catch (e) {
    return { error: menuError(e as Error) };
  }
}

const NETEASE_APP = '/Applications/NeteaseMusic.app';
const NETEASE_ID = 'com.netease.163music';

export const darwinMedia: MediaControl = {
  nowPlaying,
  control: controlMedia,
  volumeScriptable: (bundle) => !!bundle && bundle in SCRIPTABLE,
  async playerVolume(bundle) {
    return Number(await osa(['-e', `tell application id "${bundle}" to get sound volume`])) || 0;
  },
  async setPlayerVolume(bundle, v) {
    await osa(['-e', `tell application id "${bundle}" to set sound volume to ${Math.max(0, Math.min(100, Math.round(v)))}`]);
  },
  quietControl,
  netease: { installed: () => existsSync(NETEASE_APP), isPlayer: (n) => n?.bundle === NETEASE_ID },
};
