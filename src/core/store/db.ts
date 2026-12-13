import { existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import type { Entry } from '../../shared/types';

/** 每个角色一个 SQLite 文件：记忆、心情 / 关系（kv）、完整的对话记录都在里面 */
export const DB_FILE = 'companion.db';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS memories (id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS entries (seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, data TEXT NOT NULL);
`;

export class Db {
  private raw: DatabaseSync;
  private stmts = new Map<string, StatementSync>();

  constructor(file: string) {
    if (file !== ':memory:') mkdirSync(path.dirname(file), { recursive: true });
    this.raw = new DatabaseSync(file);
    if (file !== ':memory:') this.raw.exec('PRAGMA journal_mode = WAL');
    this.raw.exec('PRAGMA synchronous = NORMAL');
    this.raw.exec(SCHEMA);
  }

  private st(sql: string) {
    let s = this.stmts.get(sql);
    if (!s) { s = this.raw.prepare(sql); this.stmts.set(sql, s); }
    return s;
  }

  run(sql: string, ...args: (string | number | null)[]) { return this.st(sql).run(...args); }
  all<T = Record<string, unknown>>(sql: string, ...args: (string | number | null)[]) { return this.st(sql).all(...args) as T[]; }

  /** 一批写入放进同一个事务：要么都成功，要么都不写 */
  tx<T>(fn: () => T): T {
    this.raw.exec('BEGIN');
    try { const r = fn(); this.raw.exec('COMMIT'); return r; } catch (e) { this.raw.exec('ROLLBACK'); throw e; }
  }

  getJson<T>(key: string): T | undefined {
    const r = this.all<{ value: string }>('SELECT value FROM kv WHERE key = ?', key)[0];
    if (!r) return undefined;
    try { return JSON.parse(r.value) as T; } catch { return undefined; }
  }

  setJson(key: string, value: unknown) {
    this.run('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, JSON.stringify(value));
  }

  close() { try { this.raw.close(); } catch { /* 已经关了 */ } }
}

const open = new Map<string, Db>();

/** 打开（同一个文件只开一次）；dir 不给就用内存库，不落盘 */
export function openDb(dir?: string): Db {
  const file = dir ? path.join(dir, DB_FILE) : ':memory:';
  if (!dir) return new Db(file);
  let d = open.get(file);
  if (!d) { d = new Db(file); importLegacyJson(d, dir); open.set(file, d); }
  return d;
}

/** 老版本把记忆、心情、关系放在这个目录下的 JSON 里：第一次打开时导入，原文件改名成 .migrated 留作备份 */
function importLegacyJson(db: Db, dir: string) {
  const read = (name: string) => {
    const f = path.join(dir, name);
    if (!existsSync(f)) return undefined;
    try { return { f, data: JSON.parse(readFileSync(f, 'utf8')) }; } catch { return undefined; }
  };
  const mem = read('memory.json'), emo = read('emotion.json'), meta = read('meta.json');
  db.tx(() => {
    if (mem) {
      for (const m of (mem.data.items ?? []) as { id: string; createdAt: number }[]) db.run('INSERT OR REPLACE INTO memories (id, created_at, data) VALUES (?, ?, ?)', m.id, m.createdAt ?? 0, JSON.stringify(m));
      if (mem.data.quota) db.setJson('memory.quota', mem.data.quota);
    }
    if (emo) db.setJson('emotion', emo.data);
    if (meta) db.setJson('meta', meta.data);
  });
  for (const x of [mem, emo, meta]) if (x) renameSync(x.f, `${x.f}.migrated`);
}

/**
 * 对话记录：全部存档，重启后接着看。
 * 本次运行里新产生的记录用自己的 id（u1、a1.0……）去更新；历史记录读回来时改用 `h<序号>` 作 id，不会和新的撞在一起。
 */
export class Transcript {
  private seqOf = new Map<string, number>();

  constructor(private db: Db) {}

  /** 最近 limit 条（旧的在前）。上次没收尾的工具调用 / 助手回复在这里补成“已中止” */
  load(limit = 300): Entry[] {
    const rows = this.db.all<{ seq: number; data: string }>('SELECT seq, data FROM entries ORDER BY seq DESC LIMIT ?', limit).reverse();
    const out: Entry[] = [];
    for (const r of rows) {
      let e: Entry;
      try { e = JSON.parse(r.data) as Entry; } catch { continue; }
      if (e.tool && (e.tool.status === 'running' || e.tool.status === 'waiting')) e = { ...e, tool: { ...e.tool, status: 'error', result: '已中止', confirmId: undefined } };
      out.push({ ...e, partial: false, id: `h${r.seq}` });
    }
    return out;
  }

  /** 保存或更新一条。还在生成 / 识别的（partial）先不存，收尾时再存 */
  put(e: Entry) {
    if (e.partial || e.id === 'live') return;
    const data = JSON.stringify(e);
    const seq = this.seqOf.get(e.id);
    if (seq !== undefined) this.db.run('UPDATE entries SET data = ? WHERE seq = ?', data, seq);
    else this.seqOf.set(e.id, Number(this.db.run('INSERT INTO entries (at, data) VALUES (?, ?)', e.at, data).lastInsertRowid));
  }

  remove(id: string) {
    const seq = this.seqOf.get(id);
    if (seq === undefined) return;
    this.seqOf.delete(id);
    this.db.run('DELETE FROM entries WHERE seq = ?', seq);
  }
}
