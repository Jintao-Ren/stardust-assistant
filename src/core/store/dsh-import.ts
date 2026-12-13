import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { Entry } from '../../shared/types';
import type { Db } from './db';

/** 找某个角色的 DSH 持久会话文件：<dshHome>/sessions/<工作目录>/ivy-<角色>/session.v4.jsonl */
function findSession(dshHome: string, id: string): string | undefined {
  const root = path.join(dshHome, 'sessions');
  if (!existsSync(root)) return undefined;
  for (const d of readdirSync(root)) {
    const f = path.join(root, d, `ivy-${id}`, 'session.v4.jsonl');
    if (existsSync(f)) return f;
  }
  return undefined;
}

/** 表情标签〔开心〕是给形象用的，对话记录里不显示 */
const stripTags = (s: string) => s.replace(/〔[^〕]{1,6}〕/g, '').trim();
const textOf = (content: unknown) => (Array.isArray(content) ? content.filter((p) => p?.type === 'text').map((p) => String(p.text ?? '')).join('') : '');

/** 把 DSH 会话记录翻成对话时间线：用户的话、助手的话（去掉表情标签）、工具调用（成对合并） */
export function entriesFromDshSession(raw: string): Entry[] {
  const out: Entry[] = [];
  const tools = new Map<string, Entry>();
  for (const line of raw.split('\n')) {
    if (!line) continue;
    let ev: { type?: string; time?: number; data?: any };
    try { ev = JSON.parse(line); } catch { continue; }
    const at = ev.time ?? 0, d = ev.data ?? {};
    if (ev.type === 'user/message') {
      if (d.source?.kind !== 'user') continue;
      const text = textOf(d.content).trim();
      if (text && !text.startsWith('【内部触发')) out.push({ id: '', kind: 'user', text, at });
    } else if (ev.type === 'assistant/message') {
      const text = stripTags(textOf(d.message?.content));
      if (text) out.push({ id: '', kind: 'assistant', text, at });
    } else if (ev.type === 'tool/call') {
      const e: Entry = { id: '', kind: 'tool', at, tool: { name: d.name, title: d.name, risk: 'safe', status: 'running', args: d.arguments } };
      tools.set(d.callId, e);
      out.push(e);
    } else if (ev.type === 'tool/result') {
      const e = tools.get(d.message?.toolCallId);
      if (e?.tool) { e.tool.status = d.message?.isError ? 'error' : 'done'; e.tool.result = textOf(d.message?.content).slice(0, 2000); e.tool.ms = Math.max(0, at - e.at); }
    }
  }
  for (const e of out) if (e.tool?.status === 'running') e.tool.status = 'error';
  return out;
}

/**
 * 一次性：这个角色的对话存档还是空的，就把 DSH 里留下的旧对话补进去（时间顺序不变）。
 * 只做一次（kv 里记标记）；找不到旧会话也记上，之后不再找。
 */
export function importDshHistory(db: Db, dshHome: string | undefined, id: string) {
  if (db.getJson('transcript.imported')) return;
  db.setJson('transcript.imported', true);
  if (!dshHome || db.all('SELECT 1 FROM entries LIMIT 1').length) return;
  const f = findSession(dshHome, id);
  if (!f) return;
  const list = entriesFromDshSession(readFileSync(f, 'utf8'));
  db.tx(() => { for (const e of list) db.run('INSERT INTO entries (at, data) VALUES (?, ?)', e.at, JSON.stringify(e)); });
  console.log(`[transcript] 从 DSH 会话补进 ${list.length} 条旧对话（${id}）`);
}
