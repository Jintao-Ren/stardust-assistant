import { existsSync } from 'node:fs';
import path from 'node:path';
import { exec, execTrim } from '../exec';
import type { OcrLine } from '../../reading/text';
import type { Platform, PlatformOptions, VolumeControl } from '../types';
import { darwinApps } from './apps';
import { darwinCalendar } from './calendar';
import { darwinDesktop } from './desktop';
import { darwinMedia } from './media';
import { darwinSystem } from './system';

/** macOS：系统自带能力（osascript、Spotlight、PDFKit、textutil）加 native/ 里的 Swift 小工具 */

const osascript = (script: string) => execTrim('osascript', ['-e', script], 5000);

const volume: VolumeControl = {
  async read() {
    const out = await osascript('set s to get volume settings\nreturn (output volume of s as text) & "," & (output muted of s as text)');
    const [lv, mu] = out.split(',');
    const level = Number(lv);
    if (!Number.isFinite(level)) throw new Error('当前输出设备不支持调节音量（例如部分 HDMI / 外接声卡）');
    return { level, muted: mu === 'true' };
  },
  async setLevel(level) { await osascript(`set volume output volume ${level}`); },
  async setMuted(muted) { await osascript(`set volume output muted ${muted}`); },
};

const PDF_JXA = `function run(argv) {
  ObjC.import('PDFKit');
  const doc = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(argv[0]));
  if (!doc || doc.isNil()) return JSON.stringify({ error: '打不开这个 PDF（可能加密或损坏）' });
  const pages = [];
  for (let i = 0; i < doc.pageCount; i++) { const s = doc.pageAtIndex(i).string; pages.push(s && !s.isNil() ? ObjC.unwrap(s) : ''); }
  const t = doc.documentAttributes.objectForKey('Title');
  return JSON.stringify({ pages, title: t && !t.isNil() ? ObjC.unwrap(t) : '' });
}`;

/** 调 bin/ivy-ocr（macOS Vision 文字识别，本机离线） */
function ocrRunner(bin: string): ((pngs: string[]) => Promise<OcrLine[][]>) | undefined {
  if (!existsSync(bin)) return undefined;
  return async (pngs) => {
    let out: string;
    try { out = await exec(bin, pngs, 60_000, 16 << 20); } catch (e) { throw new Error(`文字识别失败：${(e as Error).message}`); }
    try { return JSON.parse(out); } catch { throw new Error('文字识别输出无法解析'); }
  };
}

export function darwinPlatform(o: PlatformOptions): Platform {
  return {
    id: 'darwin',
    label: 'macOS',
    open: async (target) => { await exec('open', [target], 15000); },
    shell: (command) => ['/bin/zsh', ['-lc', command]],
    async searchFiles(dir, query) {
      return (await exec('mdfind', ['-onlyin', dir, '-name', query], 20000, 1 << 20)).split('\n').filter(Boolean);
    },
    volume,
    apps: darwinApps,
    media: darwinMedia,
    system: darwinSystem({ helper: path.join(o.binDir, 'ivy-system') }),
    documents: {
      async pdf(file) {
        const j = JSON.parse(await exec('osascript', ['-l', 'JavaScript', '-e', PDF_JXA, file], 60_000, 64 << 20));
        if (j.error) throw new Error(j.error);
        return { pages: j.pages, title: j.title };
      },
      richText: (file) => exec('textutil', ['-convert', 'txt', '-stdout', file], 60_000, 64 << 20),
    },
    ocr: ocrRunner(path.join(o.binDir, 'ivy-ocr')),
    calendar: darwinCalendar(path.join(o.binDir, 'IvyCalendar.app')),
    desktop: darwinDesktop({ helper: path.join(o.binDir, 'ivy-context') }),
  };
}
