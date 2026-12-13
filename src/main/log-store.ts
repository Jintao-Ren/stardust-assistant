import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import type { LogEntry } from '../shared/types';

/** 留多少条：启动时超过 MAX 就只留最近 KEEP 条 */
const MAX = 6000;
const KEEP = 4000;

/** 运行日志：一行一条 JSON，追加写；重启后还在 */
export class LogStore {
  private items: LogEntry[] = [];

  constructor(private file: string) {
    try {
      this.items = readFileSync(file, 'utf8').split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l) as LogEntry]; } catch { return []; } });
    } catch { /* 还没有日志 */ }
    if (this.items.length > MAX) {
      this.items = this.items.slice(-KEEP);
      this.rewrite();
    }
  }

  all(): LogEntry[] { return this.items; }

  add(e: LogEntry) {
    this.items.push(e);
    try { appendFileSync(this.file, JSON.stringify(e) + '\n'); } catch { /* 写不了也不影响对话 */ }
  }

  clear() {
    this.items = [];
    this.rewrite();
  }

  private rewrite() {
    try { writeFileSync(this.file, this.items.map((e) => JSON.stringify(e) + '\n').join('')); } catch { /* 忽略 */ }
  }
}
