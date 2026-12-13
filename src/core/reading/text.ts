/** 读书用的文本处理：识别出的行拼成段落、切出完整句子（跨页的半句留给下一页）、长文分页。纯函数，便于测试 */

export interface OcrLine { text: string; x: number; y: number; w: number; h: number }

const CJK = /[　-〿一-鿿＀-￯]/;

/**
 * 一栏文字的识别结果 → 段落文本。按行从上到下；比整栏明显短的行算段落结尾；
 * 中文行之间直接相连，英文行之间补空格。dropHeader 去掉顶部像页眉的短行（比正文行矮、离正文远）
 */
export function linesToText(lines: OcrLine[], opts: { dropHeader?: boolean } = {}): string {
  const rows = [...lines].filter((l) => l.text.trim()).sort((a, b) => a.y - b.y || a.x - b.x);
  if (!rows.length) return '';
  if (opts.dropHeader && rows.length > 2) {
    const [first, second] = rows, h = median(rows.map((r) => r.h));
    if (second.y - (first.y + first.h) > h * 1.2 && first.w < 0.5) rows.shift();
  }
  const left = Math.min(...rows.map((r) => r.x)), right = Math.max(...rows.map((r) => r.x + r.w));
  const width = right - left, lineH = median(rows.map((r) => r.h));
  let out = '';
  rows.forEach((r, i) => {
    const t = r.text.trim();
    if (i > 0) {
      const prev = rows[i - 1];
      const prevShort = prev.x + prev.w < right - width * 0.12; // 上一行没写满：段落结束
      const indented = r.x - left > lineH * 1.2; // 这一行缩进：新段落
      const gap = r.y - (prev.y + prev.h) > lineH * 1.1; // 行距明显变大：新段落
      if (prevShort || indented || gap) out += '\n';
      else if (!CJK.test(out.slice(-1)) || !CJK.test(t[0])) out += ' ';
    }
    out += t;
  });
  return out.replace(/ +\n/g, '\n');
}

const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)] ?? 0; };

/** 句末：句号、问号、叹号、省略号，可跟着右引号 / 右括号 */
const SENTENCE_END = /[。！？!?…]+[”’」』）)]*|\n/g;

/** 切出能完整读出来的部分；最后半句（跨页的）留下来接下一页。没有句末标点就整段读 */
export function takeSentences(text: string): [string, string] {
  let last = -1;
  for (const m of text.matchAll(SENTENCE_END)) last = m.index! + m[0].length;
  if (last <= 0 || text.length - last > 200) return [text, ''];
  return [text.slice(0, last), text.slice(last)];
}

/** 把一段文字切成适合一句句送去合成的片段（每段不超过 max 字） */
export function speechChunks(text: string, max = 120): string[] {
  const out: string[] = [];
  for (const para of text.split(/\n+/)) {
    let buf = '';
    for (const piece of para.match(/[^。！？!?…；;]+[。！？!?…；;]*[”’」』）)]*/g) ?? [para]) {
      if (buf && buf.length + piece.length > max) { out.push(buf); buf = ''; }
      buf += piece;
      while (buf.length > max) { out.push(buf.slice(0, max)); buf = buf.slice(max); }
    }
    if (buf.trim()) out.push(buf);
  }
  return out.filter((s) => s.trim());
}

/** 长文分“页”（读给我听时的进度单位）：在段落或句子边界处切，每页约 size 字 */
export function paginate(text: string, size = 800): string[] {
  const pages: string[] = [];
  let buf = '';
  const flush = () => { if (buf.trim()) pages.push(buf.trim()); buf = ''; };
  for (const para of text.replace(/\r/g, '').split(/\n{1,}/)) {
    if (!para.trim()) continue;
    if (buf && buf.length + para.length > size) flush();
    if (para.length <= size) { buf += (buf ? '\n' : '') + para; continue; }
    // 超长段落按句子切
    for (const s of para.match(/[^。！？!?]+[。！？!?]*[”’」』）)]*/g) ?? [para]) {
      if (buf && buf.length + s.length > size) flush();
      buf += s;
    }
  }
  flush();
  return pages;
}

/** 每页顶上重复的页眉（章节名）：和上一页的第一行一样、又很短，就去掉；新章节的标题照常读一次 */
export function stripRepeatedHeader(text: string, prevHeader?: string): { text: string; header?: string } {
  // 章首页：页眉和大标题都是章节名（“自序\n自序\n…”），只留一个
  text = text.replace(/^([^\n]{1,15})\n\1(\n|$)/, '$1$2');
  const nl = text.indexOf('\n');
  const first = (nl < 0 ? text : text.slice(0, nl)).trim();
  const header = first.length <= 15 && nl > 0 ? first : undefined;
  if (header && header === prevHeader) return { text: text.slice(nl + 1), header };
  return { text, header };
}
