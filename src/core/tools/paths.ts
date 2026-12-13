import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

const HOME = homedir();

const ALIASES: [RegExp, string][] = [
  [/^(桌面|desktop)(?=\/|$)/i, 'Desktop'],
  [/^(文稿|文档|documents)(?=\/|$)/i, 'Documents'],
  [/^(下载|downloads)(?=\/|$)/i, 'Downloads'],
];

/** 读取时一律拒绝的目录（相对主目录）：密钥、凭据、系统库 */
const SENSITIVE = ['.ssh', '.gnupg', '.aws', '.kube', '.docker', '.config/gcloud', '.npmrc', '.netrc', 'Library', '.Trash', '.zsh_history', '.bash_history'];

export function defaultReadRoots() { return [HOME]; }
export function defaultWriteRoots() { return ['Desktop', 'Documents', 'Downloads'].map((d) => path.join(HOME, d)); }

/** 展开 ~ 与“桌面/文稿/下载”这类说法，返回绝对路径 */
export function expand(p: string): string {
  let s = p.trim();
  if (s === '~') s = HOME;
  else if (s.startsWith('~/')) s = path.join(HOME, s.slice(2));
  else if (!path.isAbsolute(s)) {
    for (const [re, dir] of ALIASES) if (re.test(s)) { s = path.join(HOME, dir, s.replace(re, '')); break; }
    if (!path.isAbsolute(s)) s = path.join(HOME, s);
  }
  return path.normalize(s);
}

/** 解析符号链接后的真实路径；路径不存在时解析最近的已存在父目录 */
function real(p: string): string {
  let cur = p;
  const rest: string[] = [];
  while (!existsSync(cur) && cur !== path.dirname(cur)) { rest.unshift(path.basename(cur)); cur = path.dirname(cur); }
  return path.join(realpathSync(cur), ...rest);
}

const within = (child: string, root: string) => child === root || child.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

function isSensitive(abs: string): boolean {
  const rel = path.relative(HOME, abs);
  if (rel.startsWith('..')) return false;
  return SENSITIVE.some((s) => rel === s || rel.startsWith(s + path.sep)) || /(^|\/)\.env(\.|$)/.test(rel) || /(^|\/)(id_rsa|id_ed25519)/.test(rel);
}

export function checkRead(p: string, roots: string[]): string {
  const abs = real(expand(p));
  if (isSensitive(abs)) throw new Error(`出于安全考虑，不能访问这个位置：${display(abs)}`);
  if (!roots.some((r) => within(abs, real(r)))) throw new Error(`没有权限读取：${display(abs)}`);
  return abs;
}

export function checkWrite(p: string, roots: string[]): string {
  const abs = real(expand(p));
  if (isSensitive(abs)) throw new Error(`出于安全考虑，不能修改这个位置：${display(abs)}`);
  if (!roots.some((r) => within(abs, real(r)))) throw new Error(`没有权限修改：${display(abs)}（只允许修改 ${roots.map(display).join('、')}）`);
  return abs;
}

/** 给人看（也给语音念）的路径：主目录下的常见目录用中文名 */
export function display(abs: string): string {
  const rel = path.relative(HOME, abs);
  if (rel === '') return '主目录';
  if (rel.startsWith('..')) return abs;
  const [top, ...rest] = rel.split(path.sep);
  const zh: Record<string, string> = { Desktop: '桌面', Documents: '文稿', Downloads: '下载' };
  return [zh[top] ?? top, ...rest].join('/');
}
