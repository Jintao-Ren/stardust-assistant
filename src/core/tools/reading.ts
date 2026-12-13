import { extractDocument } from '../reading/documents';
import { checkRead, display } from './paths';
import type { Tool } from './types';

const MAX_CHARS = 6000;

/** 读本地文档的文字，给模型讲解、总结、回答问题用（要读给用户听用 read_aloud） */
export const readDocument: Tool = {
  name: 'read_document',
  description:
    '读取本地文档的文字内容：PDF、Word（docx / doc）、RTF、EPUB、网页文件、TXT / Markdown 等。用户说“打开某文件告诉我讲了什么 / 总结一下 / 第几页说了什么 / 里面有没有提到…”时用；' +
    '想让用户同时看到就再用 open_target 打开它。一次返回一部分正文和总页数，长文档用 page 往后读。口头只讲要点，不要照念。',
  parameters: {
    type: 'object',
    properties: { path: { type: 'string', description: '文件路径' }, page: { type: 'number', description: '从第几页开始（1 开始，默认 1）' } },
    required: ['path'],
  },
  risk: 'safe',
  title: (a) => `读文档 ${String(a.path ?? '').split('/').pop()}`,
  async run(a, ctx) {
    const file = checkRead(a.path, ctx.readRoots);
    const doc = await extractDocument(file);
    const unit = doc.kind === 'PDF' ? '页' : '段';
    if (doc.scanned) return `《${doc.title}》（${display(file)}）是扫描版 PDF，共 ${doc.pages.length} 页，没有文字层，读不出内容。`;
    const from = Math.max(1, Math.min(doc.pages.length, Math.round(a.page ?? 1)));
    let text = '', to = from - 1;
    while (to < doc.pages.length && (text.length < MAX_CHARS || to === from - 1)) text += `${doc.pages[to++]}\n`;
    if (text.length > MAX_CHARS * 1.5) text = `${text.slice(0, MAX_CHARS * 1.5)}…`;
    const more = to < doc.pages.length ? `\n（后面还有，往后读用 page=${to + 1}）` : '\n（已到结尾）';
    return `《${doc.title}》（${doc.kind}，共 ${doc.pages.length} ${unit}）第 ${from}${to > from ? `–${to}` : ''} ${unit}：\n${text.trim()}${more}`;
  },
};
