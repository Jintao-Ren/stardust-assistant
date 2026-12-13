// 桌面感知（离线）：在干嘛的时间线、离开、开会全屏不打扰、敏感应用、看屏幕工具（假的桌面和看图模型）。npm run e2e awareness-test
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ActivityTracker, cleanTitle, hostOf } from '../src/core/awareness/activity';
import { visionConfig } from '../src/core/awareness/vision';
import { AwarenessModule } from '../src/core/pipeline/modules/awareness';
import { parseHelper, parseTab } from '../src/core/platform/darwin/desktop';
import { Notice, type DesktopControl, type WindowLook } from '../src/core/platform';
import { Switches, switchDefaults, switchKeyOf } from '../src/core/pipeline/switches';
import { unrequested } from '../src/core/tools/intent';
import type { SessionHost } from '../src/core/pipeline/host';
import type { AppConfig } from '../src/core/config';

let fails = 0;
const check = (name: string, ok: boolean, detail = '') => { if (!ok) fails++; console.log(`${ok ? '✓' : '✗'} ${name}${detail ? '：' + detail : ''}`); };
const MIN = 60_000;

// ---- 小工具 ----
check('标题去掉浏览器后缀', cleanTitle('Rust 所有权详解 - 知乎 - Google Chrome', 'Google Chrome') === 'Rust 所有权详解 - 知乎');
check('标题去掉应用名后缀', cleanTitle('session.ts — stardust-assistant — Visual Studio Code', 'Visual Studio Code') === 'session.ts — stardust-assistant');
check('标题就是应用名时不要', cleanTitle('微信', '微信') === undefined);
check('域名', hostOf('https://www.bilibili.com/video/BV1xx') === 'bilibili.com' && hostOf('chrome://newtab') === undefined && hostOf('file:///Users/a/b.pdf') === '本地文件');

// ---- 时间线 ----
{
  const t = new ActivityTracker();
  const t0 = Date.UTC(2026, 10, 7, 6, 0);
  for (let i = 0; i <= 20; i++) t.observe({ app: 'Code', bundle: 'com.microsoft.VSCode', title: i < 10 ? 'session.ts — ivy' : 'awareness.ts — ivy' }, t0 + i * MIN);
  for (let i = 21; i <= 26; i++) t.observe({ app: 'Google Chrome', bundle: 'com.google.Chrome', title: 'Swift AXUIElement - Stack Overflow', url: 'https://stackoverflow.com/q/1' }, t0 + i * MIN);
  check('同一应用换标题算一段', t.segments.length === 2, String(t.segments.length));
  check('记下这一段里看过的标题', t.segments[0].titles.join('|') === 'session.ts — ivy|awareness.ts — ivy');
  const d = t.describe(t0 + 26 * MIN)!;
  check('说此刻在干嘛（应用、标题、网站、多久）', /Google Chrome/.test(d) && /Stack Overflow/.test(d) && /stackoverflow\.com/.test(d) && /5 分钟/.test(d), d);
  check('说之前在干嘛', /之前/.test(d) && /Code/.test(d) && /awareness\.ts/.test(d) && /21 分钟/.test(d), d);
  check('太久没看到就不作数', t.describe(t0 + 40 * MIN) === undefined);

  t.observe({ app: '微信', bundle: 'com.tencent.xinWeChat', title: '文件传输助手' }, t0 + 31 * MIN);
  check('换了应用：新的一段', t.current?.app === '微信' && !/没碰|离开|不在电脑前/.test(t.describe(t0 + 31 * MIN)!));
  t.observe({ app: '微信', title: 'y' }, t0 + 120 * MIN);
  check('时间线只留最近一段', t.segments[0].start >= t0 + 31 * MIN, String(t.segments.length));
}

// ---- 隐私：密码应用、无痕窗口 ----
{
  const t = new ActivityTracker();
  t.observe({ app: '1Password', bundle: 'com.1password.1password', title: '招商银行 登录' }, 1000);
  check('密码应用不记标题', !t.current?.title && !/招商/.test(t.describe(1000)!), t.describe(1000));
  t.observe({ app: 'Google Chrome', bundle: 'com.google.Chrome', title: '某某私密页面', url: 'https://secret.example.com/', private: true }, 2000);
  check('无痕窗口不记标题和网址', !t.current?.title && !t.current?.host && !/secret|私密/.test(t.describe(2000)!), t.describe(2000));
}

// ---- 开会、全屏：不主动开口 ----
{
  const t = new ActivityTracker();
  t.observe({ app: '腾讯会议', bundle: 'com.tencent.meeting', title: '腾讯会议' }, 1000);
  check('开会时不适合开口', t.busyReason(2000) === '用户在开会');
  t.observe({ app: 'IINA', bundle: 'com.colliderli.iina', title: '电影.mkv', fullscreen: true }, 3000);
  check('全屏时不适合开口', t.busyReason(4000) === '用户在全屏用应用');
  t.observe({ app: 'Code', title: 'a.ts' }, 5000);
  check('普通情况可以开口', t.busyReason(6000) === undefined);
}

// ---- 原生小工具和 AppleScript 的输出 ----
{
  const p = parseHelper('{"ok":true,"axTrusted":true,"screenOK":false,"app":"预览","bundle":"com.apple.Preview","pid":42,"windowId":7,"title":"合同.pdf","document":"file:///Users/me/%E5%90%88%E5%90%8C.pdf","selection":"第三条"}');
  check('解析最前面的窗口', p.win?.app === '预览' && p.win.windowId === 7 && p.win.selection === '第三条' && p.access.accessibility && !p.access.screen);
  check('文件网址转成路径', p.win?.document === '/Users/me/合同.pdf', p.win?.document);
  check('没有窗口', parseHelper('{"ok":true,"axTrusted":false,"screenOK":false}').win === undefined);
  const tab = parseTab('https://github.com/x\nx/y: repo\nincognito\n');
  check('解析浏览器标签页', tab?.url === 'https://github.com/x' && tab.title === 'x/y: repo' && tab.private === true);
  check('没有窗口的浏览器', parseTab('') === undefined);
}

// ---- 开关、看图模型 ----
{
  const cfg = { dsh: { apiKey: 'x' } } as AppConfig;
  check('桌面感知默认关', switchDefaults(cfg).awareness === false && switchDefaults({ ...cfg, awareness: { enabled: true } }).awareness === true);
  check('“打开桌面感知”认得出开关', switchKeyOf('桌面感知') === 'awareness' && switchKeyOf('感知') === 'awareness');
  check('豆包 seed 能看图，直接用它', visionConfig({ llm: { baseUrl: 'b', apiKey: 'k', model: 'doubao-seed-2.1-lite' } } as AppConfig)?.model === 'doubao-seed-2.1-lite');
  check('DeepSeek 不能看图', visionConfig({ llm: { baseUrl: 'b', apiKey: 'k', model: 'deepseek-v4-flash' } } as AppConfig) === undefined);
  check('单独配的 vision 优先；false 不看图', visionConfig({ llm: { baseUrl: 'b', apiKey: 'k', model: 'gpt-4o' }, vision: { baseUrl: 'v', apiKey: 'k', model: 'qwen-vl-max' } } as AppConfig)?.model === 'qwen-vl-max' && visionConfig({ llm: { baseUrl: 'b', apiKey: 'k', model: 'gpt-4o' }, vision: false } as AppConfig) === undefined);
  check('看屏幕：闲聊时拦住', !!unrequested('look_at_screen', {}, '嗯，好的。') && !!unrequested('look_at_screen', {}, '哦，原来是这样。'));
  check('看屏幕：指着东西问时放行', !unrequested('look_at_screen', {}, '这个是什么意思') && !unrequested('look_at_screen', {}, '帮我看看这个报错'));
}

// ---- 模块：定时看一眼、看屏幕工具（假的桌面）----
function setup(o: { win?: WindowLook; ax?: boolean; screen?: boolean; tab?: { url: string; title?: string; private?: boolean }; describe?: boolean; ocr?: string; on?: boolean; watchIdleMs?: number } = {}) {
  const calls: string[] = [];
  const events: { ch: string; data: unknown }[] = [];
  const desktop: DesktopControl = {
    front: async () => { calls.push('front'); return { win: o.win, access: { accessibility: o.ax ?? true, screen: o.screen ?? true } }; },
    look: async (_p, opts) => { calls.push(`look ${opts?.textLimit ?? ''}`); return { win: o.win, access: { accessibility: o.ax ?? true, screen: o.screen ?? true } }; },
    capture: async (id) => { calls.push(`capture ${id}`); if (o.screen === false) throw new Notice('截不了屏幕：还没有“录屏与系统录音”权限。'); },
    browserTab: async (b) => { calls.push(`tab ${b}`); return o.tab; },
    finderSelection: async () => ['/Users/me/Desktop/报告.pdf'],
    clipboard: async () => 'hello world',
  };
  const switches = new Switches(switchDefaults({ dsh: { apiKey: 'x' }, awareness: { enabled: o.on ?? false } } as AppConfig));
  const host = { cfg: { dsh: { apiKey: 'x' }, awareness: { pollMs: 3_600_000 } }, opts: {}, switches, turnText: '', link: { emit: (ch: string, data: unknown) => events.push({ ch, data }) } } as unknown as SessionHost;
  const m = new AwarenessModule(host, {
    desktop, selfPid: 1, watchIdleMs: o.watchIdleMs,
    describe: o.describe ? async (_f, q, hint) => { calls.push(`describe ${hint} | ${q}`); return '这是终端里的一个报错：permission denied。'; } : undefined,
    ocr: async () => { calls.push('ocr'); return [o.ocr ? o.ocr.split('\n').map((text) => ({ text, x: 0, y: 0, w: 1, h: 0.1 })) : []]; },
  });
  const tool = m.tools()[0];
  const ctx = { signal: new AbortController().signal } as any;
  const run = (a: any) => tool.run(a, ctx);
  const watch = (a: any) => m.tools()[1].run(a, ctx);
  return { m, switches, calls, events, run, watch, tool, say: (t: string) => { (host as any).turnText = t; } };
}

{
  const s = setup({ win: { app: 'Google Chrome', bundle: 'com.google.Chrome', pid: 9, windowId: 3, title: 'Rust 所有权' }, tab: { url: 'https://zhihu.com/q/1' } });
  await s.m.poll();
  check('桌面感知关着：不看、不给背景', s.calls.length === 0 && s.m.context() === undefined, s.calls.join(','));
  s.switches.set('awareness', true);
  await new Promise((r) => setTimeout(r, 10));
  check('打开后马上看一眼，浏览器问一下网址', s.calls.includes('front') && s.calls.includes('tab com.google.Chrome'), s.calls.join(','));
  s.say('今天好累啊');
  check('平常聊天：不给电脑上的事', s.m.context() === undefined);
  s.say('');
  check('她自己开口（主动搭话）：不给', s.m.context() === undefined);
  s.say('我刚才在电脑上看的那个是什么来着');
  check('提到电脑上的事：才给在干嘛', /Rust 所有权/.test(s.m.context() ?? '') && /zhihu\.com/.test(s.m.context() ?? ''), s.m.context());
  s.say('我在这个网页上待了多久了');
  check('问网页待了多久：也给', /Rust 所有权/.test(s.m.context() ?? ''));
  const before = s.calls.filter((c) => c.startsWith('tab')).length;
  await s.m.poll();
  check('标题没变不再问网址', s.calls.filter((c) => c.startsWith('tab')).length === before);
  s.switches.set('awareness', false);
  check('关掉后清空记下的', s.m.tracker.segments.length === 0 && s.m.context() === undefined);
  s.m.dispose();
}

{
  const s = setup({ win: { app: '终端', bundle: 'com.apple.Terminal', pid: 9, windowId: 5, title: 'zsh', selection: 'rm: /x: Permission denied' }, describe: true });
  const r = await s.run({ question: '这个报错什么意思' });
  check('有选中的文字：直接看选中的，不截图', /Permission denied/.test(r) && /终端/.test(r) && !s.calls.some((c) => c.startsWith('capture')), r);
  check('看屏幕不受开关限制（用户当场叫的）', s.switches.get('awareness') === false);
  const w = await s.run({ question: '这个报错什么意思', source: 'window' });
  check('看整个窗口：截图给看图模型，带上问题', s.calls.includes('capture 5') && s.calls.some((c) => c.startsWith('describe 终端 - zsh | 这个报错什么意思')) && /permission denied/.test(w), s.calls.join(','));
}

{
  const s = setup({ win: { app: 'Xcode', pid: 9, windowId: 6, title: 'main.swift', text: 'error: cannot find type Foo' }, describe: false, screen: false });
  const r = await s.run({ question: '这个错误怎么改' });
  check('没录屏权限：用辅助功能读到的字，并说缺权限', /cannot find type Foo/.test(r) && /录屏/.test(r), r);
}

{
  const s = setup({ win: { app: '微信读书', pid: 9, windowId: 8, title: '三体' }, describe: false, ocr: '第一章\n科学边界' });
  const r = await s.run({ question: '这段讲了啥' });
  check('没有看图模型、窗口里读不到字：截图做文字识别', s.calls.includes('ocr') && /科学边界/.test(r), r);
}

{
  const s = setup({ win: { app: '1Password', bundle: 'com.1password.1password', pid: 9, windowId: 9, title: '银行' }, describe: true });
  const r = await s.run({ question: '这是什么' });
  check('密码应用：不看', /不看/.test(r) && !s.calls.some((c) => c.startsWith('capture')), r);
}

{
  const s = setup({ win: { app: 'Google Chrome', bundle: 'com.google.Chrome', pid: 9, windowId: 3, title: 'x' }, tab: { url: 'https://secret.example.com', private: true }, describe: true });
  const r = await s.run({ question: '这页讲了啥' });
  check('无痕窗口：不说网址', !/secret\.example/.test(r) && /无痕/.test(r), r);
}

{
  const s = setup({ win: { app: 'x', pid: 9 } });
  check('剪贴板', /hello world/.test(await s.run({ question: '我复制的', source: 'clipboard' })));
  check('访达选中的文件', /报告\.pdf/.test(await s.run({ question: '这个文件', source: 'finder' })) );
  const n = setup({ win: undefined });
  check('没有窗口', /没看到/.test(await n.run({ question: '这是什么' })));
  const ax = setup({ win: { app: 'Notes', pid: 9 }, ax: false });
  check('没有辅助功能权限：说清楚', /辅助功能/.test(await ax.run({ question: '这个' })));
}

// ---- 文字优先：字够了不截图、读窗口对应文件的全文、内容没变不重看 ----
{
  const resume = '简历\n张三 · 产品经理\n工作经历\n2021–2024 某科技公司 负责智能音箱的语音交互设计，带 5 人小组，日活从 20 万做到 80 万。\n'.repeat(6);
  const win: WindowLook = { app: 'Pages', bundle: 'com.apple.iWork.Pages', pid: 9, windowId: 11, title: '简历.pages', text: resume };
  const s = setup({ win, describe: true });
  const r = await s.run({ question: '我这段工作经历写得怎么样' });
  check('看屏幕时多读一些字（放宽到能放下一份简历）', s.calls.some((c) => /^look \d{5}/.test(c)), s.calls.join(','));
  check('窗口里字够多：直接用原文，不截图', /日活从 20 万做到 80 万/.test(r) && !s.calls.some((c) => c.startsWith('capture')), s.calls.join(','));
  const again = await s.run({ question: '那第二句呢' });
  check('内容没变：不重看，说没变化', /没有变化/.test(again) && !/日活/.test(again), again);
  win.text = resume + '\n新加的一句：主导了车载语音项目。';
  const changed = await s.run({ question: '改好了，你再看看' });
  check('内容变了：重新看到新的', /车载语音/.test(changed), changed);
  const look = await s.run({ question: '排版好看吗' });
  check('问排版、样子：照样截图给看图模型', s.calls.includes('capture 11') && /你看了一眼窗口截图/.test(look), s.calls.join(','));
}

{
  const dir = mkdtempSync(path.join(tmpdir(), 'ivy-aw-'));
  const file = path.join(dir, '简历.md');
  writeFileSync(file, '# 李四\n\n## 项目经历\n' + '负责推荐系统的召回优化，点击率提升 12%。\n'.repeat(30) + '\n## 教育\n北京大学 计算机科学 2018');
  const s = setup({ win: { app: 'Typora', pid: 9, windowId: 12, title: '简历.md', document: file, text: '文件 编辑 段落\n# 李四' }, describe: true });
  const r = await s.run({ question: '帮我看看我的教育经历' });
  check('窗口里只读到一部分：读窗口对应文件的全文', /北京大学 计算机科学/.test(r) && /存盘的版本/.test(r) && !s.calls.some((c) => c.startsWith('capture')), r.slice(0, 200));
  rmSync(dir, { recursive: true, force: true });
}

// ---- 权限：每次进入对话重新查，别凭以前没看成就说没权限 ----
{
  const s = setup({ win: { app: 'Code', pid: 9, windowId: 3 }, screen: false });
  check('还没查过权限：不说', s.m.status() === undefined);
  await s.m.checkAccess();
  check('缺录屏：如实说缺哪个', /没有录屏/.test(s.m.status() ?? '') && /有辅助功能/.test(s.m.status() ?? ''), s.m.status());
  const ok = setup({ win: { app: 'Code', pid: 9, windowId: 3 } });
  ok.m.onConversationStart();
  await new Promise((r) => setTimeout(r, 10));
  check('进入对话时查过、都有：告诉她能看，以前没看成的已经过去了', /都有/.test(ok.m.status() ?? '') && /已经过去/.test(ok.m.status() ?? ''), ok.m.status());
  check('问“你能看到我屏幕吗”“现在能看了吗”：放行去看', !unrequested('look_at_screen', {}, '你能看得到我屏幕吗？') && !unrequested('look_at_screen', {}, '现在能看到了吗'));
}

// ---- 一起看：开始、不用每句都说“这个”、结束、没说话自动结束 ----
check('一起看：用户叫她看着时放行', !unrequested('watch_screen', { action: 'start' }, '你看着我写简历吧') && !unrequested('watch_screen', { action: 'stop' }, '好了，不用了'));
check('一起看：随口应一声不开始', !!unrequested('watch_screen', { action: 'start' }, '嗯嗯，对的。'));
{
  const win: WindowLook = { app: 'Microsoft Word', bundle: 'com.microsoft.Word', pid: 9, windowId: 13, title: '求职信.docx', text: '尊敬的招聘负责人：\n'.repeat(40) };
  const s = setup({ win, describe: true, watchIdleMs: 60 });
  check('没在一起看：看屏幕照常要用户指着说', !s.m.allowTool('look_at_screen') && s.m.status() === undefined);
  s.say('你看着我写求职信吧');
  const r = await s.watch({ action: 'start', question: '一起写求职信' });
  check('开始一起看：先看一眼，告诉界面在看', /开始和用户一起看/.test(r) && /尊敬的招聘负责人/.test(r) && s.events.some((e) => e.ch === 'watching' && e.data === true), r.slice(0, 120));
  check('一起看时：这句话没说“这个”也能看屏幕', s.m.allowTool('look_at_screen') && !s.m.allowTool('set_volume'));
  s.say('开头会不会太客套了');
  check('一起看时：背景里提醒她先看再答，说上次看的是哪个窗口', /一起看屏幕/.test(s.m.context() ?? '') && /求职信\.docx/.test(s.m.context() ?? ''), s.m.context());
  check('她自己知道在一起看', /一起看他的屏幕/.test(s.m.status() ?? ''));
  s.say('');
  check('她自己开口的轮次：不给一起看的提醒', !/一起看屏幕/.test(s.m.context() ?? ''));
  await s.m.peek();
  s.say('第二段呢');
  check('一起看时：他没改过，就告诉她按上次看的答', /没改过/.test(s.m.context() ?? ''), s.m.context());
  win.text += '\n此致 敬礼';
  await s.m.peek();
  s.say('我改了一下，你看看');
  check('一起看时：读一眼窗口里的字，他改过了就提醒她一定先看最新的', /变了/.test(s.m.context() ?? '') && /一定先调用 look_at_screen/.test(s.m.context() ?? ''), s.m.context());
  await s.run({ question: '我改了一下' });
  s.say('这样呢');
  check('看过最新的之后：又算没改过', /没改过/.test(s.m.context() ?? ''));
  const stop = await s.watch({ action: 'stop' });
  check('说不用看了：结束，告诉界面', /不再看/.test(stop) && !s.m.watching && s.events.at(-1)?.ch === 'watching' && s.events.at(-1)?.data === false);
  await s.watch({ action: 'start' });
  await new Promise((r) => setTimeout(r, 120));
  check('一阵没说话：自动结束', !s.m.watching && s.events.at(-1)?.data === false);
  await s.watch({ action: 'start' });
  s.say('好了，不用看了，谢谢');
  check('说“不用看了”：代码里直接结束（不靠模型记得调用工具）', /不再看他的屏幕/.test(s.m.context() ?? '') && !s.m.watching);
  await s.watch({ action: 'start' });
  s.m.onReset();
  check('换角色：不再看', !s.m.watching);
  s.m.dispose();
}

console.log(fails ? `\n${fails} 项失败` : '\n全部通过');
process.exit(fails ? 1 : 0);
