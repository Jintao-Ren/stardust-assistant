import { compactStatus } from './compact-status';
import type { MicInfo } from '../shared/types';
import type { Ctx } from './bus';
import { micHint, paintMicButton } from './mic-ui';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

/** 助手模式：一个小小的数字生命，可以拖动；点一下开始/结束对话 */
export function initCompact(ctx: Ctx) {
  const { api } = ctx;
  const applyLayout = (layout: { width: number; height: number; opacity: number; docked: boolean }) => {
    $('compact').toggleAttribute('data-docked', layout.docked);
    $('compact').style.setProperty('--avatar-height', `${layout.height}px`);
    $('compact').style.setProperty('--avatar-opacity', String(layout.opacity));
    ($('avatar-opacity') as HTMLInputElement).value = String(Math.round(layout.opacity * 100));
    $('opacity-value').textContent = `${Math.round(layout.opacity * 100)}%`;
  };
  if (ctx.settings.compact) applyLayout(ctx.settings.compact);
  api.on('compact-layout', applyLayout);
  $('dock-tab').addEventListener('click', () => api.restoreCompact());

  for (const handle of document.querySelectorAll<HTMLElement>('.resize-handle')) {
    let origin: { x: number; y: number } | undefined;
    handle.addEventListener('pointerdown', e => {
      e.preventDefault(); origin = { x: e.screenX, y: e.screenY }; handle.setPointerCapture(e.pointerId);
      api.compactResizeStart(handle.dataset.corner!);
    });
    handle.addEventListener('pointermove', e => { if (origin) api.compactResizeMove(e.screenX - origin.x, e.screenY - origin.y); });
    const finish = () => { if (origin) { origin = undefined; api.compactResizeEnd(); } };
    handle.addEventListener('pointerup', finish); handle.addEventListener('pointercancel', finish);
    handle.addEventListener('lostpointercapture', finish);
  }
  let name = ctx.settings.name;
  const avatar = $('compact');
  let currentState = ctx.state();
  let waiting = false;
  let mic: MicInfo = ctx.mic();
  let watching = false;

  const paintStatus = () => {
    const status = compactStatus(currentState, mic, waiting);
    $('label').textContent = watching ? `${status.text} · 在看你的屏幕` : status.text;
    $('c-dot').dataset.s = status.kind;
    $('compact').dataset.activity = status.kind;
    $('status').setAttribute('aria-label', `${name}：${status.text}`);
    $('dock-tab').title = `${name} · ${status.text}，点击恢复`;
    paintMicButton($('mic'), mic);
    $('c-hint').textContent = mic.active ? '' : micHint(mic);
  };
  ctx.on('mic', (m) => { mic = m; paintStatus(); });
  ctx.on('watching', (on) => { watching = on; paintStatus(); });
  ctx.on('character', (c) => { name = c.name; paintStatus(); });
  ctx.on('state', (s) => { currentState = s; paintStatus(); if (s === 'idle' && !$('cap-ai').textContent) $('cap-ai').textContent = ''; });
  ctx.on('caption', ({ role, text, partial }) => {
    const el = $(role === 'user' ? 'cap-user' : 'cap-ai');
    el.textContent = text;
    el.classList.toggle('partial', !!partial);
    if (role === 'user' && !partial) $('cap-ai').textContent = '';
  });
  ctx.on('activity', (t) => { $('activity').textContent = t; });
  ctx.on('error', (m) => {
    $('error').textContent = m;
    setTimeout(() => { if ($('error').textContent === m) $('error').textContent = ''; }, 8000);
  });

  // ---- 确认：窗口临时变高，放下一张安静的面板 ----
  const box = $('confirm');
  const closeConfirm = () => { waiting = false; box.style.display = 'none'; $('info').style.display = ''; api.resizeCompact(0); paintStatus(); };
  ctx.on('confirm', ({ id, text, risk }) => {
    waiting = true;
    $('confirm-text').textContent = text;
    box.dataset.id = id;
    box.dataset.risk = risk;
    box.style.display = 'block';
    $('info').style.display = 'none';
    api.resizeCompact(Math.min(220, box.offsetHeight + 120 - $('avatar').clientHeight));
    paintStatus();
  });
  ctx.on('confirm-close', (id) => { if (box.dataset.id === id) closeConfirm(); });
  const reply = (ok: boolean) => { const id = box.dataset.id; if (id) api.confirmReply(id, ok); closeConfirm(); };
  $('confirm-yes').addEventListener('click', () => reply(true));
  $('confirm-no').addEventListener('click', () => reply(false));

  // ---- 拖动 / 点击：移动超过 4px 算拖动，否则算点击 ----
  let down: { x: number; y: number } | null = null;
  let dragging = false;
  let lastClick = -Infinity;
  avatar.title = '点击对话 · 拖动移动 · 右上角打开工作台';
  avatar.addEventListener('pointerdown', (e) => {
    if ((e.target as HTMLElement).id !== 'avatar') return;
    down = { x: e.screenX, y: e.screenY };
    dragging = false;
    avatar.setPointerCapture(e.pointerId);
    api.dragStart();
  });
  avatar.addEventListener('pointermove', (e) => {
    if (!down) return;
    const dx = e.screenX - down.x, dy = e.screenY - down.y;
    if (!dragging && Math.hypot(dx, dy) > 4) { dragging = true; $('avatar').classList.add('dragging'); }
    if (dragging) api.dragMove(dx, dy);
  });
  avatar.addEventListener('pointerup', () => {
    if (down && !dragging && performance.now() - lastClick > 400) { lastClick = performance.now(); api.toggle(); }
    if (dragging) api.dragEnd();
    down = null;
    dragging = false;
    $('avatar').classList.remove('dragging');
  });
  avatar.addEventListener('pointercancel', () => { down = null; dragging = false; $('avatar').classList.remove('dragging'); });

  $('mic').addEventListener('click', () => api.toggleMic());
  setInterval(() => $('mic').style.setProperty('--lv', String(ctx.level())), 50);
  $('expand').addEventListener('click', () => api.switchMode('bench'));
  $('companion').addEventListener('click', () => api.switchMode('companion'));
  $('quit').addEventListener('click', () => api.quit());
  paintStatus();
}
