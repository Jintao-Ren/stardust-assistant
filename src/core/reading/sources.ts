import type { BrowserControl } from '../tools/browser';
import type { DocText } from './documents';
import { paginate } from './text';

/** 读给我听的“书”：一页页给出文字，能往后翻。文件按页（PDF）或约 800 字一页；浏览器按眼前这一屏 */
export interface ReadingSource {
  /** 书名 / 文件名 / 网页标题 */
  label: string;
  /** 当前这一页的文字 */
  page(): Promise<string>;
  /** 翻到下一页；没有了返回 false */
  next(): Promise<boolean>;
  /** 当前位置，说给用户听 / 放进背景 */
  where(): string;
}

export function fileSource(path: string, doc: DocText, startPage: number, onPage?: (page: number) => void): ReadingSource {
  let i = Math.max(0, Math.min(doc.pages.length - 1, startPage));
  const unit = doc.kind === 'PDF' ? '页' : '段';
  return {
    label: doc.title,
    page: async () => doc.pages[i] ?? '',
    next: async () => { if (i + 1 >= doc.pages.length) return false; i++; onPage?.(i); return true; },
    where: () => `第 ${i + 1} ${unit}，共 ${doc.pages.length} ${unit}`,
  };
}

/** 浏览器：微信读书这种按页翻；普通网页整篇取正文再分段 */
export function browserSource(b: BrowserControl): ReadingSource {
  let pages: string[] | undefined, i = 0, count = 1;
  return {
    get label() { return b.status().title?.replace(/ - 微信读书$/, '') ?? '网页'; },
    page: async () => {
      if (pages) return pages[i] ?? '';
      const t = await b.pageText();
      if (!t.paged) { pages = paginate(t.text); i = 0; return pages[0] ?? ''; }
      return t.text;
    },
    next: async () => {
      if (pages) return ++i < pages.length;
      await b.turnPage('next');
      count++;
      return true; // 是否真的翻过去了，由读的人比较前后两页的文字判断
    },
    where: () => (pages ? `网页正文第 ${i + 1} 段，共 ${pages.length} 段` : `浏览器里的第 ${count} 屏`),
  };
}
