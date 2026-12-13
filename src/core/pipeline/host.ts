import type { AppConfig } from '../config';
import type { Companion } from '../companion';
import type { Tool } from '../tools';
import type { AssistantState, Entry, MicMode } from '../../shared/types';
import type { Who } from '../speaker';
import type { SessionOptions, Link } from './session';
import type { Switches } from './switches';

/**
 * 能力模块（读书、日程、声纹注册、主动开口……）能用到的对话主干：说话、开关对话、发起一轮、看状态。
 * 模块只依赖这个接口，不直接碰 Session 的内部状态。
 */
export interface SessionHost {
  readonly cfg: AppConfig;
  readonly opts: SessionOptions;
  readonly link: Link;
  readonly switches: Switches;
  /** 当前角色的陪伴层（换角色时会变，每次用时再取） */
  readonly companion: Companion;
  readonly state: AssistantState;
  /** 一轮对话还没结束（含等用户确认） */
  readonly busy: boolean;
  readonly isActive: boolean;
  /** 正在处理的这句话（用户说的原话；内部触发的轮次是空串）：工具用它核对用户到底说了什么 */
  readonly turnText: string;
  readonly micMode: MicMode;
  /** 最新一轮的编号（说话、朗读都会让它加一） */
  readonly currentTurn: number;
  /** 见面中（陪伴窗口）的几个时间点；没在见面时是 undefined */
  meetingTimes(): MeetingTimes | undefined;
  /** 进入对话（打开识别） */
  start(): Promise<void>;
  /** 说一段固定的话（不经大模型） */
  narrate(text: string): void;
  /** 把一段文字分句送去合成；返回这一段的轮次编号 */
  speakLong(text: string, caption: string, entry: string): number;
  /** 等这一轮的声音播完 */
  afterPlayback(turn: number, timeoutMs?: number): Promise<void>;
  /** 内部发起一轮（主动开口、每日简报）：internal=true，不是用户说的话 */
  runInternalTurn(prompt: string, extra?: { context?: string; hold?: boolean; countProactive?: boolean }): Promise<void>;
  /** 一轮说完后等用户接话的时间（不给就恢复默认） */
  setFollowup(ms?: number): void;
  armFollowup(): void;
  upsert(e: Entry): void;
  reportError(e: Error): void;
  /** 数据目录下的文件（没有数据目录时返回 undefined，只在内存里） */
  stateFile(name: string): string | undefined;
}

export interface MeetingTimes {
  /** 这次见面开始的时间 */
  since: number;
  /** 他上一句话说完的时间（这次见面里还没说过就是 0） */
  lastUserAt: number;
  lastUserText: string;
  /** 她上一次说完（声音播完）的时间 */
  herLastSpokeAt: number;
  /** 正听到他在说（识别刚有中间结果） */
  hearing: boolean;
}

/** 能力模块：给模型的工具、她对自己状态的认知、对话主干的几个时机 */
export interface SessionModule {
  /** 注册给模型的工具 */
  tools?(): Tool[];
  /** 一句话的自身状态（每轮放进背景） */
  status?(): string | undefined;
  /** 更长的背景（比如刚读过的原文） */
  context?(): string | undefined;
  /** 这一轮被打断（用户插话、开始新一轮） */
  onCancel?(): void;
  /** 进入对话（唤醒、点她、到点提醒、主动开口） */
  onConversationStart?(): void;
  /** 对话结束，回到待命 */
  onConversationEnd?(): void;
  /** 这个工具这一轮不用核对“用户有没有提到”（比如一起看屏幕时看屏幕）：用户已经事先要求过 */
  allowTool?(name: string): boolean;
  /** 一个工具执行成功（name 是工具名） */
  afterTool?(name: string): void;
  /** 一轮正常说完（turn 是这一轮的编号） */
  afterTurn?(turn: number): void;
  /** 对话结束或换角色：丢掉进行到一半的流程 */
  onReset?(): void;
  /**
   * 用户说了一句话：模块要接管就返回 true（比如声纹注册中、“删除声纹”的确认）。
   * window 是这句话的音频（声纹用），who 是识别出的说话人（注册中还没识别）
   */
  onUtterance?(text: string, who: Who | undefined, window: () => Float32Array): boolean;
  dispose?(): void;
}
