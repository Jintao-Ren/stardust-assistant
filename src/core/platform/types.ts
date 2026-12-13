import type { OcrLine } from '../reading/text';
import type { CalendarHelper } from '../calendar/helper';

/**
 * 平台层：她“动这台电脑”的那部分能力（播放器、音量、亮度、应用、文件索引、读文档、文字识别、日程……）。
 * 每项能力都可以没有：没有的能力，对应的工具和模块就不注册，模型也就看不到。
 * 判断、核实、怎么说给用户听这些逻辑不在这里，在工具和模块里，所有平台共用。
 */
export interface Platform {
  /** process.platform 的值：darwin / win32 / linux */
  readonly id: string;
  /** 给人看的系统名：macOS / Windows */
  readonly label: string;
  /** 打开文件、文件夹、网址或应用程序文件（用系统默认方式） */
  open(target: string): Promise<void>;
  /** 终端命令用什么解释器执行：[程序, 参数] */
  shell(command: string): [string, string[]];
  /** 按文件名搜索（系统的文件索引）；返回绝对路径 */
  searchFiles?(dir: string, query: string): Promise<string[]>;
  volume?: VolumeControl;
  apps?: AppsControl;
  media?: MediaControl;
  system?: SystemControl;
  documents: DocumentReader;
  /** 识别图片里的文字（本机离线） */
  ocr?: (pngs: string[]) => Promise<OcrLine[][]>;
  /** 系统的提醒事项 / 日历 */
  calendar?: CalendarHelper;
  /** 用户眼前的窗口、选中的文字、浏览器标签页（桌面感知） */
  desktop?: DesktopControl;
}

export interface PlatformOptions {
  /** 原生小工具所在目录（npm run setup:native 的产物），默认 <cwd>/bin */
  binDir: string;
  /** 打开文件 / 网址的实现（主进程传 Electron 的 shell 进来；macOS 不用） */
  opener?: (target: string) => Promise<void>;
}

/**
 * 要原样告诉模型的情况（缺权限、没装小工具、要用户动手设置），不算出错：
 * 工具把 message 当结果返回，而不是报错。
 */
export class Notice extends Error {}

// ---------- 音量 ----------
export interface VolumeState { level: number; muted: boolean }
export interface VolumeControl {
  read(): Promise<VolumeState>;
  setLevel(level: number): Promise<void>;
  setMuted(muted: boolean): Promise<void>;
}

// ---------- 应用 ----------
export interface AppInfo {
  /** 显示名（系统语言下的名字，如“网易云音乐”） */
  name: string;
  /** 程序路径（macOS 是 .app） */
  path: string;
  /** 系统给应用的标识（macOS 是 bundle id） */
  bundleId?: string;
  running?: boolean;
}
export interface AppsControl {
  /** 正在运行、有界面的应用 */
  running(): Promise<AppInfo[]>;
  /** 当前在最前面的应用的显示名 */
  front(): Promise<string | undefined>;
  /** 按显示名或文件名找已安装的应用 */
  installed(query: string): Promise<AppInfo[]>;
  /** 打开应用（已经开着的切到前台） */
  launch(app: AppInfo): Promise<void>;
}

// ---------- 播放器 ----------
export type MediaAction = 'play' | 'pause' | 'toggle' | 'next' | 'previous';
export interface NowPlaying {
  /** 播放器显示名，如“网易云音乐” */
  app?: string;
  /** 播放器的标识（macOS 是 bundle id） */
  bundle?: string;
  playing: boolean;
  title?: string;
  artist?: string;
}
export interface MediaControl {
  /** 系统当前的“正在播放”；没有任何播放器时返回 undefined */
  nowPlaying(): Promise<NowPlaying | undefined>;
  /** 用户要求的播放控制：执行、读回核实，返回给模型的结果 */
  control(action: MediaAction, appName?: string): Promise<string>;
  /** 能不能直接读写这个播放器自己的音量（媒体避让时压低用；不能就只能暂停） */
  volumeScriptable(bundle?: string): boolean;
  playerVolume(bundle: string): Promise<number>;
  setPlayerVolume(bundle: string, v: number): Promise<void>;
  /** 安静地暂停 / 继续（给她的声音让路）：不弹设置页、不报错，没成功返回 false */
  quietControl(action: 'play' | 'pause', bundle: string): Promise<boolean>;
  /** 网易云音乐客户端（按氛围 / 歌名放歌用） */
  netease?: { installed(): boolean; isPlayer(n?: NowPlaying): boolean };
}

// ---------- 系统 ----------
export interface Battery { present: boolean; percent?: number; charging?: boolean; onAC: boolean; remaining?: string }
export interface KeepAwake {
  stop(): void;
  /** 自己结束时（到时、出错）回调 */
  onEnd(cb: () => void): void;
}
export interface SystemControl {
  wakeDisplay?(): Promise<void>;
  sleepDisplay?(): Promise<void>;
  /** 保持唤醒、不熄屏 minutes 分钟；她退出时一起结束 */
  keepAwake?(minutes: number): KeepAwake;
  /** 屏幕亮度 0..100；没装小工具等情况抛 Notice */
  brightness?: { read(): Promise<number>; set(level: number): Promise<number> };
  /** 深色 / 浅色外观；缺权限抛 Notice */
  appearance?: { isDark(): Promise<boolean>; setDark(dark: boolean): Promise<void> };
  battery?(): Promise<Battery>;
  /**
   * 打开 / 关闭系统的勿扰（专注）模式，返回做了什么的一句话（系统读不到勿扰状态，只能说执行了）。
   * 还没接上（要用户先设置）时抛 Notice
   */
  focus?(on: boolean): Promise<string>;
}

// ---------- 文档 ----------
export interface DocumentReader {
  /** PDF 按页取文字 */
  pdf?(file: string): Promise<{ pages: string[]; title?: string }>;
  /** Word / RTF / ODT 等富文本转纯文本 */
  richText?(file: string): Promise<string>;
}

// ---------- 桌面情境（用户眼前在干嘛）----------
export interface FrontWindow {
  /** 应用显示名 */
  app: string;
  bundle?: string;
  pid: number;
  /** 窗口编号（截图用） */
  windowId?: number;
  /** 窗口标题（要辅助功能权限） */
  title?: string;
  /** 窗口对应的文件（文稿类应用会给） */
  document?: string;
  fullscreen?: boolean;
}
export interface WindowLook extends FrontWindow {
  /** 用户选中的文字 */
  selection?: string;
  /** 窗口里读得到的文字（辅助功能界面树） */
  text?: string;
}
export interface BrowserTab { url: string; title?: string; /** 无痕 / 隐私窗口：不记、不说网址 */ private?: boolean }
export interface DesktopAccess {
  /** 辅助功能权限：没有就只知道应用名，读不到标题、选中文字和窗口里的字 */
  accessibility: boolean;
  /** 录屏权限：没有就截不了窗口 */
  screen: boolean;
}
export interface DesktopControl {
  /** 最前面的窗口（跳过 skipPid 这个进程的，一般是她自己）。轻量，可以定时调用 */
  front(skipPid?: number): Promise<{ win?: FrontWindow; access: DesktopAccess }>;
  /** 最前面的窗口，加上选中的文字和窗口里的文字（用户问“这个”时） */
  look(skipPid?: number, opts?: { /** 窗口里的字最多读多少（默认约 8000） */ textLimit?: number }): Promise<{ win?: WindowLook; access: DesktopAccess }>;
  /** 截下这个窗口存成 PNG；没有录屏权限抛 Notice（并弹系统授权框） */
  capture?(windowId: number, file: string): Promise<void>;
  /** 浏览器当前标签页（bundle 不是认得的浏览器、或没权限，返回 undefined） */
  browserTab?(bundle: string): Promise<BrowserTab | undefined>;
  /** 访达里选中的文件（绝对路径） */
  finderSelection?(): Promise<string[]>;
  /** 剪贴板里的文字 */
  clipboard?(): Promise<string>;
}
