import { demoActive, runDemo } from './demo'; // 要最先：演示模式换用户数据目录
import { fit, resizeCorner, dockEdge, dockBounds, type Bounds, type DockEdge } from './compact-layout';
import { app, BrowserWindow, globalShortcut, ipcMain, nativeImage, powerMonitor, screen, session, shell, systemPreferences } from 'electron';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { loadConfig, type AppConfig } from '../core/config';
import { characterOf, CHARACTERS, COMPANION_CHARACTER, isCompanion, type Character } from '../shared/characters';
import { Session, type AppControl, type Link } from '../core/pipeline/session';
import { PROVIDER_URLS } from '../core/llm/billing';
import type { AppSettings, AvatarStyle, LogEntry, MicInfo, MicMode, WindowMode } from '../shared/types';
import { MODEL_DIR } from '../core/wake/kws';
import { DEFAULT_SPEAKER_MODEL } from '../core/speaker';
import { AssistantBrowser } from './browser';
import { initPlatform } from '../core/platform';
import { LogStore } from './log-store';
import { newToken, RemoteServer } from '../core/remote/server';
import { DhLauncher } from './dh-launcher';

const COMPACT = { w: 190, h: 220 };
const BENCH = { w: 1120, h: 760 };
const COMPANION = BENCH; // 和工作台一样大：她的视频是横的（4:3），窄窗口两边裁掉太多

/** mode：助手用哪种窗口（小助手 / 工作台）；陪伴窗口不记，下次启动还是助手 */
interface Prefs { mode: Exclude<WindowMode, 'companion'>; compactPos?: [number, number]; micMode?: MicMode; compactSize?: { width: number; height: number }; opacity?: number; avatarStyle?: AvatarStyle; character?: string; dnd?: boolean; brain?: string }
const prefsFile = () => path.join(app.getPath('userData'), 'prefs.json');
function loadPrefs(): Prefs {
  try { return { mode: 'compact', ...JSON.parse(readFileSync(prefsFile(), 'utf8')) }; } catch { return { mode: 'compact' }; }
}
let prefs: Prefs = { mode: 'compact' };
const savePrefs = () => { try { writeFileSync(prefsFile(), JSON.stringify(prefs)); } catch { /* 忽略 */ } };

let win: BrowserWindow | undefined;
/** 现在这个窗口是哪种（陪伴窗口开着时 prefs.mode 仍是助手的） */
let winMode: WindowMode = 'compact';
let quitting = false;
let sess: Session | undefined;
/** 平台能力：原生小工具在应用目录的 bin/ 下；打开文件 / 网址用 Electron 的（macOS 用不到，Windows 等用） */
const plat = initPlatform({
  binDir: path.join(app.getAppPath(), 'bin'),
  opener: async (t) => {
    if (/^[a-z][\w+.-]+:/i.test(t)) return shell.openExternal(t);
    const err = await shell.openPath(t);
    if (err) throw new Error(err);
  },
});
const browser = new AssistantBrowser({ ocr: plat.ocr });
let cfg: AppConfig | undefined;
let character: Character = characterOf(undefined);
let configError: string | undefined;
let docked: DockEdge | undefined;
let restoreBounds: Bounds | undefined;
let resizing: { bounds: Bounds; corner: string } | undefined;
let confirmExtra = 0;
let logs: LogStore | undefined;
/** 应用自己拉起的真人数字人服务（配置里有 digitalHuman.launch 才有） */
let dh: DhLauncher | undefined;
const compactSize = () => {
  const width = Math.max(120, Math.min(420, Number(prefs.compactSize?.width) || COMPACT.w));
  return { width, height: Math.round(width * 220 / 190) };
};
const opacity = () => Math.max(.25, Math.min(1, Number(prefs.opacity) || 1));
function publishLayout() {
  if (!win || win.isDestroyed()) return;
  const size = compactSize();
  win.webContents.send('compact-layout', { ...size, opacity: opacity(), docked: !!docked });
}
function saveCompactBounds() {
  if (!win || docked || winMode !== 'compact') return;
  const b = win.getBounds();
  prefs.compactPos = [b.x, b.y]; savePrefs();
}
function restoreCompact() {
  if (!win || !docked || !restoreBounds) return;
  docked = undefined;
  const area = screen.getDisplayMatching(restoreBounds).workArea;
  const b = fit(restoreBounds, area);
  // Leave a gap, so restoring does not immediately trigger docking again.
  b.x = Math.max(area.x + 24, Math.min(b.x, area.x + area.width - b.width - 24));
  b.y = Math.max(area.y + 24, Math.min(b.y, area.y + area.height - b.height - 24));
  win.setBounds(b); publishLayout(); saveCompactBounds();
}
let dragOrigin: [number, number] = [0, 0];

const link: Link = {
  emit: (channel, data) => {
    if (channel === 'mic' && (data as MicInfo).mode !== prefs.micMode) { prefs.micMode = (data as MicInfo).mode; savePrefs(); }
    if (channel === 'dnd') { prefs.dnd = !!data; savePrefs(); }
    if (channel === 'brain') { prefs.brain = data as string; savePrefs(); }
    if (channel === 'log') logs?.add(data as LogEntry);
    if (channel === 'character') {
      const c = data as { id: string; name: string };
      character = characterOf(c.id);
      if (!isCompanion(character)) { prefs.character = c.id; savePrefs(); } // 小雯只在陪伴窗口里，不记成助手
      if (win && !win.isDestroyed() && winMode === 'bench') win.setTitle(`${c.name} · 工作台`);
      if (win && !win.isDestroyed() && winMode === 'companion') win.setTitle(c.name);
    }
    if (win && !win.isDestroyed()) win.webContents.send(channel, data);
    remote?.forward(channel, data);
  },
};

/** 手机遥控（配置里 remote.enabled 才开） */
let remote: RemoteServer | undefined;
/** 口令：配置里没写就生成一个，存在数据目录里（每次启动不变，手机上存过一次就一直能用） */
function remoteToken(c: NonNullable<AppConfig['remote']>): string {
  if (c.token) return c.token;
  const file = path.join(app.getPath('userData'), 'remote-token');
  try { const t = readFileSync(file, 'utf8').trim(); if (t) return t; } catch { /* 第一次 */ }
  const t = newToken();
  writeFileSync(file, t, { mode: 0o600 });
  return t;
}
async function startRemote() {
  const rc = cfg?.remote;
  if (!rc?.enabled || !sess) return;
  const log = (level: LogEntry['level'], text: string) => { console.log(`[remote] ${text}`); logs?.add({ at: Date.now(), level, text, source: '手机遥控' }); };
  const r = new RemoteServer({ port: rc.port, host: rc.host, token: remoteToken(rc), session: () => sess, character: () => ({ id: character.id, name: displayName() }), log });
  try {
    await r.start();
    remote = r;
    log('info', `手机遥控已开（手机和电脑连同一个 Wi-Fi，打开）：${r.urls().join('  或  ')}`);
  } catch (e) {
    log('warn', `手机遥控没开起来：${(e as Error).message}（端口 ${rc.port ?? 8787} 被占用的话在配置 remote.port 换一个）`);
  }
}

/** 助手模式默认放在主屏右下角；记住上次拖到的位置，并保证还在某块屏幕内 */
function compactPosition(): [number, number] {
  const saved = prefs.compactPos;
  if (saved) {
    const d = screen.getDisplayNearestPoint({ x: saved[0], y: saved[1] });
    const a = d.workArea;
    if (saved[0] >= a.x - 40 && saved[0] <= a.x + a.width - 40 && saved[1] >= a.y && saved[1] <= a.y + a.height - 40) return saved;
  }
  const { workArea: a } = screen.getPrimaryDisplay();
  return [a.x + a.width - COMPACT.w - 24, a.y + a.height - COMPACT.h - 24];
}

/** 记住的形象；选了真人数字人但配置里已经没有数字人服务时退回动漫形象 */
const avatarStyle = (): AvatarStyle => (prefs.avatarStyle === 'neural' ? 'neural' : 'anime');
const displayName = () => (character.id === 'ivy' ? cfg?.name ?? character.name : character.name);

/** 等窗口页面加载完（之后的语音、字幕才不会丢） */
const loaded = (w: BrowserWindow) => new Promise<void>((resolve) => {
  const t = setTimeout(resolve, 5000);
  w.webContents.once('did-finish-load', () => { clearTimeout(t); resolve(); });
});

/** 给会话的窗口控制：她能知道并切换自己的模式、全屏 */
const appControl: AppControl = {
  status: () => ({ mode: winMode, fullscreen: !!win && !win.isDestroyed() && win.isFullScreen(), docked: !!docked }),
  async setMode(mode) {
    if (mode === 'companion') { openCompanion(); return; }
    if (winMode === 'companion') { prefs.mode = mode; leaveCompanion(); return; }
    if (mode !== winMode || !win || win.isDestroyed()) await loaded(createWindow(mode));
    else if (docked) restoreCompact();
  },
  async setFullscreen(on) {
    if (on && winMode === 'compact') await loaded(createWindow('bench'));
    const w = win;
    if (!w || w.isDestroyed() || w.isFullScreen() === on) return;
    // macOS 的全屏有动画，等它真的进入 / 退出后再读状态
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, 2500);
      const done = () => { clearTimeout(t); resolve(); };
      if (on) w.once('enter-full-screen', done); else w.once('leave-full-screen', done);
      w.setFullScreen(on);
    });
  },
};

/** 窗口先建、会话后换角色（进出陪伴模式）：URL 里直接写这个窗口该显示的角色，不然先按上一个角色画 */
function windowCharacter(mode: WindowMode) {
  if (mode === 'companion') return COMPANION_CHARACTER;
  return isCompanion(character) ? characterOf(prefs.character).id : character.id;
}

function createWindow(mode: WindowMode): BrowserWindow {
  const old = win;
  docked = undefined; resizing = undefined; confirmExtra = 0;
  const webPreferences = { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, autoplayPolicy: 'no-user-gesture-required' as const };
  let w: BrowserWindow;
  if (mode === 'compact') {
    const [x, y] = compactPosition();
    w = new BrowserWindow({
      ...compactSize(), x, y,
      transparent: true, frame: false, hasShadow: false, backgroundColor: '#00000000',
      alwaysOnTop: true, resizable: false, fullscreenable: false, webPreferences,
    });
    w.setAlwaysOnTop(true, 'floating');
    w.setVisibleOnAllWorkspaces(true);
    let t: ReturnType<typeof setTimeout>;
    w.on('moved', () => { clearTimeout(t); t = setTimeout(() => { if (!w.isDestroyed() && w === win) saveCompactBounds(); }, 300); });
  } else if (mode === 'companion') {
    // 陪伴窗口：和她见面。关掉就是这次见面结束，回到助手
    w = new BrowserWindow({
      width: COMPANION.w, height: COMPANION.h, minWidth: 640, minHeight: 480,
      titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 16, y: 16 }, backgroundColor: '#000000', title: character.name,
      show: false, webPreferences,
    });
    w.once('ready-to-show', () => w.show());
    // 关掉她的窗口就是退出应用（不再冒出助手的窗口）：先藏起来，等这次见面整理完（最多 8 秒）再退出
    w.on('close', (e) => {
      if (quitting || win !== w) return;
      e.preventDefault();
      w.hide();
      void Promise.race([sess?.closeCompanion() ?? Promise.resolve(), new Promise((r) => setTimeout(r, 8000))]).finally(() => app.quit());
    });
  } else {
    w = new BrowserWindow({
      width: BENCH.w, height: BENCH.h, minWidth: 880, minHeight: 600,
      titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 16, y: 16 }, backgroundColor: '#070b14', title: `${displayName()} · 工作台`,
      show: false, webPreferences,
    });
    w.once('ready-to-show', () => w.show());
  }
  win = w;
  winMode = mode;
  if (mode !== 'companion') { prefs.mode = mode; savePrefs(); }
  w.webContents.on('did-finish-load', publishLayout);
  void w.loadFile(path.join(__dirname, '../renderer/index.html'), { query: { mode, character: windowCharacter(mode) } });
  w.on('closed', () => { if (win === w) win = undefined; });
  if (old && !old.isDestroyed()) old.destroy();
  return w;
}

async function toggle() {
  await sess?.toggleConversation();
}

/** 打开陪伴窗口（和小雯见面）：助手的窗口换成她的，会话换成她、开始见面 */
/** 陪伴模式（小雯）要真人数字人服务：配置里没有 digitalHuman 就不开放入口 */
const companionAvailable = () => !!cfg?.digitalHuman && !demoActive(); // 演示录的是开源版的样子，不带小雯

function openCompanion() {
  if (!sess || !companionAvailable()) return;
  if (winMode === 'companion' && win && !win.isDestroyed()) { win.show(); win.focus(); return; }
  createWindow('companion');
  sess.enterCompanion();
  void dh?.start(); // 见小雯要用真人数字人：没连着就顺手拉起来（端口已经通就不动）
}

/** 关掉陪伴窗口：见面结束，回到助手原来的窗口和角色 */
function leaveCompanion() {
  if (winMode !== 'companion') return;
  createWindow(prefs.mode);
  sess?.leaveCompanion();
}

app.whenReady().then(async () => {
  // 程序坞里的图标：用艾薇的头像（开发时是 electron 在跑，不设就是 Electron 的默认图标；打包后用 assets/icon/ivy.icns）
  if (process.platform === 'darwin') {
    const icon = nativeImage.createFromPath(path.join(app.getAppPath(), 'assets/icon/ivy.png'));
    if (!icon.isEmpty()) app.dock?.setIcon(icon);
  }
  prefs = loadPrefs();
  logs = new LogStore(path.join(app.getPath('userData'), 'logs.jsonl'));
  character = characterOf(prefs.character);
  if (process.env.STARDUST_START_MODE === 'bench') prefs.mode = 'bench';
  const startCompanion = process.env.STARDUST_START_MODE === 'companion';
  if (process.platform === 'darwin') await systemPreferences.askForMediaAccess('microphone');
  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => cb(permission === 'media'));

  try {
    cfg = loadConfig(process.env.STARDUST_CONFIG ?? path.join(app.getAppPath(), 'config', 'volc.local.json'));
    sess = new Session(cfg, link, { character, trash: (p) => shell.trashItem(p), wakeModelDir: path.join(app.getAppPath(), MODEL_DIR), micMode: prefs.micMode ?? 'standby', dshBin: path.join(app.getAppPath(), 'dsh/runtime/node_modules/.bin/dsh'), bridgePlugin: path.join(app.getAppPath(), 'dsh/ivy-bridge/index.js'), dshHome: path.join(app.getPath('userData'), 'dsh'), persistChat: true, duckMedia: true, dataDir: path.join(app.getPath('userData'), 'companion'), speakerModel: path.join(app.getAppPath(), DEFAULT_SPEAKER_MODEL), idleSeconds: () => powerMonitor.getSystemIdleTime(), app: appControl, dnd: prefs.dnd, brain: prefs.brain, browser, calendar: plat.calendar });
    const d = cfg.digitalHuman;
    if (d?.launch) {
      dh = new DhLauncher(d.launch, d.url, (st) => link.emit('dh-status', st), (level, text) => { console.log(`[digital-human] ${text}`); logs?.add({ at: Date.now(), level, text, source: '真人数字人' }); });
    }
  } catch (e) {
    configError = (e as Error).message;
    console.error(configError);
    logs.add({ at: Date.now(), level: 'error', text: configError });
  }

  ipcMain.handle('settings', (): AppSettings => ({
    name: displayName(),
    character: character.id,
    characters: Object.values(CHARACTERS).filter((c) => !isCompanion(c)).map(({ id, name }) => ({ id, name })),
    bargeThresholdDb: cfg?.audio?.bargeThresholdDb ?? -26,
    ready: !!sess,
    error: configError,
    mode: winMode,
    avatarStyle: avatarStyle(),
    digitalHuman: companionAvailable() ? cfg?.digitalHuman : undefined,
    compact: { ...compactSize(), opacity: opacity(), docked: !!docked },
    state: sess?.state ?? 'idle',
    mic: sess?.mic() ?? { mode: 'off', active: false },
    meeting: sess?.meetingInfo() ?? { companion: false, on: false },
    ...(sess?.tools.info() ?? { tools: [], readRoots: [], writeRoots: [] }),
    switches: sess?.capabilities().switches ?? [],
    brain: sess?.brain.id ?? '',
    brains: sess?.brains().map(({ id, label }) => ({ id, label })) ?? [],
  }));
  ipcMain.handle('logs', () => logs?.all() ?? []);
  ipcMain.on('clear-logs', () => logs?.clear());
  ipcMain.on('set-brain', (_e, id: string) => sess?.setBrain(id));
  ipcMain.on('set-tool-enabled', (_e, r: { name: string; on: boolean }) => sess?.setToolEnabled(r.name, !!r.on));
  ipcMain.on('set-switch', (_e, r: { key: string; on: boolean }) => sess?.setSwitch(r.key, !!r.on));
  ipcMain.handle('snapshot', () => sess?.snapshot() ?? []);
  ipcMain.handle('providers', (_e, force: boolean) => sess?.providers(!!force) ?? []);
  ipcMain.on('open-url', (_e, url: string) => { if (PROVIDER_URLS.includes(String(url))) void shell.openExternal(String(url)); });
  ipcMain.handle('persona', () => sess?.personaView());
  ipcMain.on('avatar-ready', () => sess?.avatarReady());
  ipcMain.handle('dh-status', () => dh?.current ?? { state: 'off', canLaunch: false });
  ipcMain.on('dh-connect', () => void dh?.start(true));
  ipcMain.on('set-relation', (_e, r: { id?: string; call?: string }) => { sess?.setRelation({ id: typeof r?.id === 'string' ? r.id : undefined, call: typeof r?.call === 'string' ? r.call : undefined }); });
  ipcMain.on('set-persona', (_e, text: string | null) => sess?.setPersona(typeof text === 'string' ? text : null));
  ipcMain.handle('voiceprint', () => sess?.voiceprintView());
  ipcMain.on('voiceprint-enroll', (_e, name: string) => void sess?.beginEnrollment(String(name ?? '').trim().slice(0, 12) || undefined));
  ipcMain.on('voiceprint-cancel', () => sess?.cancelEnrollment());
  ipcMain.on('voiceprint-remove', (_e, id: string) => sess?.removeVoiceprint(String(id)));
  ipcMain.on('voiceprint-rename', (_e, r: { id: string; name: string }) => sess?.renameVoiceprint(String(r.id), String(r.name ?? '')));
  ipcMain.handle('memories', () => sess?.memoryView());
  ipcMain.on('forget-memory', (_e, id: string) => sess?.forgetMemory(String(id)));
  ipcMain.on('edit-memory', (_e, r: { id: string; patch: { text?: string; pinned?: boolean } }) => sess?.editMemory(String(r.id), { text: typeof r.patch?.text === 'string' ? r.patch.text : undefined, pinned: typeof r.patch?.pinned === 'boolean' ? r.patch.pinned : undefined }));
  ipcMain.on('restore-memory', (_e, id: string) => sess?.restoreMemory(String(id)));
  ipcMain.on('toggle', () => void toggle());
  ipcMain.on('toggle-mic', () => sess?.toggleMic());
  ipcMain.on('quit', () => app.quit());
  ipcMain.on('send-text', (_e, r: { text: string; speak: boolean }) => void sess?.say(r.text, r.speak));
  ipcMain.on('switch-mode', (_e, mode: WindowMode | 'assistant') => {
    if (mode === 'companion') openCompanion();
    else if (winMode === 'companion') {
      if (mode === 'compact' || mode === 'bench') prefs.mode = mode;
      leaveCompanion(); // 'assistant'：回到进来之前的助手窗口（小窗或工作台）
    } else if (mode === 'assistant') return;
    else if (mode !== winMode) createWindow(mode);
  });
  ipcMain.on('drag-start', () => { if (win) dragOrigin = win.getPosition() as [number, number]; });
  ipcMain.on('drag-move', (_e, d: { dx: number; dy: number }) => { if (win && winMode === 'compact') win.setPosition(Math.round(dragOrigin[0] + d.dx), Math.round(dragOrigin[1] + d.dy)); });
  ipcMain.on('drag-end', () => {
    if (!win || winMode !== 'compact' || docked || confirmExtra) return;
    const b = win.getBounds(), area = screen.getDisplayMatching(b).workArea;
    const edge = dockEdge(b, area);
    if (edge) { restoreBounds = b; docked = edge; win.setBounds(dockBounds(b, area, edge)); publishLayout(); }
    else { win.setBounds(fit(b, area)); saveCompactBounds(); }
  });
  ipcMain.on('compact-restore', restoreCompact);
  ipcMain.on('avatar-style', (_e, style: string) => {
    if (style !== 'anime' && style !== 'neural') return;
    prefs.avatarStyle = style; savePrefs();
    win?.webContents.send('avatar-style', style);
  });
  // 会话热切换角色（形象、声音、人设、唤醒词、记忆）；会话没起来（配置错误）时只记住选择
  ipcMain.on('set-character', (_e, id: string) => {
    if (!(id in CHARACTERS) || id === character.id) return;
    if (sess) { sess.switchCharacter(id); return; }
    character = characterOf(id);
    prefs.character = id; savePrefs();
  });
  ipcMain.on('compact-opacity', (_e, value: number) => {
    if (!Number.isFinite(value)) return;
    prefs.opacity = Math.max(.25, Math.min(1, value)); savePrefs(); publishLayout();
  });
  ipcMain.on('compact-resize-start', (_e, corner: string) => {
    if (win && winMode === 'compact' && !docked && !confirmExtra && ['nw','ne','sw','se'].includes(corner)) resizing = { bounds: win.getBounds(), corner };
  });
  ipcMain.on('compact-resize-move', (_e, d: { dx: number; dy: number }) => {
    if (!win || !resizing || !Number.isFinite(d.dx) || !Number.isFinite(d.dy)) return;
    const b = resizeCorner(resizing.bounds, resizing.corner, d.dx, d.dy, screen.getDisplayMatching(resizing.bounds).workArea);
    prefs.compactSize = { width: b.width, height: b.height };
    win.setBounds(b); publishLayout();
  });
  ipcMain.on('compact-resize-end', () => { resizing = undefined; saveCompactBounds(); });
  ipcMain.on('resize-compact', (_e, extra: number) => {
    if (!win || winMode !== 'compact' || !Number.isFinite(extra)) return;
    if (docked) restoreCompact();
    confirmExtra = Math.max(0, Math.min(400, extra));
    const size = compactSize();
    win.setBounds(fit({ ...win.getBounds(), ...size, height: size.height + confirmExtra }, screen.getDisplayMatching(win.getBounds()).workArea));
    publishLayout();
  });
  ipcMain.on('mic-audio', (_e, buf: ArrayBuffer) => { if (!demoActive()) sess?.onMicAudio(new Uint8Array(buf)); });
  ipcMain.on('vad', () => { if (!demoActive()) sess?.onVad(); });
  ipcMain.on('playback-started', (_e, turn: number) => sess?.onPlaybackStarted(turn));
  ipcMain.on('playback-state', (_e, playing: boolean) => sess?.onPlaybackState(playing));
  ipcMain.on('confirm-reply', (_e, r: { id: string; ok: boolean }) => sess?.confirmReply(r.id, r.ok));
  ipcMain.on('playback-done', (_e, turn: number) => sess?.onPlaybackDone(turn));
  ipcMain.on('renderer-log', (_e, r: { level: LogEntry['level']; text: string }) => sess?.uiLog(r.level, String(r.text)));

  if (startCompanion && sess && companionAvailable()) openCompanion(); else createWindow(prefs.mode);
  if (demoActive() && sess && cfg && win) { const s0 = sess, c0 = cfg; void loaded(win).then(() => runDemo(c0, s0, () => win)).catch((e) => console.error('[demo]', e)); }
  void startRemote();
  globalShortcut.register('Alt+Space', () => void toggle());
  // 测试主动开口：不用等条件满足（她仍可能回“[沉默]”）
  globalShortcut.register('Alt+Shift+Space', () => void sess?.proactiveNow());
  // 声纹注册（也可以直接说“注册声纹”）
  globalShortcut.register('Alt+Shift+V', () => void sess?.beginEnrollment());
  // 今日简报：随时试（正常是今天第一次在电脑前时自动说）
  globalShortcut.register('Alt+Shift+B', () => void sess?.briefingNow());
  app.on('activate', () => { if (!BrowserWindow.getAllWindows().length) createWindow(prefs.mode); });
});

app.on('before-quit', () => { quitting = true; });
app.on('will-quit', () => { globalShortcut.unregisterAll(); void remote?.stop(); void dh?.stop(); sess?.dispose(); });
app.on('window-all-closed', () => app.quit());
