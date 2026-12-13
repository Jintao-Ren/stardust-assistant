import { execFile } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { platform } from '../platform';
import { paginate } from './text';

/**
 * 读本地文档的文字：
 * PDF（按页）和 Word / RTF / ODT 由平台层读（macOS 是 PDFKit 和 textutil）；HTML、EPUB（按目录顺序读章节）、纯文本这里自己读，纯文本兼容 GBK（不少中文小说是 GBK）。
 */

export interface DocText {
  title: string;
  kind: string;
  /** 每页文字。PDF 是真实页；其他格式按约 800 字分页（读给我听的进度单位） */
  pages: string[];
  /** PDF 的真实页码（扫描版 PDF 读不出字时为 true） */
  scanned?: boolean;
}

const exec = (file: string, args: string[], timeout = 60_000) =>
  new Promise<string>((resolve, reject) => {
    execFile(file, args, { timeout, maxBuffer: 64 << 20 }, (err, stdout, stderr) => (err ? reject(new Error(stderr?.trim() || err.message)) : resolve(stdout)));
  });

export const DOC_EXT = new Set(['.pdf', '.docx', '.doc', '.rtf', '.rtfd', '.odt', '.html', '.htm', '.webarchive', '.epub', '.txt', '.md', '.markdown', '.text', '.csv', '.json', '.log']);

/** 文本解码：UTF-8 不合法就按 GBK（GB18030）解 */
export function decodeText(buf: Buffer): string {
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return buf.subarray(3).toString('utf8');
  if (buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder('utf-16le').decode(buf.subarray(2));
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { return new TextDecoder('gb18030').decode(buf); }
}

/** HTML / XHTML → 段落文本 */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h[1-6]|li|tr|blockquote|section|title)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&amp;/g, '&')
    .split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n');
}

async function readEpub(file: string): Promise<{ title: string; text: string }> {
  const container = await exec('unzip', ['-p', file, 'META-INF/container.xml']);
  const opfPath = /full-path="([^"]+)"/.exec(container)?.[1];
  if (!opfPath) throw new Error('EPUB 结构不完整');
  const opf = await exec('unzip', ['-p', file, opfPath]);
  const base = path.posix.dirname(opfPath);
  const manifest = new Map<string, string>();
  for (const m of opf.matchAll(/<item\b[^>]*>/g)) {
    const id = /\bid="([^"]+)"/.exec(m[0])?.[1], href = /\bhref="([^"]+)"/.exec(m[0])?.[1];
    if (id && href) manifest.set(id, decodeURIComponent(href));
  }
  const spine = [...opf.matchAll(/<itemref\b[^>]*idref="([^"]+)"/g)].map((m) => manifest.get(m[1])).filter(Boolean) as string[];
  const parts: string[] = [];
  for (const href of spine) {
    const p = base === '.' ? href : path.posix.join(base, href);
    parts.push(htmlToText(await exec('unzip', ['-p', file, p]).catch(() => '')));
  }
  const title = htmlToText(/<dc:title[^>]*>([\s\S]*?)<\/dc:title>/.exec(opf)?.[1] ?? '');
  return { title, text: parts.filter(Boolean).join('\n') };
}

const cache = new Map<string, { mtime: number; doc: DocText }>();

export async function extractDocument(file: string): Promise<DocText> {
  const st = statSync(file);
  if (st.isDirectory()) throw new Error('这是文件夹，不是文档');
  const hit = cache.get(file);
  if (hit && hit.mtime === st.mtimeMs) return hit.doc;
  const ext = path.extname(file).toLowerCase(), name = path.basename(file, ext);
  let doc: DocText;
  if (ext === '.pdf') {
    const pdf = platform().documents.pdf;
    if (!pdf) throw new Error(`${platform().label} 上还读不了 PDF`);
    const j = await pdf(file);
    const pages = j.pages.map((p) => p.replace(/[ \t]+\n/g, '\n').trim());
    doc = { title: j.title || name, kind: 'PDF', pages, scanned: pages.length > 0 && pages.every((p) => p.length < 20) };
  } else if (ext === '.epub') {
    const e = await readEpub(file);
    doc = { title: e.title || name, kind: 'EPUB', pages: paginate(e.text) };
  } else if (['.docx', '.doc', '.rtf', '.rtfd', '.odt', '.webarchive'].includes(ext)) {
    const rich = platform().documents.richText;
    if (!rich) throw new Error(`${platform().label} 上还读不了 Word / RTF`);
    doc = { title: name, kind: ext.slice(1).toUpperCase(), pages: paginate(await rich(file)) };
  } else if (ext === '.html' || ext === '.htm') {
    doc = { title: name, kind: 'HTML', pages: paginate(htmlToText(decodeText(readFileSync(file)))) };
  } else if (DOC_EXT.has(ext) || st.size < 4 << 20) {
    const buf = readFileSync(file);
    if (buf.subarray(0, 4096).includes(0) && !(buf[0] === 0xff && buf[1] === 0xfe)) throw new Error('这是二进制文件，读不了');
    doc = { title: name, kind: '文本', pages: paginate(decodeText(buf)) };
  } else throw new Error(`不支持读取 ${ext || '这种'} 文件`);
  cache.set(file, { mtime: st.mtimeMs, doc });
  return doc;
}
