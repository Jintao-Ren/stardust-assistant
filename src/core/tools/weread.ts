import type { BrowserControl } from './browser';
import type { Tool } from './types';

/** 微信读书（网页版，在你自己的浏览器里）：按书名找书并打开到阅读页，可以直接翻到某一章 */

export interface WereadBook { title: string; author: string; readerLink: string }

/** 从搜索结果里挑：书名完全一样（作者对得上更好）> 书名包含 > 第一本。纯函数，便于测试 */
export function pickBook(books: WereadBook[], title: string, author?: string): WereadBook | undefined {
  const norm = (s: string) => s.replace(/[《》\s]/g, '').toLowerCase();
  const t = norm(title), a = author ? norm(author) : '';
  const byAuthor = (b: WereadBook) => !a || norm(b.author).includes(a);
  return books.find((b) => norm(b.title) === t && byAuthor(b))
    ?? books.find((b) => norm(b.title) === t)
    ?? books.find((b) => norm(b.title).includes(t) && byAuthor(b))
    ?? books.find(byAuthor)
    ?? books[0];
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function wereadTool(b: BrowserControl): Tool {
  return {
    name: 'weread_open',
    description:
      '在你的浏览器里用微信读书打开一本书（按书名找，作者可选），chapter 可以直接翻到某一章（比如“自序”“第三章”）。登录过的话微信读书会接着上次读到的地方。' +
      '打开后：用户想听就用 read_aloud（source=browser）读给他听；用户自己看就用 page_turn 翻页或自动翻页。不给 title 就打开用户的书架。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '书名' },
        author: { type: 'string', description: '作者（可选，用来区分同名书）' },
        chapter: { type: 'string', description: '要翻到的章节名（可选）' },
      },
    },
    risk: 'safe',
    title: (a) => (a.title ? `微信读书打开《${a.title}》` : '打开微信读书书架'),
    async run(a) {
      if (!a.title) {
        const shelf = await b.open('https://weread.qq.com/web/shelf');
        const books = shelf.items.filter((i) => /\/web\/reader\//.test(i.href ?? '')).map((i) => i.text.split(' · ')[0]).slice(0, 20);
        return books.length ? `已打开书架，上面有：${books.join('、')}。` : '已打开书架，但没看到书（可能还没登录：请用户在浏览器窗口里用微信扫码登录）。';
      }
      if (!/weread\.qq\.com/.test(b.status().url ?? '')) await b.open('https://weread.qq.com/');
      const raw = await b.fetchText(`/web/search/global?keyword=${encodeURIComponent(a.title)}`);
      let books: WereadBook[] = [];
      try { books = (JSON.parse(raw).books ?? []).map((x: any) => x.bookInfo).filter((x: any) => x?.readerLink); } catch { /* 搜索接口变了：交给通用浏览器工具 */ }
      const book = pickBook(books, a.title, a.author);
      if (!book) return `微信读书上没搜到《${a.title}》。可以换个书名，或者用 browser_open 打开 https://weread.qq.com 手动找。`;
      await b.open(book.readerLink);
      await sleep(1500);
      let where = '';
      if (a.chapter) {
        await b.clickText('目录');
        await sleep(600);
        const hit = await b.clickText(a.chapter, '[class*=readerCatalog]');
        await sleep(1500);
        where = hit ? `，已翻到“${hit.split('\n')[0]}”` : `，目录里没找到“${a.chapter}”，停在开头`;
      }
      const page = await b.read();
      const login = page.items.some((i) => i.text === '登录') ? '（还没登录：只能读免费的部分；要读完整的书，请用户在浏览器窗口里点“登录”用微信扫码，登录一次以后都在）' : '';
      const at = (b.status().title ?? '').replace(/ - 微信读书$/, '');
      return `已在微信读书打开《${book.title}》（${book.author}）${where}，现在的页面是“${at}”。${login}接下来直接用 read_aloud（source=browser）读给用户听，或 page_turn 翻页，不用再去点页面。`;
    },
  };
}
