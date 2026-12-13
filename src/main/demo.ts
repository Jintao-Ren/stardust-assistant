/**
 * 演示模式（录 README 的演示 GIF 用）：STARDUST_DEMO=<脚本.json> npm run dev
 *
 * - 用一个临时的用户数据目录：没有聊天记录、记忆、声纹，画面里不会出现真实的个人信息。
 * - 真麦克风的声音不进会话；“用户说的话”用语音合成出来，按实时速度送进会话（和 e2e 一样），
 *   之后识别、字幕、她的回答和声音、工具调用都是真的。
 * - 边演示边用 capturePage 录自己的窗口（不需要系统的录屏权限，也录不到桌面上别的东西），
 *   帧存在脚本里 out 指定的目录，再用 scripts/frames-to-gif.swift 做成 GIF。
 *
 * 脚本格式见 scripts/demo/readme.json。
 */
import { app, type BrowserWindow } from 'electron';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AppConfig } from '../core/config';
import type { Session } from '../core/pipeline/session';
import { TtsClient } from '../core/volc/tts';

export interface DemoStep {
  /** 用户说的话 */
  say: string;
  /** 这一轮结束后再停多久（毫秒），默认 1500 */
  pauseMs?: number;
}
export interface DemoScript {
  /** 帧存到哪（相对仓库根目录），默认 out/demo-frames */
  out?: string;
  /** 每秒录几帧，默认 10 */
  fps?: number;
  /** 开始说第一句前先录多久（毫秒），默认 1500 */
  leadMs?: number;
  /** “用户”的音色，默认 tts.voice */
  voice?: string;
  steps: DemoStep[];
}

export const demoFile = process.env.STARDUST_DEMO;
let script: DemoScript | undefined;
if (demoFile) {
  script = JSON.parse(readFileSync(demoFile, 'utf8')) as DemoScript;
  // 要在任何人用 userData 之前换掉
  app.setPath('userData', mkdtempSync(path.join(os.tmpdir(), 'stardust-demo-')));
}

/** 演示时真麦克风不进会话 */
export const demoActive = () => !!script;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function runDemo(cfg: AppConfig, sess: Session, win: () => BrowserWindow | undefined): Promise<void> {
  const s = script;
  if (!s) return;
  const log = (t: string) => console.log(`[demo] ${t}`);
  const out = path.resolve(app.getAppPath(), s.out ?? 'out/demo-frames');
  mkdirSync(out, { recursive: true });

  // 先把所有的话合成好（缓存和 e2e 共用），演示时不卡
  const voice = s.voice ?? cfg.tts.voice ?? 'default';
  const tts = new TtsClient({ ...cfg.tts, voice }, 16000);
  const cache = path.join(app.getAppPath(), '.cache/e2e-speech');
  mkdirSync(cache, { recursive: true });
  const pcms: Uint8Array[] = [];
  for (const step of s.steps) {
    const file = path.join(cache, `${voice}.${createHash('sha1').update(step.say).digest('hex').slice(0, 16)}.pcm`);
    if (!existsSync(file)) writeFileSync(file, await synthesize(tts, step.say));
    pcms.push(new Uint8Array(readFileSync(file)));
  }
  log(`合成好 ${pcms.length} 句，开始录：${out}`);

  // 录窗口
  let frame = 0;
  let recording = true;
  const fps = s.fps ?? 10;
  const grab = async () => {
    while (recording) {
      const t0 = Date.now();
      const w = win();
      if (w && !w.isDestroyed()) {
        try {
          const img = await w.webContents.capturePage();
          writeFileSync(path.join(out, `f${String(frame++).padStart(5, '0')}.png`), img.toPNG());
        } catch { /* 窗口在换：跳过这一帧 */ }
      }
      await sleep(Math.max(0, 1000 / fps - (Date.now() - t0)));
    }
  };
  const grabbing = grab();

  const idle = () => !sess.busy && (sess.state === 'listening' || sess.state === 'idle');
  const waitFor = async (cond: () => boolean, ms: number) => { const t0 = Date.now(); while (!cond() && Date.now() - t0 < ms) await sleep(100); };

  await sleep(s.leadMs ?? 1500);
  for (const [i, step] of s.steps.entries()) {
    if (!sess.isActive) { await sess.wakeUp(); await waitFor(() => sess.state === 'listening', 10000); }
    log(`说：${step.say}`);
    await feed(sess, pcms[i]);
    // 等她开口、说完（工具可能要十几秒）
    await waitFor(() => !idle(), 8000);
    await waitFor(idle, 90000);
    await sleep(step.pauseMs ?? 1500);
  }
  recording = false;
  await grabbing;
  log(`录完：${frame} 帧（${fps} fps）在 ${out}`);
  log(`做成 GIF：swift scripts/frames-to-gif.swift ${out} out/demo.gif ${fps}`);
}

/** 按实时速度把音频以 200ms 一包送给会话，后面补 1.2 秒静音 */
async function feed(sess: Session, pcm: Uint8Array) {
  const CH = 6400;
  const total = new Uint8Array(pcm.length + 32 * 1200);
  total.set(pcm);
  for (let o = 0; o < total.length; o += CH) { sess.onMicAudio(total.slice(o, o + CH)); await sleep(200); }
}

async function synthesize(tts: TtsClient, text: string): Promise<Uint8Array> {
  await tts.warm();
  const s = tts.newSession();
  const bufs: Uint8Array[] = [];
  const done = new Promise<void>((res, rej) => { s.onEnd = res; s.onError = rej; });
  s.onAudio = (b) => bufs.push(b);
  s.sendText(text); s.finish();
  await done;
  const out = new Uint8Array(bufs.reduce((n, b) => n + b.length, 0));
  let o = 0; for (const b of bufs) { out.set(b, o); o += b.length; }
  return out;
}
