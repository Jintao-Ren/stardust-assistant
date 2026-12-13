import { platform, type VolumeState } from '../platform';
import type { Tool } from './types';

/** 系统音量（经平台层）。操作后读回真实状态再报告，不靠“命令执行了”判断成功 */

export type { VolumeState } from '../platform';
export interface VolumeArgs { level?: number; change?: number; mute?: boolean }

/** 默认步进：“大声点 / 小声点”没说幅度时 */
export const VOLUME_STEP = 10;

const clamp = (n: number) => Math.max(0, Math.min(100, Math.round(n)));

/** 根据当前音量与请求算出目标状态（纯函数，便于测试）。level 优先于 change；调大或设定非零音量时顺带取消静音 */
export function planVolume(cur: VolumeState, a: VolumeArgs): VolumeState {
  let level = cur.level, muted = cur.muted;
  if (typeof a.level === 'number' && Number.isFinite(a.level)) level = clamp(a.level);
  else if (typeof a.change === 'number' && Number.isFinite(a.change)) level = clamp(cur.level + a.change);
  if (typeof a.mute === 'boolean') muted = a.mute;
  else if ((typeof a.level === 'number' && level > 0) || (typeof a.change === 'number' && a.change > 0)) muted = false;
  return { level, muted };
}

/** 把前后状态说成一句给模型的结果 */
export function describeVolume(before: VolumeState, after: VolumeState, a: VolumeArgs): string {
  if (after.muted) return before.muted ? `已经是静音状态（静音前音量 ${after.level}%）。` : `已静音（静音前音量 ${after.level}%）。注意：静音后用户听不到你的声音，只能看到字幕。`;
  const unmuted = before.muted ? '已取消静音，' : '';
  if (after.level === before.level) {
    if (typeof a.change === 'number' && a.change > 0 && after.level >= 100) return `${unmuted}音量已经是最大 100%，没法再大了。`;
    if (typeof a.change === 'number' && a.change < 0 && after.level <= 0) return `${unmuted}音量已经是 0%，没法再小了。`;
    return `${unmuted}音量是 ${after.level}%，没有变化。`;
  }
  return `${unmuted}音量已从 ${before.level}% 调到 ${after.level}%。`;
}

export const setVolume: Tool = {
  name: 'set_volume',
  description:
    '调节电脑的系统输出音量（会同时影响你自己说话的音量），或静音 / 取消静音。三选一或组合：' +
    `level=设定绝对音量 0–100（“调到百分之三十”→30，“调到一半”→50）；change=相对调整（“大声点”→+${VOLUME_STEP}，“小声点”→-${VOLUME_STEP}，“大很多 / 小很多”→±20，“稍微大一点”→+5）；` +
    'mute=true 静音 / false 取消静音。都不给则只查询当前音量。结果里是调整后读回的真实音量，按它简短告诉用户。',
  parameters: {
    type: 'object',
    properties: {
      level: { type: 'number', description: '目标音量百分比 0–100' },
      change: { type: 'number', description: '相对调整的百分点，正数调大、负数调小' },
      mute: { type: 'boolean', description: 'true 静音，false 取消静音' },
    },
  },
  risk: 'safe',
  title: (a: VolumeArgs) => (a.mute === true ? '静音' : a.mute === false ? '取消静音' : typeof a.level === 'number' ? `音量调到 ${a.level}%` : typeof a.change === 'number' ? (a.change > 0 ? '调大音量' : '调小音量') : '查看音量'),
  async run(a: VolumeArgs) {
    const vol = platform().volume;
    if (!vol) throw new Error(`${platform().label} 上还不能调节音量`);
    const before = await vol.read();
    if (a.level === undefined && a.change === undefined && a.mute === undefined) return `当前音量 ${before.level}%${before.muted ? '（已静音）' : ''}。`;
    const want = planVolume(before, a);
    if (want.level !== before.level) await vol.setLevel(want.level);
    if (want.muted !== before.muted) await vol.setMuted(want.muted);
    const after = await vol.read();
    return describeVolume(before, after, a);
  },
};
