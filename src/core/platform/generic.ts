import { spawn } from 'node:child_process';
import type { Platform, PlatformOptions } from './types';

/**
 * 还没有专门适配的系统（Windows、Linux）：只有打开文件 / 网址和终端命令，其余能力都没有，对应的工具不注册。
 * 打开优先用主进程传进来的实现（Electron 的 shell），没有时 Linux 用 xdg-open。
 */
export function genericPlatform(id: string, o: PlatformOptions): Platform {
  const win = id === 'win32';
  return {
    id,
    label: win ? 'Windows' : id === 'linux' ? 'Linux' : id,
    async open(target) {
      if (o.opener) return o.opener(target);
      if (win) throw new Error('这台电脑上还不支持直接打开');
      await new Promise<void>((resolve, reject) => {
        const p = spawn('xdg-open', [target], { stdio: 'ignore', detached: true });
        p.on('error', reject);
        p.on('spawn', () => { p.unref(); resolve(); });
      });
    },
    shell: (command) => (win ? ['powershell.exe', ['-NoProfile', '-Command', command]] : ['/bin/sh', ['-lc', command]]),
    documents: {},
  };
}
