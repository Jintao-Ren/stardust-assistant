import { characterOf } from '../shared/characters';
import type { AssistantState, AvatarStyle, DhStatus, DigitalHumanConfig, MicInfo } from '../shared/types';
import type { ExpressionId } from '../shared/expressions';
import { createAvatar, DigitalAvatar, type AvatarKind } from './avatar';
import { Mic, Player } from './audio';
import type { Ctx } from './bus';
import { initBench } from './ui-bench';
import { hydrateIcons } from './icons';
import { initCompact } from './ui-compact';

const api = window.stardust;
const winMode = new URLSearchParams(location.search).get('mode');
/** 陪伴窗口（小雯）用工作台的版式：舞台 + 字幕 + 话筒，助手的东西藏起来 */
const companion = winMode === 'companion';
const mode = winMode === 'bench' || companion ? 'bench' : 'compact';
document.body.dataset.mode = mode;
if (companion) document.body.dataset.companion = '1';
document.body.dataset.avatarStyle = 'anime';
let character = characterOf(new URLSearchParams(location.search).get('character'));

const BARGE_FRAMES = 8; // 20ms 一帧，持续 160ms 高于门限才算开口

// ---- 事件总线：主进程的事件转给当前界面 ----
const listeners = new Map<string, ((d: any) => void)[]>();
const on = (event: string, fn: (d: any) => void) => { (listeners.get(event) ?? listeners.set(event, []).get(event)!).push(fn); };
const emit = (event: string, d?: unknown) => listeners.get(event)?.forEach((fn) => fn(d));
for (const ch of ['state', 'caption', 'entry', 'entry-remove', 'activity', 'metrics', 'error', 'confirm', 'confirm-close', 'mic', 'wake', 'sleep', 'character', 'log', 'brain', 'capabilities', 'voiceprint', 'meeting', 'watching']) api.on(ch, (d) => emit(ch, d));

// ---- 形象 ----
let avatar = mode === 'bench'
  ? createAvatar('anime', document.getElementById('avatar-b') as HTMLCanvasElement, { glow: document.getElementById('glow-b')!, character, onMissing: () => switchAvatar('neural') })
  : createAvatar('anime', document.getElementById('avatar') as HTMLCanvasElement, { glow: document.getElementById('glow')!, compact: true, character, onMissing: () => switchAvatar('neural') });

(window as any).__avatar = avatar; // 调试用：在开发者工具里可直接切换形象状态
let state: AssistantState = 'idle';
let bargeThr = -26;
let level = 0;
let avatarKind: AvatarStyle = 'anime';
let digitalCfg: DigitalHumanConfig | undefined;
/** 正连着的真人数字人（没连上时声音照常自己播） */
const digital = () => (avatar instanceof DigitalAvatar && avatar.ready() ? avatar : undefined);
/** 心情底色：换形象、换角色重建时要补上 */
let baseline: ExpressionId = '平静';
function switchAvatar(kind: AvatarStyle, force = false) {
  if (kind === avatarKind && !force) return;
  // 真人形象的角色（小雯）固定是真人数字人，不看形象设置；其他角色按设置（记住的风格切回来就恢复）
  const real: AvatarKind = character.portrait ? 'digital' : kind;
  const old = document.getElementById(mode === 'bench' ? 'avatar-b' : 'avatar') as HTMLCanvasElement;
  // A canvas cannot change between 2D and WebGL. Replace its drawing surface;
  // interaction handlers live on the parent and survive the replacement.
  const canvas = old.cloneNode(false) as HTMLCanvasElement;
  avatar.destroy(); old.replaceWith(canvas);
  const glow = document.getElementById(mode === 'bench' ? 'glow-b' : 'glow')!;
  glow.style.display = real === 'anime' || real === 'digital' || mode === 'compact' ? 'none' : '';
  document.body.dataset.avatarStyle = real;
  avatar = createAvatar(real, canvas, {
    glow, compact: mode === 'compact', character,
    digital: digitalCfg && { url: digitalCfg.url, audio: { play: (pcm) => player.push(pcm), aheadMs: () => player.aheadMs() } },
    onReady: () => api.avatarReady(),
    onMissing: real === 'digital'
      ? () => { api.log('warn', digitalCfg ? `连不上真人数字人服务 ${digitalCfg.url}，先显示照片，连上后自动恢复` : `没配真人数字人服务（digitalHuman），${character.name}只显示照片`); api.avatarReady(); }
      : () => switchAvatar('neural'),
  });
  avatarKind = kind;
  avatar.setState(state); avatar.setLevel(level);
  avatar.setExpression?.(baseline, { baseline: true });
  (window as any).__avatar = avatar;
}
// 表情：回复里的〔表情〕标签（一句话的表情）和心情底色（baseline）
api.on('expression', (e: { id: ExpressionId; baseline?: boolean }) => {
  if (e.baseline) baseline = e.id;
  avatar.setExpression?.(e.id, { baseline: e.baseline });
});
api.on('avatar-style', switchAvatar);
// 换角色：用新角色的表情图重建形象（粒子形象不分角色，也一起重建，保持简单）
on('character', (c: { id: string; name: string }) => {
  character = characterOf(c.id);
  document.title = c.name;
  switchAvatar(avatarKind, true);
});

// ---- 播放 ----
let currentTurn = 0;
let playing = false;
let ended = false;
let outLevel = 0;

let pushedAt = 0; // 最近一次收到要播的音频
const player = new Player({
  onStart: () => { playing = true; api.playbackState(true); api.playbackStarted(currentTurn); },
  onEmpty: () => { playing = false; outLevel = 0; avatar.setLevel(0); api.playbackState(false); if (ended) finishPlayback(); },
  onLevel: (rms) => { outLevel = rms; },
  onState: (s) => { if (s !== 'running') api.log('warn', `播放器的音频输出变成了 ${s}`); },
});

function finishPlayback() { ended = false; api.playbackDone(currentTurn); }

/** 播放器被丢弃重建：排队的音频没了，这一句就算播完 */
function resetPlayer(why: string) {
  api.log('warn', `${why}（播放器状态 ${player.state}），重建播放器`);
  player.reset();
  outLevel = 0; avatar.setLevel(0);
  if (playing) api.playbackState(false);
  playing = false;
  if (ended) finishPlayback();
}

// 看门狗：有音频要播，播放线程却超过 1.5 秒没动静 → 先唤醒一次，还不行就重建
let stallSince = 0;
setInterval(() => {
  const busy = playing || ended || performance.now() - pushedAt < 3000;
  if (!busy || performance.now() - player.lastTick < 1500) { stallSince = 0; return; }
  if (!stallSince) { stallSince = performance.now(); void player.resume(); return; }
  if (performance.now() - stallSince > 1500) { stallSince = 0; resetPlayer('有语音要播，但音频输出超过 3 秒没有动静'); }
}, 500);
api.on('audio-reset', () => resetPlayer('主进程等不到播完的回报'));

api.on('tts-audio', ({ turn, pcm }: { turn: number; pcm: Uint8Array }) => {
  if (turn < currentTurn) return;
  if (turn > currentTurn) currentTurn = turn;
  ended = false; // 又有新音频，说明上一段只是中间结束
  pushedAt = performance.now();
  // 真人数字人：声音先送去对口型，回来时和画面一起播
  if (!digital()?.feed(pcm)) player.push(pcm);
});
let clears = 0;
api.on('tts-end', ({ turn }: { turn: number }) => {
  if (turn !== currentTurn) return;
  const gen = clears;
  const end = () => {
    if (turn !== currentTurn || gen !== clears) return;
    ended = true;
    if (!playing) finishPlayback();
  };
  // 送去对口型的声音还没全回来：等回来了才算这一句说完
  const wait = () => (digital()?.pendingMs() ?? 0) > 0 && gen === clears ? setTimeout(wait, 40) : end();
  wait();
});
api.on('clear', () => { clears++; digital()?.clear(); outLevel = 0; avatar.setLevel(0); player.clear(); player.setGain(1); if (playing) api.playbackState(false); playing = false; ended = false; });
api.on('unduck', () => player.setGain(1));

// ---- 麦克风、打断检测、形象能量 ----
const mic = new Mic();
let micOn = false;
let above = 0;
let lastVad = 0;
let micLevel = 0;

function onRms(rms: number) {
  const db = 20 * Math.log10(Math.max(rms, 1e-6));
  micLevel = Math.max(0, Math.min(1, (db + 55) / 30));
  if (playing && db > bargeThr) {
    above++;
    if (above >= BARGE_FRAMES && performance.now() - lastVad > 1000) {
      lastVad = performance.now();
      player.setGain(0.15); // 先压低声音，等识别出文字再真正打断
      api.vad();
    }
  } else above = 0;
}

setInterval(() => {
  level = state === 'speaking' && playing ? Math.min(1, outLevel * 4) : state === 'listening' ? micLevel * 0.8 : 0;
  avatar.setLevel(level);
}, 33);

async function startMic() {
  try { await mic.start((b) => api.micAudio(b), onRms); } catch (e) { emit('error', `无法使用麦克风：${(e as Error).message}`); }
}

// 状态驱动形象；麦克风只看“话筒模式”：关闭就完全不采集，待命和对话中都采集
function setState(s: AssistantState) {
  state = s;
  avatar.setState(s);
}
on('state', setState);

let micInfo: MicInfo = { mode: 'off', active: false };
function setMic(m: MicInfo) {
  micInfo = m;
  if (m.mode !== 'off' && !micOn) { micOn = true; void startMic(); }
  if (m.mode === 'off' && micOn) { micOn = false; mic.stop(); micLevel = 0; }
}
on('mic', setMic);

// 唤醒 / 休眠提示音：两个很轻的正弦音，上行表示“我在”，下行表示“我先休息”
let chimeCtx: AudioContext | undefined;
function chime(up: boolean) {
  chimeCtx ??= new AudioContext();
  const ctx = chimeCtx, t0 = ctx.currentTime + 0.01;
  (up ? [660, 990] : [880, 587]).forEach((hz, i) => {
    const o = ctx.createOscillator(), g = ctx.createGain();
    o.type = 'sine';
    o.frequency.value = hz;
    const t = t0 + i * 0.11;
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(0.07, t + 0.015);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.22);
    o.connect(g).connect(ctx.destination);
    o.start(t);
    o.stop(t + 0.25);
  });
}
// 陪伴窗口里没有唤醒 / 休眠：见面时一直在听，静音、道别不响提示音
on('wake', () => { if (!companion) chime(true); });
on('sleep', () => { if (!companion) chime(false); });
on('meeting', (m: { on: boolean }) => { document.body.dataset.meeting = m.on ? 'on' : 'off'; });

// ---- 陪伴窗口：真人画面没连上时，顶上一个“连接”按钮（应用自己拉起显卡机上的服务，见 main/dh-launcher.ts） ----
if (companion) {
  const pill = document.getElementById('dh-pill') as HTMLButtonElement;
  let st: DhStatus = { state: 'off', canLaunch: false };
  const openedAt = performance.now();
  const paint = () => {
    const connected = avatar instanceof DigitalAvatar && avatar.ready();
    // 刚打开那两三秒本来就在连，别闪一下按钮
    pill.hidden = connected || (st.state === 'off' && performance.now() - openedAt < 3000);
    if (pill.hidden) return;
    pill.disabled = st.state === 'starting' || !st.canLaunch;
    pill.textContent = st.state === 'starting' ? st.detail ?? '正在连接…'
      : st.state === 'failed' ? `${st.detail ?? '没连上'} · 点这里重试`
      : st.state === 'running' ? '服务起来了，正在接上画面… · 点这里重连'
      : st.canLaunch ? '真人画面没连上 · 点这里连接'
      : '真人画面没连上（配置里没有 digitalHuman.launch，连不了）';
  };
  api.on('dh-status', (s: DhStatus) => { st = s; paint(); });
  void api.dhStatus().then((s) => { st = s; paint(); });
  setInterval(paint, 1000);
  pill.addEventListener('click', () => { st = { ...st, state: 'starting', detail: '正在连显卡机…' }; paint(); api.dhConnect(); });
}

// ---- 启动 ----
void api.settings().then((settings) => {
  digitalCfg = settings.digitalHuman;
  // 没配真人数字人服务就不显示“去见小雯”（陪伴模式离不开它）
  if (!digitalCfg) for (const id of ['companion', 'b-companion']) document.getElementById(id)?.style.setProperty('display', 'none');
  // 以会话的角色为准：窗口刚建时发来的换角色事件，页面还没加载完会收不到
  character = characterOf(settings.character);
  switchAvatar(settings.avatarStyle ?? 'anime', true); // 一定重建：启动时的角色可能是真人形象（小雯），开头那个动漫形象只是占位
  bargeThr = settings.bargeThresholdDb;
  document.title = settings.name;
  hydrateIcons();
  const ctx: Ctx = { api, settings, on: on as Ctx['on'], state: () => state, level: () => level, mic: () => micInfo };
  if (mode === 'bench') initBench(ctx); else initCompact(ctx);
  if (settings.error) emit('error', settings.error);
  emit('meeting', settings.meeting);
  // 切换窗口后，沿用当前状态（对话开着就继续采集）
  setState(settings.state);
  emit('state', settings.state);
  setMic(settings.mic);
  emit('mic', settings.mic);
});
