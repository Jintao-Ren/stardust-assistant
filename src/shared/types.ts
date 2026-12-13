import type { CharacterId } from './characters';

/** 对话状态，形象与流水线共用 */
export type AssistantState = 'idle' | 'listening' | 'thinking' | 'speaking' | 'acting';

export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}

export type ToolRisk = 'safe' | 'confirm' | 'danger';

export type ToolStatus = 'waiting' | 'running' | 'done' | 'error' | 'denied';

/** 对话时间线上的一条记录：用户的话、助手的话、工具调用、错误 */
export interface Entry {
  id: string;
  kind: 'user' | 'assistant' | 'tool' | 'error';
  text?: string;
  /** 用户的话：认出了是谁（声纹）就记名字 */
  who?: string;
  /** 用户的话从哪来：phone=手机网页上打字发来的（人不在电脑前） */
  via?: 'phone';
  /** 还在生成（助手）或还在识别（用户） */
  partial?: boolean;
  tool?: {
    name: string;
    title: string;
    risk: ToolRisk;
    status: ToolStatus;
    args?: string;
    result?: string;
    ms?: number;
    confirmId?: string;
    confirmText?: string;
    /** 语音里问用户的那句话 */
    confirmQ?: string;
  };
  at: number;
}

/** 形象风格（艾薇、澈、南瓜可选）；小雯是真人形象，不受这个设置影响 */
export type AvatarStyle = 'anime' | 'neural';

/** 真人数字人服务（单独部署在有 NVIDIA 显卡的机器上，服务端不在开源版里） */
export interface DigitalHumanConfig {
  /** WebSocket 地址，如 ws://127.0.0.1:8020 */
  url: string;
  /** 应用自己拉起服务的命令（一直开着：比如 ssh 端口转发并在显卡机上启动服务）。不配就只连 url */
  launch?: string;
}

/** 应用拉起的真人数字人服务现在怎样：没拉 / 正在连、加载 / 起来了 / 断了（detail 说为什么） */
export interface DhStatus { state: 'off' | 'starting' | 'running' | 'failed'; detail?: string; canLaunch: boolean }

/** compact 小助手、bench 工作台（助手的两种窗口）；companion 陪伴模式的窗口（和小雯见面） */
export type WindowMode = 'compact' | 'bench' | 'companion';

/** 麦克风：关闭（完全不收音）/ 待命（只在本机听唤醒词） */
export type MicMode = 'off' | 'standby';

export interface MicInfo {
  mode: MicMode;
  /** 是否已唤醒、正在对话 */
  active: boolean;
  /** 唤醒词是否可用，以及念法 */
  wakeWord?: string;
  /** 唤醒词不可用的原因 */
  wakeError?: string;
}

/** 陪伴模式：窗口是不是小雯的，是不是正在见面（道别后窗口还开着时 on=false） */
export interface MeetingInfo {
  companion: boolean;
  on: boolean;
  since?: number;
}

/** 她自己的窗口状态 */
export interface AppStatus {
  mode: WindowMode;
  fullscreen: boolean;
  /** 小助手被拖到屏幕边缘收起 */
  docked: boolean;
}

/** “能力”里的一个工具 */
export interface ToolInfo { name: string; label: string; group: string; description: string; risk: ToolRisk; enabled: boolean; locked: boolean }
/** “能力”里的一个功能开关 */
export interface SwitchInfo { key: string; label: string; hint: string; on: boolean }
export interface Capabilities { tools: ToolInfo[]; switches: SwitchInfo[] }

/** 可选的大脑（模型） */
export interface BrainOption { id: string; label: string }

/** 运行日志：出错、切到备用模型、切换模型、每次请求的耗时与用量等，持久保存，在工作台“日志”里看 */
export interface LogEntry {
  at: number;
  level: 'error' | 'warn' | 'info' | 'debug';
  text: string;
  /** 谁记的：艾薇、DSH、豆包 */
  source?: string;
  /** 原始数据（点开看） */
  detail?: string;
}

/** 工作台“记忆”页里的一条记忆 */
export interface MemoryRow {
  id: string;
  text: string;
  /** 事实键（“用户.城市”），事件没有 */
  key?: string;
  /** 说的是谁（认得的人或提到的人）；没有就是“用户” */
  who?: string;
  tags: string[];
  /** 事发 / 被提到的时间 */
  at: number;
  importance: number;
  /** 现在还记得多清楚 0..1（事实和置顶的恒为 1） */
  vividness: number;
  pinned?: boolean;
  /** 用户改过文字 */
  edited?: boolean;
  /** 是合并而成的概括，来自几条 */
  mergedCount?: number;
  /** 收起来的原因：fade 淡忘了 / merged 合并进了概括 / retracted 被判断为说错了 / trivia 整理时当作琐事 */
  archivedBy?: 'fade' | 'merged' | 'retracted' | 'trivia';
  archivedAt?: number;
}

/** 当前角色记得的一切：关系、心情、稳定的事实、经历过的事 */
export interface MemoryView {
  name: string;
  firstMetAt: number;
  /** 0 = 还没聊过 */
  lastInteractionAt: number;
  days: number;
  mood: { value: number; dims: { name: string; value: number }[] };
  /** 她自己的设定（名字、生日、来历、答应过的事） */
  self: MemoryRow[];
  facts: MemoryRow[];
  events: MemoryRow[];
  /** 相处日记，新的在前 */
  diary: { day: string; text: string }[];
  /** 已淡忘 / 已合并 / 被推翻而收起来的，可以恢复 */
  archived: MemoryRow[];
}

/** 声纹的状态：设置里的“声纹”一栏据此显示注册进度 */
export interface VoiceprintView {
  /** 声纹模型可用（没装模型就没法注册） */
  available: boolean;
  enrolled: boolean;
  /** 已注册的人 */
  people: { id: string; name: string; samples: number }[];
  /** 正在注册：第几句（从 0 数）、共几句、要念的句子、刚才听到的、需要重来的原因 */
  enrolling?: { name: string; stage: 'prompts' | 'verify'; index: number; total: number; prompt: string; heard?: string; hint?: string };
  /** 最近一次注册的结果，显示在状态下面 */
  result?: { ok: boolean; text: string };
}

/** 工作台“设置”里的角色人设：当前生效的文字、是否被改过、默认的是什么 */
export interface PersonaView {
  id: string;
  name: string;
  text: string;
  customized: boolean;
  defaultText: string;
  /** 陪伴型角色（小雯）才有：和用户的关系、她怎么叫用户 */
  relation?: { id: string; call: string; options: { id: string; label: string }[] };
}

/** 一个会花钱的接口供应商：谁家的、怎么计费、余额（查得到的才有）、去哪里看 / 充 */
export interface ProviderInfo {
  id: 'deepseek' | 'llm' | 'voice';
  name: string;
  role: string;
  /** 现在正被当作大脑用 */
  active: boolean;
  models: string;
  billing: string;
  links: { label: string; url: string }[];
  balance?: { available: boolean; amounts: { currency: string; total: string; granted: string; toppedUp: string }[] };
  /** 余额够不够（有余额才有）：low 该充了，empty 已经不能用 */
  level?: 'ok' | 'low' | 'empty';
  /** 查不到余额时的说明 */
  balanceNote?: string;
  /** 查询失败的原因 */
  error?: string;
  checkedAt?: number;
}

export interface AppSettings {
  /** 助手的名字 */
  name: string;
  bargeThresholdDb: number;
  ready: boolean;
  error?: string;
  mode: WindowMode;
  avatarStyle?: AvatarStyle;
  /** 配了真人数字人服务才有 */
  digitalHuman?: DigitalHumanConfig;
  /** 当前角色 id 与可选角色 */
  character: CharacterId;
  characters: { id: CharacterId; name: string }[];
  compact?: { width: number; height: number; opacity: number; docked: boolean };
  state: AssistantState;
  mic: MicInfo;
  meeting: MeetingInfo;
  tools: ToolInfo[];
  /** 功能开关（免打扰、联网查询……） */
  switches: SwitchInfo[];
  readRoots: string[];
  writeRoots: string[];
  /** 当前大脑与可选的大脑 */
  brain: string;
  brains: BrainOption[];
}

/** 渲染进程可调用的主进程接口（preload 暴露为 window.stardust） */
export interface StardustApi {
  settings(): Promise<AppSettings>;
  snapshot(): Promise<Entry[]>;
  /** 各家接口供应商：怎么计费、余额（force 跳过 1 分钟缓存） */
  providers(force?: boolean): Promise<ProviderInfo[]>;
  /** 在浏览器里打开供应商的控制台 / 充值页（只认我们给出的地址） */
  openUrl(url: string): void;
  /** 当前角色的人设（提示词） */
  persona(): Promise<PersonaView>;
  /** 改当前角色的人设；null 或和默认一样 = 恢复默认。大脑重启后生效，接着之前的对话 */
  setPersona(text: string | null): void;
  /** 真人形象连上了（或者连不上、只显示照片）：刚打开 / 刚换上场的小雯打招呼 */
  avatarReady(): void;
  /** 真人数字人服务的状态（没配 launch 时 canLaunch=false）；变了会推 'dh-status' 事件 */
  dhStatus(): Promise<DhStatus>;
  /** 点“连接”：拉起（或重新拉起）真人数字人服务 */
  dhConnect(): void;
  /** 陪伴型角色（小雯）：改和用户的关系 / 她怎么叫用户 */
  setRelation(r: { id?: string; call?: string }): void;
  /** 声纹状态；注册 / 取消注册 / 删除（注册过程中的变化通过 'voiceprint' 事件推送） */
  voiceprint(): Promise<VoiceprintView>;
  /** 注册一个人（同名 = 重录）；取消；删掉某个人；改名 */
  enrollVoiceprint(name: string): void;
  cancelVoiceprint(): void;
  removeVoiceprint(id: string): void;
  renameVoiceprint(id: string, name: string): void;
  /** 当前角色的记忆 */
  memories(): Promise<MemoryView>;
  /** 让她忘掉一条 */
  forgetMemory(id: string): void;
  /** 改一条记忆的文字 / 置顶 */
  editMemory(id: string, patch: { text?: string; pinned?: boolean }): void;
  /** 把收起来的恢复 */
  restoreMemory(id: string): void;
  sendText(text: string, speak: boolean): void;
  /** 'assistant'：从陪伴窗口回到进来之前的助手窗口 */
  switchMode(mode: WindowMode | 'assistant'): void;
  dragStart(): void;
  dragMove(dx: number, dy: number): void;
  dragEnd(): void;
  compactResizeStart(corner: string): void;
  compactResizeMove(dx: number, dy: number): void;
  compactResizeEnd(): void;
  setCompactOpacity(opacity: number): void;
  setAvatarStyle(style: AvatarStyle): void;
  /** 切换角色：保存偏好并重启应用 */
  setCharacter(id: CharacterId): void;
  restoreCompact(): void;
  resizeCompact(extra: number): void;
  toggle(): void;
  /** 话筒按钮：在 关闭 / 待命 之间切换 */
  toggleMic(): void;
  quit(): void;
  micAudio(pcm: ArrayBuffer): void;
  vad(): void;
  playbackStarted(turn: number): void;
  playbackDone(turn: number): void;
  playbackState(playing: boolean): void;
  /** 界面这边的事记进日志（播放器卡住等） */
  log(level: 'error' | 'warn' | 'info' | 'debug', text: string): void;
  confirmReply(id: string, ok: boolean): void;
  /** 开关一个工具 / 一个功能（记住选择） */
  setToolEnabled(name: string, on: boolean): void;
  setSwitch(key: string, on: boolean): void;
  /** 切换大脑（模型），记住选择 */
  setBrain(id: string): void;
  /** 运行日志（旧的在前） */
  logs(): Promise<LogEntry[]>;
  clearLogs(): void;
  on(channel: string, fn: (data: any) => void): void;
}

declare global {
  interface Window {
    stardust: StardustApi;
  }
}
