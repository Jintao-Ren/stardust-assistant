// 声纹校准录音页：按组引导你在不同条件下说话，每段保存为 16k WAV。
import { CLIP_POST_SEC, CLIP_PRE_SEC, type Stage } from '../core/speaker/calibration-plan';
import { encodeWav } from '../core/speaker/wav';
import { Mic } from './audio';

declare const cal: {
  init(): Promise<{ dir: string; stages: Stage[] }>;
  save(m: unknown): Promise<number>;
  quit(): void;
};

const $ = (id: string) => document.getElementById(id)!;
const RATE = 16000;
const CHUNK = 3200; // 200 ms
const AUTO_SILENCE_MS = 900;
const NO_SPEECH_MS = 9000;
const MAX_MS = 15000;

interface Run { stage: Stage; who?: string }
let runs: Run[] = [];
let runIdx = 0, promptIdx = 0;
let phase: 'mictest' | 'intro' | 'ready' | 'recording' | 'saved' | 'again' | 'done' = 'mictest';
let saved = 0, dir = '', totalPrompts = 0, doneCount = 0, otherCount = 1, lastOk = true;

// ---- 采集 ----
const pre: Int16Array[] = []; // 最近 3 块（600 ms），按键前的音频，用来估计底噪
let clip: Int16Array[] = [];
let rmsHist: number[] = [];
let stopping = false;
let recStart = 0, speechAt = 0, lastLoud = 0, noiseRms = 0, tailTimer: ReturnType<typeof setTimeout> | undefined, fixedTimer: ReturnType<typeof setTimeout> | undefined;

function onPcm(b: ArrayBuffer) {
  const c = new Int16Array(b);
  if (phase === 'recording') clip.push(c);
  pre.push(c);
  if (pre.length > Math.ceil(CLIP_PRE_SEC / 0.2)) pre.shift();
}

function onRms(v: number) {
  $('bar').style.width = `${Math.min(100, Math.sqrt(v) * 180)}%`;
  rmsHist.push(v);
  if (rmsHist.length > 60) rmsHist.shift();
  if (phase !== 'recording' || stopping) return;
  const run = runs[runIdx], now = performance.now();
  if (run.stage.manualStop || run.stage.fixedSec) { if (now - recStart > MAX_MS + 10000) stopRecording(); return; }
  const thr = Math.max(0.012, noiseRms * 4);
  if (v > thr) { if (!speechAt) speechAt = now; lastLoud = now; }
  if (speechAt && now - lastLoud > AUTO_SILENCE_MS && now - speechAt > 400) stopRecording();
  else if (!speechAt && now - recStart > NO_SPEECH_MS) stopRecording();
  else if (now - recStart > MAX_MS) stopRecording();
}

function startRecording() {
  const med = [...rmsHist].sort((a, b) => a - b)[Math.floor(rmsHist.length / 2)] ?? 0;
  noiseRms = med;
  clip = [...pre];
  recStart = performance.now(); speechAt = 0; lastLoud = 0; stopping = false;
  phase = 'recording';
  const st = runs[runIdx].stage;
  if (st.fixedSec) fixedTimer = setTimeout(stopRecording, st.fixedSec * 1000);
  render();
}

function stopRecording() {
  if (phase !== 'recording' || stopping) return; // 收尾的 0.5 秒里不会重复触发
  stopping = true;
  clearTimeout(fixedTimer);
  const heard = speechAt > 0 || !!runs[runIdx].stage.manualStop || !!runs[runIdx].stage.fixedSec;
  // 再收 0.5 秒尾巴（用来估计信噪比，也避免截掉句尾）
  tailTimer = setTimeout(() => { void finishClip(heard); }, CLIP_POST_SEC * 1000);
  $('status').innerHTML = '<span class="rec">● 收尾…</span>';
}

async function finishClip(heard: boolean) {
  const n = clip.reduce((s, c) => s + c.length, 0);
  const f = new Float32Array(n);
  let o = 0;
  for (const c of clip) for (let i = 0; i < c.length; i++) f[o++] = c[i] / 32768;
  phase = 'saved';
  lastOk = heard;
  if (!heard) { $('status').innerHTML = '<span class="warn">没听到声音，按 <kbd>R</kbd> 重录</span>'; $('keys').innerHTML = keysFor('saved'); return; }
  const { stage, who } = runs[runIdx];
  const file = `${stage.id}${who ? `-${who}` : ''}-${String(promptIdx + 1).padStart(2, '0')}.wav`;
  saved = await cal.save({ file, role: stage.role, condition: stage.condition, kind: stage.kind, who, prompt: stage.prompts[promptIdx], sec: n / RATE, noiseRms, wav: encodeWav(f) });
  $('status').innerHTML = `<span class="ok">已保存 ✓</span>　（${(n / RATE).toFixed(1)} 秒，背景电平 ${noiseRms.toFixed(3)}）`;
  render();
}

// ---- 流程 ----
const keysFor = (p: typeof phase) => ({
  mictest: '<kbd>空格</kbd> 开始　<kbd>Q</kbd> 退出',
  intro: '<kbd>空格</kbd> 开始这一组　<kbd>S</kbd> 跳过（仅限可选的组）　<kbd>Q</kbd> 结束并分析',
  ready: '<kbd>空格</kbd> 开始录这一句　<kbd>Q</kbd> 结束并分析',
  recording: '说完后自动停止；背景有声音的组请按 <kbd>空格</kbd> 结束这一句',
  saved: '<kbd>空格</kbd> 下一句（立即开始录）　<kbd>R</kbd> 重录这一句　<kbd>Q</kbd> 结束并分析',
  again: '<kbd>A</kbd> 再请一位帮忙　<kbd>Enter</kbd> 不用了，继续',
  done: '<kbd>Enter</kbd> 关闭窗口（随后自动分析）',
}[p]);

function render() {
  const run = runs[runIdx];
  $('prog').firstElementChild!.setAttribute('style', `width:${totalPrompts ? (doneCount / totalPrompts) * 100 : 0}%`);
  $('count').textContent = saved ? `已录 ${saved} 段` : '';
  $('keys').innerHTML = keysFor(phase);
  if (phase === 'mictest') {
    $('stage').textContent = '声纹校准'; $('title').textContent = '先试一下麦克风';
    $('prompt').textContent = '随便说句话，看看下面的电平条在动吗';
    $('info').textContent = `一共约 ${totalPrompts} 段录音，十来分钟。目的：用你自己的声音和你家里的真实环境，测出声纹识别的真实分数，得到可靠的阈值。\n录音只保存在这台电脑的 ${dir}，不上传。`;
    $('status').textContent = ''; return;
  }
  if (phase === 'done') {
    $('stage').textContent = '完成'; $('title').textContent = '录完了，谢谢！'; $('prompt').textContent = '';
    $('info').textContent = `共保存 ${saved} 段录音（${dir}）。\n关闭窗口后会自动开始分析，并给出推荐阈值。`; $('status').textContent = ''; return;
  }
  if (phase === 'again') {
    $('stage').textContent = '另一个人'; $('title').textContent = '还有其他人可以帮忙吗？'; $('prompt').textContent = '';
    $('info').textContent = '多一个人的冒认数据，阈值会更可靠。家里每多一位成员，就多一份把握。'; $('status').textContent = ''; return;
  }
  const st = run.stage;
  $('stage').textContent = `${st.title}${run.who ? `（${run.who}）` : ''}`;
  if (phase === 'intro') {
    $('title').textContent = st.title; $('prompt').textContent = ''; $('info').textContent = st.instruction; $('status').textContent = ''; return;
  }
  $('title').textContent = `${st.title}　${promptIdx + 1} / ${st.prompts.length}`;
  $('prompt').textContent = st.prompts[promptIdx];
  $('info').textContent = '';
  if (phase === 'recording') $('status').innerHTML = `<span class="rec">● 录音中${st.fixedSec ? `（${st.fixedSec} 秒，不用说话）` : ''}</span>`;
  else if (phase === 'ready') $('status').textContent = '准备好就按空格';
}

function nextRun() {
  runIdx++; promptIdx = 0;
  // 另一个人的两组录完后，问是否还要再录一位
  const prev = runs[runIdx - 1];
  if (prev?.stage.id === 'other-tv') { phase = 'again'; render(); return; }
  gotoStage();
}

function gotoStage() {
  if (runIdx >= runs.length) { phase = 'done'; render(); return; }
  phase = 'intro'; render();
}

function addAnotherPerson() {
  otherCount++;
  const who = `他人${otherCount}`;
  const base = runs.filter((r) => r.stage.id === 'other-quiet' || r.stage.id === 'other-tv').slice(0, 2);
  const add = base.map((r) => ({ stage: r.stage, who }));
  runs.splice(runIdx, 0, ...add);
  totalPrompts += add.reduce((n, r) => n + r.stage.prompts.length, 0);
}

addEventListener('keydown', (e) => {
  const k = e.key;
  if (k === 'q' || k === 'Q') { if (phase === 'mictest') cal.quit(); else if (phase !== 'done') { phase = 'done'; render(); } return; }
  if (phase === 'mictest' && k === ' ') { gotoStage(); e.preventDefault(); return; }
  if (phase === 'done' && k === 'Enter') { cal.quit(); return; }
  if (phase === 'again') {
    if (k === 'a' || k === 'A') { addAnotherPerson(); gotoStage(); } else if (k === 'Enter') gotoStage();
    return;
  }
  const run = runs[runIdx];
  if (phase === 'intro') {
    if (k === ' ') { phase = 'ready'; render(); e.preventDefault(); }
    else if ((k === 's' || k === 'S') && run.stage.optional) {
      if (run.stage.id === 'other-quiet') { doneCount += run.stage.prompts.length + (runs[runIdx + 1]?.stage.prompts.length ?? 0); runIdx += 2; promptIdx = 0; gotoStage(); }
      else { doneCount += run.stage.prompts.length; nextRun(); }
    }
    return;
  }
  if (phase === 'ready' && k === ' ') { startRecording(); e.preventDefault(); return; }
  if (phase === 'recording' && k === ' ') { stopRecording(); e.preventDefault(); return; }
  if (phase === 'saved') {
    if (k === 'r' || k === 'R') { startRecording(); return; }
    if (k === ' ') {
      e.preventDefault();
      if (!lastOk) { startRecording(); return; } // 没录到声音，不能跳过
      doneCount++;
      if (promptIdx + 1 < run.stage.prompts.length) { promptIdx++; startRecording(); } else nextRun();
    }
  }
});

(async () => {
  const init = await cal.init();
  dir = init.dir;
  runs = init.stages.map((stage) => ({ stage, who: stage.role === 'other' ? '他人1' : undefined }));
  totalPrompts = init.stages.reduce((n, s) => n + s.prompts.length, 0);
  await new Mic().start(onPcm, onRms);
  render();
})();
