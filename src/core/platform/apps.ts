import path from 'node:path';
import type { AppInfo, AppsControl } from './types';

/**
 * 按用户说的名字找应用（各平台共用）：用户说的是显示名（“网易云音乐”“音乐”），而程序文件常常是英文名（NeteaseMusic.app、Music.app）。
 * 先看正在运行的应用，再按显示名找已安装的应用。
 */

const norm = (s: string) => s.toLowerCase().replace(/\.(app|exe|lnk)$/, '').replace(/[\s·・\-_]/g, '');
const fileName = (p: string) => path.basename(p).replace(/\.(app|exe|lnk)$/i, '');

/** 在候选里找用户说的应用：先精确（显示名或文件名），再包含（“网易云”→“网易云音乐”）。纯函数，便于测试 */
export function matchApp(query: string, apps: AppInfo[], exactOnly = false): AppInfo | undefined {
  const q = norm(query);
  if (!q) return undefined;
  const exact = apps.find((a) => norm(a.name) === q || norm(fileName(a.path)) === q);
  if (exact || exactOnly) return exact;
  if (q.length < 2) return undefined;
  // 说的是名字的一部分（“网易云”→“网易云音乐”）：取最短的那个，最接近原话
  const partial = apps.filter((a) => norm(a.name).includes(q) || norm(fileName(a.path)).includes(q));
  if (partial.length) return partial.sort((x, y) => x.name.length - y.name.length)[0];
  // 原话里带了多余的字（“网易云音乐客户端”）：取原话里包含的最长名字，避免被“音乐”这种短名抢走
  const within = apps.filter((a) => norm(a.name).length >= 2 && q.includes(norm(a.name)));
  return within.sort((x, y) => y.name.length - x.name.length)[0];
}

/** 把用户说的应用名解析成真实的应用：精确匹配优先（运行中 > 已安装），再退到包含匹配 */
export async function resolveApp(apps: AppsControl, query: string): Promise<AppInfo | undefined> {
  const running = await apps.running().catch(() => []);
  const r = matchApp(query, running, true);
  if (r) return r;
  const installed = await apps.installed(query).catch(() => []);
  return matchApp(query, installed, true) ?? matchApp(query, running) ?? matchApp(query, installed);
}
