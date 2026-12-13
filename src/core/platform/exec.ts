import { execFile } from 'node:child_process';

/** 运行一个程序，返回 stdout（不 trim）；出错时用 stderr 当消息 */
export const exec = (file: string, args: string[], timeout = 6000, maxBuffer = 4 << 20) =>
  new Promise<string>((resolve, reject) => {
    execFile(file, args, { timeout, maxBuffer }, (err, stdout, stderr) => (err ? reject(new Error(stderr?.trim() || err.message)) : resolve(stdout)));
  });

/** 同上，返回 trim 过的 stdout */
export const execTrim = async (file: string, args: string[], timeout?: number) => (await exec(file, args, timeout)).trim();
