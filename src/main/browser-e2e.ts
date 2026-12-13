// 浏览器控制的端到端测试（需要 Electron，会在屏幕上开一个静音的浏览器窗口）：npm run e2e:browser
// ① 不经过模型，直接驱动：B站搜索 → 点一个视频 → 播放 → 全屏 → 退出全屏
// ② 真实模型：一句话完成“去B站搜最新的影视剧视频，播放并全屏”
// ③ 微信读书：识别 canvas 上的正文、翻页（E2E_ONLY=读书）
// ④ 微信读书 + 真实模型：找书、读给我听、插话停下（E2E_ONLY=weread，较慢）
import { app } from 'electron';
import path from 'node:path';
import { loadConfig } from '../core/config';
import { Session } from '../core/pipeline/session';
import { describePage, describeVideo } from '../core/tools/browser';
import { AssistantBrowser } from './browser';
import { platform } from '../core/platform';

let failed = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? '✓' : '✗'} ${msg}`); if (!ok) failed++; };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const only = process.env.E2E_ONLY ?? '';

async function direct() {
  console.log('\n── ① 直接驱动');
  const b = new AssistantBrowser({ muted: true });
  try {
    const page = await b.open(`https://search.bilibili.com/all?keyword=${encodeURIComponent('影视剧')}&order=pubdate`);
    const videos = page.items.filter((i) => i.kind === 'link' && /bilibili\.com\/video\/BV/.test(i.href ?? ''));
    check(videos.length >= 5, `搜索页读到 ${videos.length} 个视频链接（共 ${page.items.length} 个元素）`);
    console.log(describePage({ ...page, items: page.items.slice(0, 12) }).split('\n').map((l) => `    ${l}`).join('\n'));
    const target = videos[0];
    if (!target) return;
    const vp = await b.click(target.id);
    check(/\/video\/BV/.test(vp.url), `点击后进入视频页：${vp.title}`);
    await sleep(2500);
    let v = await b.video('status');
    if (v?.paused) v = await b.video('play');
    check(!!v && !v.paused, `视频在播放：${describeVideo(v)}`);
    check(b.status().videoPlaying === true, '窗口知道视频在播放（media-started-playing）');
    // 媒体避让：她说话时把视频压低到两成，说完恢复原音量
    const vol = () => (b as any).wc.executeJavaScript(`document.querySelector('video')?.volume`) as Promise<number>;
    const v0 = await vol();
    await b.duck(0.2);
    const v1 = await vol();
    check(Math.abs(v1 - v0 * 0.2) < 0.01, `压低视频音量：${v0} → ${v1}`);
    await b.duck(0.2); // 重复压不会越压越低
    check(Math.abs((await vol()) - v1) < 0.01, '重复压低不会越来越小');
    await b.duck(null);
    check(Math.abs((await vol()) - v0) < 0.01, `恢复原音量：${await vol()}`);
    v = await b.video('fullscreen');
    check(!!v?.fullscreen, `全屏：${describeVideo(v)}`);
    await sleep(1500);
    v = await b.video('exit_fullscreen');
    check(!!v && !v.fullscreen, `退出全屏：${describeVideo(v)}`);
  } catch (e) {
    check(false, `异常：${(e as Error).message}`);
  } finally {
    await sleep(1200); // 退出全屏的动画
    b.close();
  }
}

async function withModel() {
  console.log('\n── ② 真实模型');
  const cfg = loadConfig(path.join(process.cwd(), 'config/volc.local.json'));
  const b = new AssistantBrowser({ muted: true });
  const events: { ch: string; data: any }[] = [];
  const session = new Session(cfg, { emit: (ch, data) => events.push({ ch, data }) }, { browser: b, proactiveTickMs: 0 });
  try {
    const t0 = Date.now();
    await session.say('打开浏览器，去B站给我搜一个影视剧风格的最新的视频，播放，然后全屏', false);
    const tools = session.entries.filter((e) => e.kind === 'tool').map((e) => `${e.tool?.name}${e.tool?.status === 'done' ? '' : `(${e.tool?.status})`}`);
    console.log(`    工具：${tools.join(' → ')}（${((Date.now() - t0) / 1000).toFixed(1)} 秒）`);
    const reply = [...events].reverse().find((e) => e.ch === 'caption' && e.data.role === 'assistant')?.data.text;
    console.log(`    回复：${reply}`);
    const v = await b.video('status');
    check(/bilibili\.com\/video\//.test(b.status().url ?? ''), `停在 B站视频页：${b.status().title}`);
    check(!!v && !v.paused, `视频在播放：${describeVideo(v)}`);
    check(!!v?.fullscreen, '已全屏');
    if (v?.fullscreen) { await b.video('exit_fullscreen'); await sleep(1200); }
  } catch (e) {
    check(false, `异常：${(e as Error).message}`);
  } finally {
    b.close();
    session.dispose();
  }
}

const ocr = platform().ocr;

async function wereadDirect() {
  console.log('\n── ③ 微信读书：识别正文、翻页');
  const b = new AssistantBrowser({ muted: true, ocr });
  try {
    await b.open('https://weread.qq.com/web/reader/33332bf05cbba0333b1efb4'); // 《活着》，不登录也能读自序
    await sleep(2500);
    for (let i = 0; i < 3; i++) await b.turnPage('next'); // 封面 → 版权 → 自序
    const p1 = await b.pageText();
    check(p1.paged && p1.text.length > 200, `读出画在 canvas 上的正文（${p1.text.length} 字）：${p1.text.slice(0, 40)}…`);
    const how = await b.turnPage('next');
    const p2 = await b.pageText();
    check(how === 'button' && p2.text.length > 200 && p2.text.slice(0, 50) !== p1.text.slice(0, 50), `点“下一页”后是新的一页：${p2.text.slice(0, 40)}…`);
  } catch (e) {
    check(false, `异常：${(e as Error).message}`);
  } finally { b.close(); }
}

async function wereadModel() {
  console.log('\n── ④ 微信读书 + 真实模型：找书、读给我听、插话停下');
  const cfg = loadConfig(path.join(process.cwd(), 'config/volc.local.json'));
  const b = new AssistantBrowser({ muted: true, ocr });
  const events: { ch: string; data: any }[] = [];
  let session: Session;
  // 模拟渲染进程：合成结束 200ms 后报告“播完了”，朗读才会往下翻
  session = new Session(cfg, { emit: (ch, data: any) => { events.push({ ch, data }); if (ch === 'tts-end') setTimeout(() => { session.onPlaybackState(false); session.onPlaybackDone(data.turn); }, 200); } }, { browser: b, proactiveTickMs: 0 });
  const readings = () => session.entries.filter((e) => e.id.startsWith('r') && e.kind === 'assistant').map((e) => e.text);
  try {
    await session.start();
    const t0 = Date.now();
    void session.say('打开微信读书，找余华的《活着》，从自序开始读给我听');
    const t = Date.now();
    while (readings().length < 2 && Date.now() - t < 240_000) await sleep(500);
    const tools = session.entries.filter((e) => e.kind === 'tool').map((e) => e.tool?.name);
    console.log(`    工具：${tools.join(' → ')}（到第 2 页 ${((Date.now() - t0) / 1000).toFixed(0)} 秒）`);
    check(readings().length >= 2, `连着读了两页：${readings().join(' | ')}`);
    const spoken = events.filter((e) => e.ch === 'caption' && e.data.role === 'assistant').map((e) => String(e.data.text)).filter((x) => x.length > 40);
    console.log(`    读出来的开头：${spoken.slice(0, 2).map((x) => x.slice(0, 30)).join(' / ')}`);
    await session.say('停一下', false);
    const n = readings().length;
    await sleep(4000);
    check(readings().length === n && /停下/.test(session.selfStatus()), '插话后停下');
    const toolsBefore = session.entries.filter((e) => e.kind === 'tool').length;
    await session.say('刚才读的这段，作者想说什么？', false);
    const answer = [...events].reverse().find((e) => e.ch === 'caption' && e.data.role === 'assistant')?.data.text ?? '';
    const looked = session.entries.filter((e) => e.kind === 'tool').slice(toolsBefore).map((e) => e.tool?.name);
    check(/现实|作家|真实/.test(answer) && !/框架|没读到|读不到/.test(answer), `打断后能讲刚才读的内容（工具：${looked.join(',') || '无'}）：${answer}`);
  } catch (e) {
    check(false, `异常：${(e as Error).message}`);
  } finally { b.close(); session.dispose(); }
}

app.whenReady().then(async () => {
  if (!only || only.includes('直接')) await direct();
  if (!only || only.includes('模型')) await withModel();
  if (!only || only.includes('读书')) await wereadDirect();
  // 很慢（要真的读两页），只在 E2E_ONLY=weread 时跑
  if (only.includes('weread')) await wereadModel();
  console.log(failed ? `\n${failed} 项失败` : '\n全部通过');
  app.exit(failed ? 1 : 0);
});
app.on('window-all-closed', () => { /* 测试自己决定何时退出 */ });
