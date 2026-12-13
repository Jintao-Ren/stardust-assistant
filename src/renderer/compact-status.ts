import type { AssistantState, MicInfo } from '../shared/types';

/** Work and playback may continue while the microphone is off. */
export function compactStatus(state: AssistantState, mic: MicInfo, waiting: boolean) {
  if (waiting) return { kind: 'waiting', text: '等待确认' };
  if (state === 'thinking') return { kind: 'thinking', text: '思考中' };
  if (state === 'acting') return { kind: 'acting', text: '执行中' };
  if (state === 'speaking') return { kind: 'speaking', text: '说话中' };
  if (mic.mode === 'off') return { kind: 'off', text: '已静音' };
  if (mic.active) return { kind: 'listening', text: '聆听中' };
  return { kind: 'standby', text: '待命' };
}
