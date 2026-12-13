import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CalendarError, CalendarHelper } from '../../calendar/helper';

/**
 * 调用 bin/IvyCalendar.app（见 native/IvyCalendar.swift）。
 * 它得作为 .app 用 open 启动，系统才会按它的身份弹提醒事项 / 日历的授权框；输出经 --stdout 写到临时文件里取回
 */
export function darwinCalendar(appPath: string): CalendarHelper {
  return new CalendarHelper({
    available: () => existsSync(appPath),
    run: (cmd, args, timeoutMs) => {
      const dir = mkdtempSync(path.join(tmpdir(), 'ivy-cal-'));
      const out = path.join(dir, 'out.json'), errFile = path.join(dir, 'err.txt');
      return new Promise<string>((resolve, reject) => {
        execFile('open', ['-W', '-n', '-g', '--stdout', out, '--stderr', errFile, appPath, '--args', cmd, args], { timeout: timeoutMs }, (err) => {
          try {
            // 助手跑得太快时，open -W 还没开始等它就已经退出了（“kevent() failed: No such process”）：以输出为准
            const raw = existsSync(out) ? readFileSync(out, 'utf8').trim() : '';
            if (!raw && err) throw new CalendarError(err.killed ? '日程助手没有响应（可能在等你点授权框）' : `日程助手出错：${err.message}`);
            if (!raw) throw new CalendarError(`日程助手没有输出${existsSync(errFile) ? `：${readFileSync(errFile, 'utf8').slice(0, 200)}` : ''}`);
            resolve(raw);
          } catch (e) {
            reject(e);
          } finally {
            rmSync(dir, { recursive: true, force: true });
          }
        });
      });
    },
  });
}
