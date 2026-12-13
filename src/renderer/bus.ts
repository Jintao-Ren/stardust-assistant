import type { CharacterId } from '../shared/characters';
import type { AppSettings, AssistantState, Capabilities, Entry, LogEntry, MeetingInfo, MicInfo, VoiceprintView } from '../shared/types';

export const LABELS: Record<AssistantState, string> = { idle: '待机', listening: '正在聆听', thinking: '思考中', speaking: '正在说话', acting: '正在执行任务' };

/** 渲染进程里共享的上下文：两种界面都通过它拿到状态和事件 */
export interface Ctx {
  api: Window['stardust'];
  settings: AppSettings;
  /** 形象当前的音频能量（0..1），工作台的音量条使用 */
  level(): number;
  on(event: 'state', fn: (s: AssistantState) => void): void;
  on(event: 'caption', fn: (c: { role: 'user' | 'assistant'; text: string; partial?: boolean }) => void): void;
  on(event: 'entry', fn: (e: Entry) => void): void;
  on(event: 'entry-remove', fn: (id: string) => void): void;
  on(event: 'activity' | 'metrics' | 'error' | 'confirm-close', fn: (s: string) => void): void;
  on(event: 'confirm', fn: (c: { id: string; text: string; risk: string }) => void): void;
  on(event: 'mic', fn: (m: MicInfo) => void): void;
  on(event: 'character', fn: (c: { id: CharacterId; name: string }) => void): void;
  on(event: 'log', fn: (e: LogEntry) => void): void;
  on(event: 'brain', fn: (id: string) => void): void;
  on(event: 'voiceprint', fn: (v: VoiceprintView) => void): void;
  on(event: 'capabilities', fn: (c: Capabilities) => void): void;
  on(event: 'meeting', fn: (m: MeetingInfo) => void): void;
  /** 她在和用户一起看屏幕（看着他写） */
  on(event: 'watching', fn: (on: boolean) => void): void;
  state(): AssistantState;
  mic(): MicInfo;
}
