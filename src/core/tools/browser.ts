import type { Tool } from './types';

/**
 * 艾薇自带的浏览器（主进程里的一个 Electron 窗口，登录状态单独保存）。这里只定义接口和给模型用的工具；
 * 具体实现在 src/main/browser.ts。模型每一步拿到的是“页面摘要”：标题、视频状态、带编号的可操作元素，按编号点击 / 输入。
 */

export interface PageItem {
  id: number;
  kind: 'link' | 'button' | 'input';
  text: string;
  href?: string;
}

export interface VideoState {
  paused: boolean;
  currentTime: number;
  duration: number;
  muted: boolean;
  fullscreen: boolean;
}

export interface PageSnapshot {
  title: string;
  url: string;
  items: PageItem[];
  video?: VideoState;
  /** 页面正文节选（只在要求时给） */
  text?: string;
}

export type VideoAction = 'play' | 'pause' | 'fullscreen' | 'exit_fullscreen' | 'status';

export interface BrowserControl {
  open(url: string): Promise<PageSnapshot>;
  read(opts?: { scroll?: 'down' | 'up' | 'top'; withText?: boolean }): Promise<PageSnapshot>;
  click(id: number): Promise<PageSnapshot>;
  type(id: number, text: string, submit: boolean): Promise<PageSnapshot>;
  video(action: VideoAction): Promise<VideoState | undefined>;
  /** 当前页面要朗读的文字：正文画在 canvas 上的（微信读书）用文字识别读出眼前这一屏；普通网页取正文（paged=false，整篇） */
  pageText(): Promise<{ text: string; paged: boolean }>;
  /** 翻页：点页面上的“下一页 / 上一页”，没有就按方向键。返回用了哪种办法 */
  turnPage(dir: 'next' | 'prev'): Promise<'button' | 'key'>;
  /** 在当前页面里请求一个同站地址（带着页面的登录状态），返回文本 */
  fetchText(url: string): Promise<string>;
  /** 点击页面上文字是 text 的元素（先找完全一样的，再找包含的；scope 是可选的 CSS 范围），返回点到的文字 */
  clickText(text: string, scope?: string): Promise<string | undefined>;
  close(): void;
  /** 压低（level 0..1，相对原音量）/ 恢复（null）页面里视频和音频的音量：她说话时给声音让路 */
  duck?(level: number | null): Promise<void>;
  /** 同步读的状态（每轮放进背景） */
  status(): { open: boolean; title?: string; url?: string; videoPlaying?: boolean };
}

const clock = (s: number) => (Number.isFinite(s) ? `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}` : '直播');

export function describeVideo(v?: VideoState): string {
  if (!v) return '页面上没有视频。';
  return `视频${v.paused ? '已暂停' : '正在播放'}（${clock(v.currentTime)} / ${clock(v.duration)}${v.muted ? '，静音' : ''}${v.fullscreen ? '，全屏' : ''}）。`;
}

const KIND: Record<PageItem['kind'], string> = { link: '链接', button: '按钮', input: '输入框' };

/** 把页面摘要写成给模型看的文字（纯函数，便于测试） */
export function describePage(p: PageSnapshot): string {
  const host = (() => { try { return new URL(p.url).host; } catch { return ''; } })();
  const href = (h?: string) => {
    if (!h) return '';
    try { const u = new URL(h); return ` → ${u.host === host ? '' : u.host}${u.pathname}`.slice(0, 70); } catch { return ''; }
  };
  const lines = [
    `页面：${p.title || '（无标题）'}（${p.url}）`,
    p.video ? describeVideo(p.video) : '',
    p.text ? `正文节选：${p.text}` : '',
    p.items.length ? '可操作的元素（[编号] 类型 文字；用编号点击或输入）：' : '页面上没有找到可操作的元素，可能还在加载，可以再读一次。',
    ...p.items.map((i) => `[${i.id}] ${KIND[i.kind]} ${i.text}${href(i.href)}`),
  ];
  return lines.filter(Boolean).join('\n');
}

/** 点了可能产生后果的按钮（付款、发布、删除……）要先问用户 */
/** 按钮文字整个就是这些动作才算（“最新发布”“评论 123”这类排序 / 标签不算） */
export const SENSITIVE = /^(立即)?(支付|付款|购买|下单|提交订单|确认订单|充值|发布|发送|投币|充电|\+?\s*关注|删除|注销|退出登录|确认授权|同意并.{0,12})$/;

export function browserTools(b: BrowserControl): Tool[] {
  const open: Tool = {
    name: 'browser_open',
    description:
      '在你自己的浏览器窗口里打开网址（窗口会出现在用户屏幕上；用户说“打开浏览器去某网站”就用它）。返回页面摘要：标题、视频状态、带编号的可点元素。' +
      '常用：B站搜索 https://search.bilibili.com/all?keyword=关键词，按最新发布加 &order=pubdate，按播放量加 &order=click；' +
      'B站首页 https://www.bilibili.com；百度 https://www.baidu.com/s?wd=关键词；必应 https://cn.bing.com/search?q=关键词。',
    parameters: { type: 'object', properties: { url: { type: 'string', description: '完整网址，含 https://' } }, required: ['url'] },
    risk: 'safe',
    title: (a) => `浏览器打开 ${String(a.url ?? '').replace(/^https?:\/\//, '').slice(0, 40)}`,
    async run(a) {
      const url = String(a.url ?? '').trim();
      if (!/^https?:\/\//i.test(url)) throw new Error('只能打开 http / https 网址');
      return describePage(await b.open(url));
    },
  };

  const read: Tool = {
    name: 'browser_read',
    description: '重新读一遍浏览器当前页面（页面变了、要往下翻看更多、或者要了解正文内容时）。scroll 翻页；with_text=true 附带正文节选（用户问“这页讲了什么”时）。',
    parameters: {
      type: 'object',
      properties: {
        scroll: { type: 'string', enum: ['down', 'up', 'top'], description: '先翻页再读' },
        with_text: { type: 'boolean', description: '附带正文节选' },
      },
    },
    risk: 'safe',
    title: (a) => (a.scroll === 'down' ? '往下翻页' : a.scroll === 'up' ? '往上翻页' : '读取页面'),
    async run(a) {
      const page = await b.read({ scroll: a.scroll, withText: !!a.with_text });
      if (a.with_text) {
        // 正文画在 canvas 上的（微信读书）：网页里只有框架，用文字识别读眼前这一屏
        const t = await b.pageText().catch(() => undefined);
        if (t?.paged && t.text.trim()) page.text = t.text.slice(0, 2000);
      }
      return describePage(page);
    },
  };

  const click: Tool = {
    name: 'browser_click',
    description: '点击浏览器页面上的一个元素（用页面摘要里的编号）。返回点击后的页面摘要。付款、发布、发送、删除、关注、投币这类会产生后果的按钮，必须先口头问用户，用户同意后再带 confirmed=true 调用。',
    parameters: {
      type: 'object',
      properties: { id: { type: 'number', description: '元素编号' }, confirmed: { type: 'boolean', description: '用户已口头同意点这个有后果的按钮' } },
      required: ['id'],
    },
    risk: 'safe',
    title: (a) => `点击 [${a.id}]`,
    async run(a) {
      const id = Number(a.id);
      const before = await b.read();
      const item = before.items.find((i) => i.id === id);
      if (!item) return `页面上没有编号 ${id} 的元素（页面可能变了）。最新的页面：\n${describePage(before)}`;
      if (SENSITIVE.test(item.text) && !a.confirmed) return `“${item.text}”是会产生后果的操作，没有点。先问用户是否确定，同意后带 confirmed=true 再调用。`;
      return describePage(await b.click(id));
    },
  };

  const type: Tool = {
    name: 'browser_type',
    description: '在页面的输入框里输入文字（用编号），submit=true 输入后按回车（比如搜索框）。返回之后的页面摘要。',
    parameters: {
      type: 'object',
      properties: { id: { type: 'number' }, text: { type: 'string' }, submit: { type: 'boolean', description: '输入后按回车' } },
      required: ['id', 'text'],
    },
    risk: 'safe',
    title: (a) => `输入“${String(a.text ?? '').slice(0, 20)}”`,
    async run(a) {
      return describePage(await b.type(Number(a.id), String(a.text ?? ''), !!a.submit));
    },
  };

  const video: Tool = {
    name: 'browser_video',
    description: '控制浏览器页面里的视频：play 播放、pause 暂停、fullscreen 全屏、exit_fullscreen 退出全屏、status 查看状态。结果是读回的真实状态。用户说“全屏”“暂停视频”时用它（不是 media_control）。',
    parameters: { type: 'object', properties: { action: { type: 'string', enum: ['play', 'pause', 'fullscreen', 'exit_fullscreen', 'status'] } }, required: ['action'] },
    risk: 'safe',
    title: (a) => ({ play: '播放视频', pause: '暂停视频', fullscreen: '视频全屏', exit_fullscreen: '退出全屏', status: '查看视频' } as Record<string, string>)[a.action] ?? '控制视频',
    async run(a) {
      const v = await b.video(a.action);
      if (!v) return '当前页面上没有视频（或浏览器没开）。';
      const want: Record<string, (v: VideoState) => boolean> = { play: (v) => !v.paused, pause: (v) => v.paused, fullscreen: (v) => v.fullscreen, exit_fullscreen: (v) => !v.fullscreen };
      const ok = want[a.action]?.(v) ?? true;
      return `${ok ? '' : '操作后状态没有变化，可能没有生效。'}${describeVideo(v)}`;
    },
  };

  const close: Tool = {
    name: 'browser_close',
    description: '关掉你的浏览器窗口（用户说“关掉浏览器 / 不看了”时）。',
    parameters: { type: 'object', properties: {} },
    risk: 'safe',
    title: () => '关闭浏览器',
    async run() {
      b.close();
      return '浏览器窗口已关闭。';
    },
  };

  return [open, read, click, type, video, close];
}
