import type { MicInfo } from '../shared/types';
import { icon } from './icons';

/** 话筒按钮的三种样子：关闭（斜杠、灰）/ 待命（细圈呼吸）/ 对话中（亮圈随音量） */
export function paintMicButton(btn: HTMLElement, m: MicInfo) {
  const mode = m.active ? 'active' : m.mode;
  if (btn.dataset.m === mode) return;
  btn.dataset.m = mode;
  btn.innerHTML = icon(mode === 'off' ? 'micOff' : 'mic', Number(btn.dataset.size ?? 18));
  btn.title = mode === 'off' ? '麦克风已关闭，点击开启待命' : mode === 'standby' ? '待命中（只在本机听唤醒词），点击关闭麦克风' : '对话中，点击关闭麦克风';
}

export function micHint(m: MicInfo): string {
  if (m.mode === 'off') return '麦克风已关闭 · 点击话筒开启';
  if (m.wakeWord) return `说“${m.wakeWord}”唤醒我，或点击她`;
  return '点击她开始对话，或按 ⌥Space';
}
