// 拿某个角色记忆库的副本试一次“整理老记忆”（真实调用模型），看分人、清琐事、合并得对不对；原库不动。
// 用法：REORG_CHAR=nangua npm run e2e memory-reorg
import { copyFileSync, existsSync, mkdtempSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/core/config';
import { Companion } from '../src/core/companion';
import { deepseekChat, openaiChat } from '../src/core/companion/llm';

const cfg = loadConfig('config/volc.local.json');
const id = process.env.REORG_CHAR ?? 'nangua';
const src = path.join(homedir(), 'Library/Application Support/stardust-assistant/companion/characters', id);
const dir = mkdtempSync(path.join(tmpdir(), `reorg-${id}-`));
for (const f of ['companion.db', 'companion.db-wal', 'companion.db-shm']) if (existsSync(path.join(src, f))) copyFileSync(path.join(src, f), path.join(dir, f));
const chat = cfg.dsh?.apiKey ? deepseekChat(cfg.dsh) : openaiChat(cfg.llm!);
const people = (process.env.REORG_PEOPLE ?? '老金').split(/[,，]/).filter(Boolean);
const before = new Companion({ dir, name: process.env.REORG_NAME ?? '南瓜', now: Date.now });
const show = (c: Companion) => c.memory.active().map((m) => `  ${m.who ? `[${m.who}]` : m.about ? `[${m.about}]` : '[用户]'} ${m.text}`).join('\n');
console.log(`整理前 ${before.memory.active().length} 条：\n${show(before)}`);
before.meta.memVersion = 1;
(before as unknown as { saveMeta(): void }).saveMeta();
const t0 = performance.now();
// 记忆版本旧，构造时就会在后台整理一次（和真实启动一样）
const c = new Companion({ dir, name: process.env.REORG_NAME ?? '南瓜', chat, now: Date.now, people: () => people, log: (m) => console.log(m) });
await c.idle();
console.log(`\n日记 + 整理用了 ${Math.round(performance.now() - t0)}ms，记忆版本 ${c.meta.memVersion}`);
console.log(`整理后 ${c.memory.active().length} 条：\n${show(c)}`);
console.log(`\n收起来的：\n${c.memory.archived().map((m) => `  (${m.archivedBy}) ${m.text}`).join('\n')}`);
console.log(`\n翻记忆“置身事内”：\n${c.lookBack('置身事内')}`);
console.log(`\n翻记忆“面试”：\n${c.lookBack('面试')}`);
console.log(`\n副本在 ${dir}`);
process.exit(0);
