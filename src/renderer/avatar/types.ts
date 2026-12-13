import type { Character } from '../../shared/characters';
import type { AssistantState } from '../../shared/types';
import type { ExpressionId } from '../../shared/expressions';
import type { DigitalAudio } from './digital';

/**
 * 形象层接口：舞台只认这个接口，不关心里面是粒子球还是 3D 真人。
 * 以后换成 VRM / 3D 数字人，只需要再实现一个 AvatarRenderer。
 */
export interface AvatarRenderer {
  /** 对话状态：待机 / 聆听 / 思考 / 说话 / 执行任务 */
  setState(state: AssistantState): void;
  /** 当前音频能量 0..1：聆听时是麦克风，说话时是播放（3D 形象用它驱动口型） */
  setLevel(level: number): void;
  /** 表情（可选实现）：baseline=true 是心情底色，否则是这一句话的表情，说完一会儿回到底色 */
  setExpression?(id: ExpressionId, opts?: { baseline?: boolean }): void;
  destroy(): void;
}

export interface AvatarOptions {
  /** 助手（小悬浮球）模式：更紧凑的形态 */
  compact?: boolean;
  /** 动漫形象用哪个角色的素材（默认艾薇） */
  character?: Character;
  /** 动漫素材加载失败（还没生成）时回调，调用方可降级到别的形象 */
  onMissing?: () => void;
  /** 真人形象连上了（第一次挥手）：会话接着打招呼 */
  onReady?: () => void;
  /** 形象背后的光晕元素（可选） */
  glow?: HTMLElement;
  /** 真人数字人：服务地址和播放器（没配服务时只显示角色照片） */
  digital?: { url: string; audio: DigitalAudio };
}

/** neural：神经网络（默认）；particles：早期的粒子球；digital：真人数字人（视频流） */
export type AvatarKind = 'neural' | 'particles' | 'anime' | 'digital';
