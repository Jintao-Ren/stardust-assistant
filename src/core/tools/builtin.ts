import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { mkdir, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { checkRead, checkWrite, display, expand } from './paths';

const show = (p: unknown) => (typeof p === 'string' && p ? display(expand(p)) : '');
import type { Tool } from './types';
import { setVolume } from './system';
import { listRunningApps, openApp } from './apps';
import { mediaControl, playMusic, searchMusic } from './media';
import { readDocument } from './reading';
import { platform } from '../platform';

const MAX_LIST = 150;
const MAX_READ_CHARS = 8000;
/** 可执行或安装类文件：不直接打开（macOS、Windows 的都列上） */
const EXEC_EXT = new Set(['.command', '.sh', '.pkg', '.dmg', '.scpt', '.workflow', '.terminal', '.jar', '.exe', '.msi', '.bat', '.cmd', '.ps1', '.vbs', '.lnk', '.scr']);

const fmtSize = (n: number) => (n < 1024 ? `${n}B` : n < 1 << 20 ? `${(n / 1024).toFixed(0)}KB` : `${(n / (1 << 20)).toFixed(1)}MB`);
const fmtDate = (d: Date) => d.toLocaleDateString('zh-CN');
const preview = (items: string[], n = 6) => items.slice(0, n).join('、') + (items.length > n ? ` 等共 ${items.length} 项` : '');

export const getDatetime: Tool = {
  name: 'get_datetime',
  description: '获取当前的日期、星期和时间。用户问“今天几号/现在几点/星期几”时使用。',
  parameters: { type: 'object', properties: {} },
  risk: 'safe',
  title: () => '查看时间',
  async run() {
    const d = new Date();
    return `${d.toLocaleString('zh-CN', { dateStyle: 'full', timeStyle: 'medium' })}（时区 ${Intl.DateTimeFormat().resolvedOptions().timeZone}）`;
  },
};

export const listDirectory: Tool = {
  name: 'list_directory',
  description: '列出一个文件夹里的文件和子文件夹（名称、类型、大小、修改日期）。桌面路径是 ~/Desktop，下载是 ~/Downloads，文稿是 ~/Documents。整理文件前先用它看清现状。',
  parameters: { type: 'object', properties: { path: { type: 'string', description: '文件夹路径，如 ~/Desktop' }, show_hidden: { type: 'boolean', description: '是否包含隐藏文件，默认否' } }, required: ['path'] },
  risk: 'safe',
  title: (a) => `查看 ${show(a.path)}`,
  async run(a, ctx) {
    const dir = checkRead(a.path, ctx.readRoots);
    const names = (await readdir(dir)).filter((n) => a.show_hidden || !n.startsWith('.')).sort((x, y) => x.localeCompare(y, 'zh-CN'));
    const lines: string[] = [];
    for (const n of names.slice(0, MAX_LIST)) {
      try {
        const s = await stat(path.join(dir, n));
        lines.push(`${n} | ${s.isDirectory() ? '文件夹' : '文件'} | ${s.isDirectory() ? '-' : fmtSize(s.size)} | ${fmtDate(s.mtime)}`);
      } catch { lines.push(`${n} | 无法读取`); }
    }
    return `${display(dir)} 共 ${names.length} 项${names.length > MAX_LIST ? `（只显示前 ${MAX_LIST} 项）` : ''}：\n${lines.join('\n') || '（空）'}`;
  },
};

export const readTextFile: Tool = {
  name: 'read_text_file',
  description: '读取一个文本文件的内容（前 8000 字）。只适合文本、代码、笔记等，不能读图片或二进制。',
  parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  risk: 'safe',
  title: (a) => `读取 ${show(a.path)}`,
  async run(a, ctx) {
    const file = checkRead(a.path, ctx.readRoots);
    const s = await stat(file);
    if (s.isDirectory()) throw new Error('这是文件夹，请用 list_directory');
    if (s.size > 2 << 20) throw new Error(`文件太大（${fmtSize(s.size)}）`);
    const buf = await readFile(file);
    if (buf.subarray(0, 4096).includes(0)) throw new Error('这是二进制文件，无法作为文本读取');
    const text = buf.toString('utf8');
    return text.length > MAX_READ_CHARS ? `${text.slice(0, MAX_READ_CHARS)}\n…（内容过长，已截断，全文 ${text.length} 字）` : text;
  },
};

export const searchFiles: Tool = {
  name: 'search_files',
  description: '按文件名在电脑上搜索文件（使用 Spotlight）。返回最多 30 个匹配项的路径。',
  parameters: { type: 'object', properties: { query: { type: 'string', description: '文件名里包含的关键词' }, directory: { type: 'string', description: '限定搜索的文件夹，默认主目录' } }, required: ['query'] },
  risk: 'safe',
  title: (a) => `搜索“${a.query ?? ''}”`,
  async run(a, ctx) {
    const dir = checkRead(a.directory || '~', ctx.readRoots);
    const hits: string[] = [];
    for (const line of await platform().searchFiles!(dir, String(a.query))) {
      try { checkRead(line, ctx.readRoots); hits.push(line); } catch { /* 跳过敏感或越权的结果 */ }
      if (hits.length >= 30) break;
    }
    return hits.length ? hits.join('\n') : '没有找到匹配的文件';
  },
};

export const openTarget: Tool = {
  name: 'open_target',
  description: '打开一个应用（如“Safari”“微信”“网易云音乐”，用用户说的名字即可，已经开着的会切到前台）、一个文件/文件夹路径，或一个网址（http/https）。',
  parameters: { type: 'object', properties: { target: { type: 'string', description: '应用名、路径或网址' } }, required: ['target'] },
  risk: 'safe',
  title: (a) => `打开 ${a.target ?? ''}`,
  async run(a, ctx) {
    const t = String(a.target).trim();
    if (/^https?:\/\//i.test(t)) { await platform().open(t); return `已打开网址 ${t}`; }
    if (/^(~|\/|桌面|文稿|文档|下载|desktop|documents|downloads)/i.test(t)) {
      const p = checkRead(t, ctx.readRoots);
      if (EXEC_EXT.has(path.extname(p).toLowerCase())) throw new Error('出于安全考虑，不能直接打开可执行或安装类文件');
      await platform().open(p);
      return `已打开 ${display(p)}`;
    }
    return openApp(t);
  },
};

export const createDirectory: Tool = {
  name: 'create_directory',
  description: '新建文件夹（可以一次建多级）。',
  parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  risk: 'safe',
  title: (a) => `新建文件夹 ${show(a.path)}`,
  async run(a, ctx) {
    const dir = checkWrite(a.path, ctx.writeRoots);
    await mkdir(dir, { recursive: true });
    return `已创建 ${display(dir)}`;
  },
};

interface Move { from: string; to: string }

/**
 * 目标如果是文件夹（已存在；或以 / 结尾；或文件移到一个不带扩展名的不存在路径），就移进去并保留原名，必要时创建文件夹。
 * 与工具说明和确认文案保持一致，避免模型传“文件夹路径”却被当成新文件名。
 */
async function resolveDest(m: Move, ctx: { writeRoots: string[] }): Promise<{ from: string; to: string }> {
  const from = checkWrite(m.from, ctx.writeRoots);
  let to = checkWrite(m.to, ctx.writeRoots);
  const exists = existsSync(to);
  const intoDir = exists
    ? (await stat(to)).isDirectory()
    : m.to.endsWith('/') || (!path.extname(to) && existsSync(from) && (await stat(from)).isFile());
  if (intoDir) {
    if (!exists) await mkdir(to, { recursive: true });
    to = checkWrite(path.join(to, path.basename(from)), ctx.writeRoots);
  }
  return { from, to };
}

export const movePaths: Tool = {
  name: 'move_paths',
  description:
    '移动或重命名文件/文件夹。一次提交完整方案（可以包含很多项），系统会统一向用户确认一次。to 可以是目标文件夹（会移进去并保留原名，文件夹不存在会自动创建），也可以是新的完整路径。不会覆盖已存在的文件。',
  parameters: {
    type: 'object',
    properties: { moves: { type: 'array', items: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' } }, required: ['from', 'to'] } } },
    required: ['moves'],
  },
  risk: 'confirm',
  title: (a) => `移动 ${a.moves?.length ?? 0} 项`,
  confirmation(a, ctx) {
    const moves: Move[] = a.moves ?? [];
    const byDir = new Map<string, string[]>();
    for (const m of moves) {
      const from = checkWrite(m.from, ctx.writeRoots), to = checkWrite(m.to, ctx.writeRoots);
      const dest = path.extname(to) && !existsSync(to) ? path.dirname(to) : to;
      byDir.set(dest, [...(byDir.get(dest) ?? []), path.basename(from)]);
    }
    const parts = [...byDir].map(([d, names]) => `${names.length} 项移到“${display(d)}”`);
    const detail = [...byDir].map(([d, names]) => `→ ${display(d)}：${preview(names, 12)}`).join('\n');
    return { speech: `我准备把${parts.join('，')}，可以吗？`, detail: `移动 ${moves.length} 项：\n${detail}` };
  },
  async run(a, ctx) {
    const moves: Move[] = a.moves ?? [];
    const done: string[] = [], failed: string[] = [];
    for (const m of moves) {
      if (ctx.signal.aborted) { failed.push(`${m.from}：已中止`); break; }
      try {
        const { from, to } = await resolveDest(m, ctx);
        if (!existsSync(from)) throw new Error('源文件不存在');
        if (existsSync(to)) throw new Error('目标已存在，未覆盖');
        await mkdir(path.dirname(to), { recursive: true });
        await rename(from, to);
        done.push(`${display(from)} → ${display(to)}`);
      } catch (e) { failed.push(`${m.from}：${(e as Error).message}`); }
    }
    return `成功 ${done.length} 项，失败 ${failed.length} 项。${failed.length ? '\n失败：\n' + failed.join('\n') : ''}`;
  },
};

export const trashPaths: Tool = {
  name: 'trash_paths',
  description: '把文件或文件夹移到废纸篓（可以从废纸篓恢复）。需要用户确认。',
  parameters: { type: 'object', properties: { paths: { type: 'array', items: { type: 'string' } } }, required: ['paths'] },
  risk: 'confirm',
  title: (a) => `移到废纸篓 ${a.paths?.length ?? 0} 项`,
  confirmation(a, ctx) {
    const names = (a.paths as string[]).map((p) => path.basename(checkWrite(p, ctx.writeRoots)));
    return { speech: `我准备把${preview(names, 3)}移到废纸篓，可以吗？`, detail: `移到废纸篓：\n${names.join('\n')}` };
  },
  async run(a, ctx) {
    let n = 0;
    const failed: string[] = [];
    for (const p of a.paths as string[]) {
      if (ctx.signal.aborted) break;
      try { await ctx.trash(checkWrite(p, ctx.writeRoots)); n++; } catch (e) { failed.push(`${p}：${(e as Error).message}`); }
    }
    return `已移到废纸篓 ${n} 项${failed.length ? `；失败：${failed.join('；')}` : ''}`;
  },
};

export const writeTextFile: Tool = {
  name: 'write_text_file',
  description: '新建一个文本文件并写入内容。默认不覆盖已存在的文件。需要用户确认。',
  parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' }, overwrite: { type: 'boolean' } }, required: ['path', 'content'] },
  risk: 'confirm',
  title: (a) => `写入 ${show(a.path)}`,
  confirmation(a, ctx) {
    const p = checkWrite(a.path, ctx.writeRoots);
    return { speech: `我准备在${display(path.dirname(p))}里${existsSync(p) ? '覆盖' : '新建'}“${path.basename(p)}”，可以吗？`, detail: `${existsSync(p) ? '覆盖' : '新建'} ${display(p)}（${String(a.content).length} 字）\n${String(a.content).slice(0, 200)}` };
  },
  async run(a, ctx) {
    const p = checkWrite(a.path, ctx.writeRoots);
    if (existsSync(p) && !a.overwrite) throw new Error('文件已存在，未覆盖');
    await mkdir(path.dirname(p), { recursive: true });
    await writeFile(p, String(a.content), 'utf8');
    return `已写入 ${display(p)}`;
  },
};

export const runShell: Tool = {
  name: 'run_shell',
  description: '在终端执行一条 shell 命令并返回输出（20 秒超时）。只在其他工具做不到时使用。每次都需要用户确认。',
  parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
  risk: 'danger',
  title: (a) => `执行命令 ${String(a.command ?? '').slice(0, 30)}`,
  confirmation: (a) => ({ speech: `我要执行一条命令：${String(a.command).slice(0, 60)}，可以吗？`, detail: `执行命令：\n${a.command}` }),
  async run(a) {
    const out = await new Promise<string>((resolve) => {
      const [file, args] = platform().shell(String(a.command));
      execFile(file, args, { timeout: 20000, maxBuffer: 1 << 20, cwd: homedir() }, (err, stdout, stderr) =>
        resolve(`${err ? `退出码/错误：${err.message}\n` : ''}${stdout}${stderr ? `\n[stderr] ${stderr}` : ''}`));
    });
    return out.length > 4000 ? `${out.slice(0, 4000)}\n…（输出已截断）` : out || '（无输出）';
  },
};

/** 内置工具。这台电脑的平台没有的能力（见 platform/），对应的工具不给 */
export function builtinTools(opts: { allowShell?: boolean } = {}): Tool[] {
  const p = platform();
  const tools = [getDatetime, listDirectory, readTextFile];
  if (p.searchFiles) tools.push(searchFiles);
  tools.push(openTarget, readDocument);
  if (p.apps) tools.push(listRunningApps);
  if (p.media?.netease) tools.push(searchMusic, playMusic);
  if (p.media) tools.push(mediaControl);
  if (p.volume) tools.push(setVolume);
  tools.push(createDirectory, movePaths, trashPaths, writeTextFile);
  if (opts.allowShell) tools.push(runShell);
  return tools;
}
