import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Tool } from '../../tools';
import { checkRead } from '../../tools/paths';
import { extractDocument } from '../../reading/documents';
import { browserSource, fileSource, type ReadingSource } from '../../reading/sources';
import { speechChunks, stripRepeatedHeader, takeSentences } from '../../reading/text';
import type { SessionHost, SessionModule } from '../host';

/** 正在读（或读到一半停下）的书 */
interface ReadingState { src: ReadingSource; running: boolean; carry: string; last: string; same: number; header?: string;
  /** 最近读出来的几段（朗读不经过大模型，靠它让模型知道刚才读了什么） */
  recent: string[] }

/** 读书：读给我听（一页页读、自动翻页、插话即停、接着读、记住进度）和给浏览器里的书翻页 */
export class ReadingModule implements SessionModule {
  private reading?: ReadingState;
  /** 这一轮模型说要开始 / 接着读：等这一轮的话说完再开始 */
  private pending?: ReadingState;
  private autoTurn?: { timer: ReturnType<typeof setInterval>; sec: number };
  /** 文件读到第几页（下标），下次“读那本书”从这里接着读 */
  private progress: Record<string, number> = {};
  private loaded = false;

  constructor(private host: SessionHost) {}

  tools(): Tool[] {
    return this.host.opts.browser ? [this.readAloudTool(), this.pageTurnTool()] : [this.readAloudTool()];
  }

  status() {
    const parts: string[] = [];
    const rd = this.reading;
    if (rd) parts.push(`你${rd.running ? '正在朗读' : '读到一半停下了'}《${rd.src.label}》（${rd.src.where()}；用户说“继续读”用 read_aloud resume，“不读了”用 read_aloud stop）`);
    if (this.autoTurn) parts.push(`浏览器在自动翻页（每 ${this.autoTurn.sec} 秒一页；用户说“停”用 page_turn stop，“快一点 / 慢一点”就用新的间隔再 auto 一次）`);
    return parts.length ? parts.join('；') : undefined;
  }

  context() {
    const r = this.reading;
    if (!r?.recent.length) return undefined;
    // 最近读的放最后；太长就留结尾（用户多半是问刚读到的地方）
    const text = r.recent.join('\n');
    return `你刚才读给用户听的《${r.src.label}》（读到${r.src.where()}，下面是最近读出来的原文，用户问“这段 / 刚才那句 / 这个词什么意思”指的就是这里，直接根据原文回答，不用再去读页面）：\n${text.length > 2400 ? `…${text.slice(-2400)}` : text}`;
  }

  onCancel() {
    this.pending = undefined;
    if (this.reading) this.reading.running = false; // 读书被打断：停在这一页，等“继续读”
  }

  afterTurn(turn: number) {
    const r = this.pending;
    if (!r) return;
    this.pending = undefined;
    void this.host.afterPlayback(turn).then(() => { if (this.host.currentTurn === turn) void this.readLoop(r); });
  }

  dispose() {
    this.stopAutoTurn();
    this.reading = undefined;
  }

  private progressFile() { return this.host.stateFile('reading.json'); }

  private loadProgress() {
    this.loaded = true;
    try { const f = this.progressFile(); if (f && existsSync(f)) this.progress = JSON.parse(readFileSync(f, 'utf8')); } catch { /* 重来 */ }
  }

  private saveProgress(file: string, page: number) {
    this.progress[file] = page;
    const f = this.progressFile();
    if (f) try { mkdirSync(path.dirname(f), { recursive: true }); writeFileSync(f, JSON.stringify(this.progress)); } catch { /* 进度没存上不影响读 */ }
  }

  /** 读一大段：按句子送去合成；字幕只显示开头，时间线记一笔位置 */
  private narrateLong(text: string, r: ReadingState): number {
    return this.host.speakLong(text, text.length > 90 ? `${text.slice(0, 90)}…` : text, `（朗读《${r.src.label}》，${r.src.where()}）`);
  }

  /** 朗读循环：读一页 → 播完 → 翻页 → 再读。用户一插话（onCancel）就停在当前页，“继续读”从这一页重新读 */
  private async readLoop(r: ReadingState) {
    const host = this.host;
    this.stopAutoTurn();
    if (!host.isActive) await host.start();
    this.reading = r;
    r.running = true;
    r.carry = '';
    r.last = '';
    try {
      while (this.reading === r && r.running) {
        const raw = (await r.src.page()).trim();
        if (this.reading !== r || !r.running) return;
        if (!raw || raw === r.last) {
          // 空白页（插图、封面）跳过；连着两次翻页文字都没变，说明到头了
          if (raw && ++r.same >= 2) break;
          if (!(await r.src.next())) break;
          continue;
        }
        r.same = 0;
        r.last = raw;
        const page = stripRepeatedHeader(raw, r.header);
        r.header = page.header;
        const [now, carry] = takeSentences(r.carry + page.text);
        r.carry = carry;
        if (now.trim()) {
          r.recent = [...r.recent, now.trim()].slice(-2);
          const turn = this.narrateLong(now, r);
          await host.afterPlayback(turn, 15 * 60_000);
          if (this.reading !== r || !r.running || host.currentTurn !== turn) { r.running = false; return; } // 被打断：保留进度
        }
        if (!(await r.src.next())) break;
      }
      if (this.reading === r && r.running) {
        this.reading = undefined;
        host.narrate(`${r.carry.trim() ? `${r.carry.trim()}\n` : ''}《${r.src.label}》读完了。`);
      }
    } catch (e) {
      r.running = false;
      host.reportError(e as Error);
      host.narrate(`读不下去了：${(e as Error).message}`);
    }
  }

  private stopAutoTurn() {
    if (this.autoTurn) { clearInterval(this.autoTurn.timer); this.autoTurn = undefined; }
  }

  private readAloudTool(): Tool {
    return {
      name: 'read_aloud',
      description:
        '把书或文档用你的声音读给用户听（一页页读下去，自动翻页）。source=file 读本地文档（PDF、Word、EPUB、TXT 等，path 必填，page 从第几页开始，不给就从上次读到的地方）；' +
        'source=browser 读你浏览器里当前的页面（比如已经打开的微信读书，读完这一屏自动点下一页；普通网页读正文）。' +
        '用户一插话就会停下；action=resume 从停下的那一页接着读，action=stop 不读了。调用 start / resume 后只说一句很短的话，说完会自动开始读。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['start', 'resume', 'stop'], description: 'stop 停下（保留位置，之后能 resume 接着读）' },
          source: { type: 'string', enum: ['file', 'browser'] },
          path: { type: 'string', description: '文档路径（source=file）' },
          page: { type: 'number', description: '从第几页开始（1 开始）' },
        },
        required: ['action'],
      },
      risk: 'safe',
      title: (a) => (a.action === 'stop' ? '停止朗读' : a.action === 'resume' ? '继续朗读' : '开始朗读'),
      run: async (a, ctx) => {
        if (a.action === 'stop') {
          // 不丢进度：之后说“继续读”还能从这里接着读
          const r = this.reading;
          this.pending = undefined;
          if (r) r.running = false;
          return r ? `已经停下，停在《${r.src.label}》${r.src.where()}，想接着读随时说。` : '现在没有在读。';
        }
        if (a.action === 'resume') {
          const r = this.reading;
          if (!r) return '没有读到一半的东西。问用户要读什么，再用 action=start。';
          this.pending = r;
          return `好，从${r.src.where()}接着读《${r.src.label}》。只说一句很短的话，说完会自动接着读。`;
        }
        let src: ReadingSource;
        const browser = this.host.opts.browser;
        if (a.source === 'browser' || (!a.path && browser?.status().open)) {
          if (!browser?.status().open) return '浏览器没有打开。先用 browser_open 打开要读的页面（比如微信读书里的书），再来读。';
          src = browserSource(browser);
        } else {
          if (!a.path) return '要读哪个文件？需要 path。';
          const file = checkRead(a.path, ctx.readRoots);
          const doc = await extractDocument(file);
          if (doc.scanned) return `《${doc.title}》是扫描版 PDF，里面没有文字层，暂时读不了。`;
          if (!doc.pages.some((p) => p.trim())) return `《${doc.title}》里没有读到文字。`;
          if (!this.loaded) this.loadProgress();
          const start = typeof a.page === 'number' ? a.page - 1 : this.progress[file] ?? 0;
          src = fileSource(file, doc, start, (i) => this.saveProgress(file, i));
          this.saveProgress(file, Math.max(0, Math.min(doc.pages.length - 1, start)));
        }
        this.pending = { src, running: false, carry: '', last: '', same: 0, recent: [] };
        return `准备读《${src.label}》，${src.where()}。现在只说一句很短的话（比如“好，我开始读了”），说完会自动开始朗读；用户插话会停下，说“继续读”接着读。`;
      },
    };
  }

  private pageTurnTool(): Tool {
    return {
      name: 'page_turn',
      description: '给你浏览器里正在看的书 / 页面翻页（比如微信读书）：next 下一页、prev 上一页、auto 每隔 interval_sec 秒自动翻一页（默认 60 秒，用户自己看书时用）、stop 停止自动翻页。读给用户听用 read_aloud。',
      parameters: {
        type: 'object',
        properties: { action: { type: 'string', enum: ['next', 'prev', 'auto', 'stop'] }, interval_sec: { type: 'number', description: '自动翻页的间隔秒数（10–600）' } },
        required: ['action'],
      },
      risk: 'safe',
      title: (a) => ({ next: '下一页', prev: '上一页', auto: `每 ${a.interval_sec ?? 60} 秒翻页`, stop: '停止翻页' } as Record<string, string>)[a.action] ?? '翻页',
      run: async (a) => {
        const b = this.host.opts.browser;
        if (a.action === 'stop') { const had = !!this.autoTurn; this.stopAutoTurn(); return had ? '已停止自动翻页。' : '现在没有在自动翻页。'; }
        if (!b?.status().open) return '浏览器没有打开，没有可以翻的页面。';
        if (a.action === 'auto') {
          this.stopAutoTurn();
          const sec = Math.max(10, Math.min(600, Math.round(a.interval_sec ?? 60)));
          const timer = setInterval(() => {
            if (!b.status().open) { this.stopAutoTurn(); return; }
            b.turnPage('next').catch(() => this.stopAutoTurn());
          }, sec * 1000);
          timer.unref?.();
          this.autoTurn = { timer, sec };
          return `好，每 ${sec} 秒自动翻一页。`;
        }
        const how = await b.turnPage(a.action === 'prev' ? 'prev' : 'next');
        return `已翻到${a.action === 'prev' ? '上' : '下'}一页（${how === 'button' ? '点了页面上的翻页按钮' : '按了方向键'}）。`;
      },
    };
  }
}
