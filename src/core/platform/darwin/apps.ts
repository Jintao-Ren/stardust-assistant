import { homedir } from 'node:os';
import path from 'node:path';
import { exec } from '../exec';
import type { AppInfo, AppsControl } from '../types';

/** 应用感知（macOS）：正在运行的用 lsappinfo，已安装的用 Spotlight 按显示名找 */

/** 解析 `lsappinfo list` 的输出，只要有界面的应用（Dock 里能看到的那些） */
export function parseLsappinfo(text: string): AppInfo[] {
  const apps: AppInfo[] = [];
  for (const block of text.split(/\n(?=\s*\d+\) ")/)) {
    const name = /^\s*\d+\) "(.+?)" ASN:/m.exec(block)?.[1];
    const p = /bundle path="(.+?)"/.exec(block)?.[1];
    if (!name || !p || !/type="Foreground"/.test(block)) continue;
    apps.push({ name, path: p, bundleId: /bundleID="(.+?)"/.exec(block)?.[1], running: true });
  }
  return apps;
}

export const darwinApps: AppsControl = {
  async running() {
    return parseLsappinfo(await exec('lsappinfo', ['list'], 5000));
  },
  async front() {
    const asn = (await exec('lsappinfo', ['front'], 5000)).trim();
    if (!asn) return undefined;
    return /"LSDisplayName"="(.+?)"/.exec(await exec('lsappinfo', ['info', '-only', 'name', asn], 5000))?.[1];
  },
  async installed(query) {
    const q = query.replace(/["\\*]/g, '').trim();
    if (!q) return [];
    const dirs = ['/Applications', '/System/Applications', path.join(homedir(), 'Applications')];
    const out = await exec('mdfind', [...dirs.flatMap((d) => ['-onlyin', d]), `kMDItemContentType == "com.apple.application-bundle" && (kMDItemDisplayName == "*${q}*"cd || kMDItemFSName == "*${q}*"cd)`], 5000);
    const paths = out.split('\n').filter(Boolean).slice(0, 12);
    return Promise.all(paths.map(async (p) => {
      const name = (await exec('mdls', ['-name', 'kMDItemDisplayName', '-raw', p], 5000).catch(() => '')).trim().replace(/\.app$/, '');
      return { name: name && name !== '(null)' ? name : path.basename(p, '.app'), path: p };
    }));
  },
  async launch(app) {
    await exec('open', [app.path], 5000);
  },
};
