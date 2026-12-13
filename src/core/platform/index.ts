import path from 'node:path';
import { darwinPlatform } from './darwin';
import { genericPlatform } from './generic';
import type { Platform, PlatformOptions } from './types';

export * from './types';

let options: PlatformOptions = { binDir: path.join(process.cwd(), 'bin') };
let current: Platform | undefined;

/** 当前这台电脑的平台能力（第一次用时按 process.platform 创建） */
export function platform(): Platform {
  return (current ??= create(process.platform, options));
}

/** 启动时调一次：原生小工具在哪、打开文件用什么（主进程） */
export function initPlatform(o: Partial<PlatformOptions>): Platform {
  options = { ...options, ...o };
  current = undefined;
  return platform();
}

/** 换成指定的平台实现（测试用） */
export function setPlatform(p: Platform | undefined) { current = p; }

function create(id: string, o: PlatformOptions): Platform {
  return id === 'darwin' ? darwinPlatform(o) : genericPlatform(id, o);
}
