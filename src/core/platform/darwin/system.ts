import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { execTrim } from '../exec';
import { Notice, type Battery, type SystemControl } from '../types';

/** 快捷指令的名字（scripts/make-shortcuts.mjs 生成、用户点一下导入）：macOS 没有开关系统勿扰的接口，只能借快捷指令 */
export const FOCUS_SHORTCUT = { on: '艾薇·开启勿扰', off: '艾薇·关闭勿扰' } as const;

/** 解析 `pmset -g batt` */
export function parseBattery(text: string): Battery {
  const onAC = /AC Power/.test(text);
  const m = /(\d+)%;\s*([^;]+);\s*([^\s]+)?/.exec(text);
  if (!m) return { present: false, onAC };
  const state = m[2].trim();
  const remaining = m[3] && /^\d+:\d+$/.test(m[3]) && m[3] !== '0:00' ? m[3] : undefined;
  return { present: true, percent: Number(m[1]), charging: /^charging|^finishing/.test(state), onAC, remaining };
}

/**
 * 系统控制（macOS）：亮屏 / 关屏（caffeinate、pmset）、防休眠（后台挂一个 caffeinate）、亮度（bin/ivy-system，系统 DisplayServices）、
 * 深色 / 浅色（System Events）、电量（pmset）、系统勿扰（快捷指令）。
 * exec 能换成假的（测试用）
 */
export function darwinSystem(o: { helper: string; exec?: (cmd: string, args: string[], timeout?: number) => Promise<string> }): SystemControl {
  const run = o.exec ?? execTrim;
  return {
    async wakeDisplay() { await run('caffeinate', ['-u', '-t', '2']).catch(() => {}); }, // -u 模拟用户活动，屏幕亮起
    async sleepDisplay() { await run('pmset', ['displaysleepnow']); },
    keepAwake(minutes) {
      // -d 不熄屏 -i 不休眠；-w 跟着艾薇的进程，艾薇退出时一起结束
      const proc = spawn('caffeinate', ['-d', '-i', '-w', String(process.pid), '-t', String(minutes * 60)], { stdio: 'ignore' });
      return {
        stop: () => { if (proc.exitCode === null) proc.kill(); },
        onEnd: (cb) => { proc.on('exit', cb); proc.on('error', cb); },
      };
    },
    brightness: {
      async read() {
        if (!existsSync(o.helper)) throw new Notice('还没有调亮度的小工具，需要先运行 npm run setup:native。');
        return level(await run(o.helper, ['brightness']));
      },
      async set(v) { return level(await run(o.helper, ['brightness', String(v / 100)])); },
    },
    appearance: {
      async isDark() { return (await run('defaults', ['read', '-g', 'AppleInterfaceStyle']).catch(() => '')) === 'Dark'; },
      async setDark(dark) {
        try {
          await run('osascript', ['-e', `tell application "System Events" to tell appearance preferences to set dark mode to ${dark}`]);
        } catch (e) {
          if (/-1743|not authorized|不允许/.test((e as Error).message)) throw new Notice('没有“控制 System Events”的权限，切换不了外观。需要在 系统设置 → 隐私与安全性 → 自动化 里允许运行艾薇的程序控制 System Events。');
          throw e;
        }
      },
    },
    async battery() { return parseBattery(await run('pmset', ['-g', 'batt'])); },
    async focus(on) {
      const name = on ? FOCUS_SHORTCUT.on : FOCUS_SHORTCUT.off;
      const installed = (await run('shortcuts', ['list'], 15_000).catch(() => '')).split('\n').map((l) => l.trim());
      if (!installed.includes(name)) {
        const dir = path.join(path.dirname(o.helper), '..', '.cache/shortcuts');
        const files = [FOCUS_SHORTCUT.on, FOCUS_SHORTCUT.off].map((n) => path.join(dir, `${n}.shortcut`));
        if (files.every(existsSync)) {
          for (const f of files) await run('open', [f]).catch(() => {});
          throw new Notice(`系统的勿扰还没接上：需要先添加两个快捷指令（“${FOCUS_SHORTCUT.on}”和“${FOCUS_SHORTCUT.off}”）。已经帮用户打开了导入窗口，请他各点一次“添加快捷指令”，加好后再说一次。`);
        }
        throw new Notice(`系统的勿扰还没接上：需要先生成并添加快捷指令。请用户在终端运行 node scripts/make-shortcuts.mjs --open，在弹出的窗口里各点一次“添加快捷指令”，再来说一次。`);
      }
      await run('shortcuts', ['run', name], 30_000);
      return `已经${on ? '打开' : '关闭'}系统的勿扰模式（菜单栏的月亮图标${on ? '会亮起来' : '会消失'}）。`;
    },
  };

  function level(out: string) {
    const r = JSON.parse(out);
    if (!r.ok) throw new Error(r.error);
    return Math.round(r.level * 100);
  }
}
