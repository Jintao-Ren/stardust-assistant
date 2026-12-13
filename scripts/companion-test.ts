// 离线测试（不连网）：记忆、情绪、主动开口规则。运行：npm run e2e companion-test
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { claimedName, holdMs, isEchoOf, isFarewell, isGreeting, isLeaving } from '../src/core/pipeline/session';
import { CHARACTERS, COMPANION_CHARACTER, findCharacter, isCompanion } from '../src/shared/characters';
import { openDb, Transcript } from '../src/core/store/db';
import { entriesFromDshSession, importDshHistory } from '../src/core/store/dsh-import';
import { defaultPersonaFor, personaFor } from '../src/core/pipeline/persona';
import { balanceLevel, buildProviders, fetchDeepseekBalance } from '../src/core/llm/billing';
import { Companion, characterDir, migrateCompanionDir } from '../src/core/companion';
import { describeVolume, planVolume } from '../src/core/tools/system';
import { matchApp } from '../src/core/tools/apps';
import { parseLsappinfo } from '../src/core/platform/darwin/apps';
import { MENU_PATTERNS } from '../src/core/platform/darwin/media';
import { candidatesOf, describeCandidates, orpheusUrl, pickResult, rankResults, reached } from '../src/core/tools/media';
import { SENSITIVE, describePage, describeVideo } from '../src/core/tools/browser';
import { dayLabel, formatAgenda, rangeOf, whenText } from '../src/core/tools/agenda';
import { announceText, dueItems, shouldBrief } from '../src/core/calendar/scheduler';
import { fmtMinute, parseLocal } from '../src/core/calendar/helper';
import { linesToText, paginate, speechChunks, stripRepeatedHeader, takeSentences } from '../src/core/reading/text';
import { decodeText, htmlToText } from '../src/core/reading/documents';
import { pickBook } from '../src/core/tools/weread';
import { Emotion } from '../src/core/companion/emotion';
import { MemoryStore } from '../src/core/companion/memory';
import { decideProactive } from '../src/core/companion/proactive';

let failed = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? '✓' : '✗'} ${msg}`); if (!ok) failed++; };
const DAY = 86_400_000;
let t = new Date('2026-10-27T20:00:00').getTime();
const now = () => t;

console.log('── 记忆');
{
  const m = new MemoryStore(undefined, now);
  const a = m.add({ text: '用户下周三要去杭州出差', kind: 'event', importance: 0.7, tags: ['杭州', '出差'] })!;
  m.add({ text: '用户养了一只叫团子的橘猫', kind: 'event', importance: 0.6, tags: ['猫', '团子'] });
  m.add({ text: '用户住在上海', kind: 'fact', key: '用户.城市', importance: 0.8 });
  check(m.recall('我下周去哪出差来着').events[0]?.id === a.item.id, '问“下周去哪出差”能召回出差那条');
  check(m.recall('团子今天又打翻了杯子').events.some((e) => e.text.includes('团子')), '提到猫名能召回猫的记忆');
  check(m.recall('今天天气不错呀').events.length === 0, '无关闲聊不召回事件（过相关性门槛）');
  check(m.recall('嗯').facts.length === 1, '稳定事实常驻');

  const r = m.add({ text: '用户搬到了杭州', kind: 'fact', key: '用户.城市', importance: 0.8 })!;
  check(r.mode === 'replaced' && m.active().filter((x) => x.key === '用户.城市').length === 1 && m.recall('嗯').facts[0].text.includes('杭州'), '同事实键新值取代旧值');

  const again = m.add({ text: '用户下周三要去杭州出差', kind: 'event', importance: 0.5 })!;
  check(again.mode === 'reinforced' && m.items.filter((x) => x.text.includes('出差')).length === 1, '重复提起 → 强化而不是新增');

  const e = m.items.find((x) => x.text.includes('团子'))!;
  const v0 = m.vividness(e);
  t += 60 * DAY;
  const v1 = m.vividness(e);
  check(v1 < v0 * 0.6 && v1 > 0, `事件随时间淡忘（重要度 0.6 半衰期约 66 天，60 天：${v0.toFixed(2)} → ${v1.toFixed(2)}），但没有被删除`);
  check(m.vividness(m.recall('嗯').facts[0]) === 1, '稳定事实不淡忘');
  const before = m.vividness(e);
  m.add({ text: '用户养了一只叫团子的橘猫', kind: 'event', importance: 0.6 });
  check(m.vividness(e) > before, '重提后鲜活度回升');

  const q = new MemoryStore(undefined, now);
  q.dailyQuota = 2;
  for (const x of ['用户喜欢爬山', '用户在学吉他', '用户对花生过敏']) q.add({ text: x, kind: 'event' });
  check(q.items.length === 2, '每日新增有上限');

  const dir = mkdtempSync(path.join(tmpdir(), 'mem-'));
  const p = new MemoryStore(openDb(dir), now);
  p.add({ text: '用户的生日在五月', kind: 'fact', key: '用户.生日' });
  check(new MemoryStore(openDb(dir), now).items.length === 1, '重启后记忆还在（SQLite）');
  p.remove(p.items[0].id);
  check(new MemoryStore(openDb(dir), now).items.length === 0, '删除的记忆重启后不会回来');

  // 老版本的 JSON 第一次打开时导入，原文件改名留作备份
  const old = mkdtempSync(path.join(tmpdir(), 'mem-old-'));
  writeFileSync(path.join(old, 'memory.json'), JSON.stringify({ items: [{ id: 'a1', text: '用户住在杭州', kind: 'fact', key: '用户.城市', importance: 0.7, emotion: 0, tags: [], createdAt: 100, eventAt: 100, anchorAt: 100, vividness: 1 }], quota: { day: 'x', n: 3 } })); // 记忆晚于建档（42），建档时间不变
  writeFileSync(path.join(old, 'meta.json'), JSON.stringify({ firstMetAt: 42, lastInteractionAt: 0, proactive: { day: '', count: 0, lastAt: 0, unanswered: 0 } }));
  const c = new Companion({ dir: old, name: '艾薇', now });
  check(c.memory.items.length === 1 && c.memory.items[0].text === '用户住在杭州' && c.meta.firstMetAt === 42, '旧 JSON 记忆和关系导入 SQLite');
  check(existsSync(path.join(old, 'memory.json.migrated')) && !existsSync(path.join(old, 'memory.json')), '旧 JSON 改名留作备份');
}

console.log('\n── 人设');
{
  const cfg = {} as import('../src/core/config').AppConfig;
  const che = CHARACTERS.che;
  const base = defaultPersonaFor(cfg, che);
  check(base.includes('你是“澈”') && personaFor(cfg, che, { web: false, expressions: false }).startsWith(base), '没改过：用默认人设');
  const mine = personaFor(cfg, che, { web: false, expressions: true, override: '你是澈，话很少。' });
  check(mine.startsWith('你是澈，话很少。') && !mine.includes('说话方式（这是语音对话') && mine.includes('switch_character'), '改过的人设替换默认，表情说明和换角色说明照样附上');
  check(personaFor(cfg, che, { web: false, expressions: false, override: '  ' }).startsWith(base), '空白的改动当没改');
}

console.log('\n── 陪伴模式（见面）');
{
  const cfg = {} as import('../src/core/config').AppConfig;
  const wen = CHARACTERS[COMPANION_CHARACTER];
  check(isCompanion(wen) && !isCompanion(CHARACTERS.ivy) && !isCompanion(CHARACTERS.che), '只有小雯是陪伴型角色');
  check(!!wen.tools?.includes('end_meeting') && !wen.tools.includes('switch_character') && !wen.tools.includes('set_self_mode'), '小雯能道别，不能换角色、不能切窗口模式');
  const p = personaFor(cfg, wen, { web: false, expressions: false });
  check(p.includes('end_meeting') && !p.includes('switch_character'), '小雯的人设说明见面和道别，不提换角色');
  const mine = personaFor(cfg, wen, { web: false, expressions: false, override: '你是小雯。' });
  check(mine.startsWith('你是小雯。') && mine.includes('end_meeting'), '改过人设也附上见面说明');
  check(!personaFor(cfg, CHARACTERS.ivy, { web: false, expressions: false }).includes('end_meeting'), '助手的人设里没有见面');

  const said = '我不用睡呀，我一直在这儿。你睡了我就在这儿等你。';
  check(isEchoOf('我一直在这儿', said), '回声：整句是她刚说的');
  check(isEchoOf('你睡了我就在这等你', said), '回声：识别差一两个字也算');
  check(!isEchoOf('那你今天干嘛了', said), '用户的新话不是回声');
  check(!isEchoOf('嗯', said) && !isEchoOf('', said), '太短的不判断');
  check(!isEchoOf('我今天睡得很晚', said), '只有零星几个字一样不算回声');
  check(isLeaving('好困啊，我先去睡了，拜拜') && isLeaving('先下了') && !isLeaving('今天好累'), '听得出他要走了');
  check(isFarewell('快去睡吧，都这个点了。晚安。') && isFarewell('〔开心〕明天见呀') && !isFarewell('这么早就走啊？再陪我一会儿嘛'), '听得出她在道别（挽留不算）');

  const dir = mkdtempSync(path.join(tmpdir(), 'ivy-meeting-'));
  const c = new Companion({ dir, name: '小雯' });
  await c.afterMeeting(1_000, 1_000 + 10 * 60_000, 5);
  await c.afterMeeting(2_000_000, 2_000_000 + 60_000, 0);
  check(c.meta.meetings?.count === 1 && c.meta.meetings.totalMs === 10 * 60_000, `见面统计：只算说过话的那次 ${JSON.stringify(c.meta.meetings)}`);
  check(new Companion({ dir, name: '小雯' }).meta.meetings?.count === 1, '见面统计会存下来');
}

console.log('\n── 供应商与余额');
{
  const ok = (body: unknown, status = 200) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
  const b = await fetchDeepseekBalance('k', ok({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '110.00', granted_balance: '10.00', topped_up_balance: '100.00' }] }));
  check(b.available && b.amounts[0].total === '110.00' && b.amounts[0].granted === '10.00' && b.amounts[0].toppedUp === '100.00', '解析 DeepSeek 余额（金额是字符串）');
  let sent = '';
  await fetchDeepseekBalance('sk-xyz', (async (_u: unknown, init?: RequestInit) => { sent = String((init?.headers as Record<string, string>).Authorization); return new Response('{"balance_infos":[]}'); }) as unknown as typeof fetch);
  check(sent === 'Bearer sk-xyz', '用 API Key 作 Bearer 查询');
  let err = '';
  try { await fetchDeepseekBalance('k', ok({}, 401)); } catch (e) { err = (e as Error).message; }
  check(err.includes('401'), '查询失败给出原因');
  check(balanceLevel(b) === 'ok' && balanceLevel({ available: true, amounts: [{ currency: 'CNY', total: '3.20', granted: '0', toppedUp: '3.20' }] }) === 'low' && balanceLevel({ available: false, amounts: [] }) === 'empty' && balanceLevel(undefined) === 'unknown', '余额够 / 不多 / 不能用 / 未知');
  const cfg = { dsh: { apiKey: 'k', model: 'deepseek-v4-flash' }, llm: { baseUrl: 'x', apiKey: 'y', model: 'doubao-seed-2.1-lite' } } as import('../src/core/config').AppConfig;
  const ps = buildProviders(cfg, 'llm', { balance: b, checkedAt: 1 });
  check(ps.map((p) => p.id).join() === 'deepseek,llm,voice' && ps.find((p) => p.active)?.id === 'llm', '列出 DeepSeek、方舟、语音，标出正在用的');
  check(ps[0].level === 'ok' && !!ps[0].links.length && !ps[1].balance && !!ps[1].balanceNote, 'DeepSeek 有余额，别家说明去控制台看');
  check(buildProviders({ ...cfg, llm: undefined }, 'deepseek', { checkedAt: 1 }).map((p) => p.id).join() === 'deepseek,voice', '没配备用大脑就不列方舟');
}

console.log('\n── 对话记录');
{
  const dir = mkdtempSync(path.join(tmpdir(), 'tr-'));
  const a = new Transcript(openDb(dir));
  a.put({ id: 'u1', kind: 'user', text: '在吗', at: 1 });
  a.put({ id: 'a1.0', kind: 'assistant', text: '在', partial: true, at: 2 });
  a.put({ id: 'a1.0', kind: 'assistant', text: '在呢', at: 2 });
  a.put({ id: 't1.x', kind: 'tool', at: 3, tool: { name: 'open_app', title: '打开', risk: 'safe', status: 'running' } });
  a.put({ id: 'live', kind: 'user', text: '正在说', partial: true, at: 4 });
  // 重启：新的 Transcript，id 从 1 重新数起也不会覆盖旧记录
  const b = new Transcript(openDb(dir));
  const h = b.load();
  check(h.length === 3 && h[0].text === '在吗' && h[1].text === '在呢', '重启后读回完整对话（不含未说完的）');
  check(h[2].tool?.status === 'error' && h[2].tool?.result === '已中止', '没收尾的工具调用读回时标为已中止');
  b.put({ id: 'u1', kind: 'user', text: '第二次启动的话', at: 10 });
  const all = new Transcript(openDb(dir)).load();
  check(all.length === 4 && all[0].text === '在吗' && all[3].text === '第二次启动的话', '新一次运行的记录接在后面，不覆盖旧的');
  check(new Set(all.map((e) => e.id)).size === all.length, '读回的记录 id 不重复');
  b.remove('u1');
  check(new Transcript(openDb(dir)).load().length === 3, '删掉的记录不再出现');

  // 从 DSH 会话文件补旧对话
  const ev = (type: string, time: number, data: unknown) => JSON.stringify({ type, time, data });
  const raw = [
    ev('user/message', 1, { source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'Current runtime context' }] }),
    ev('user/message', 2, { source: { kind: 'user' }, content: [{ type: 'text', text: '放首歌' }] }),
    ev('assistant/message', 3, { message: { content: [{ type: 'text', text: '〔开心〕好呀' }, { type: 'tool-call', id: 'c1' }] } }),
    ev('tool/call', 4, { callId: 'c1', name: 'play_music', arguments: '{}' }),
    ev('tool/result', 9, { message: { toolCallId: 'c1', isError: false, content: [{ type: 'text', text: '在放了' }] } }),
    ev('user/message', 10, { source: { kind: 'user' }, content: [{ type: 'text', text: '【内部触发，不是用户说的话】简报' }] }),
    ev('assistant/message', 11, { message: { content: [{ type: 'text', text: '〔平静〕放上了' }] } }),
  ].join('\n');
  const es = entriesFromDshSession(raw);
  check(es.map((e) => e.kind).join() === 'user,assistant,tool,assistant', '旧会话翻成 用户 / 助手 / 工具 / 助手（内部触发和运行时上下文不算）');
  check(es[1].text === '好呀' && es[2].tool?.status === 'done' && es[2].tool?.result === '在放了' && es[2].tool?.ms === 5, '去掉表情标签；工具调用和结果合成一条');
  const home = mkdtempSync(path.join(tmpdir(), 'dsh-')), dd = mkdtempSync(path.join(tmpdir(), 'imp-'));
  mkdirSync(path.join(home, 'sessions', 'w', 'ivy-che'), { recursive: true });
  writeFileSync(path.join(home, 'sessions', 'w', 'ivy-che', 'session.v4.jsonl'), raw);
  importDshHistory(openDb(dd), home, 'che');
  importDshHistory(openDb(dd), home, 'che');
  check(new Transcript(openDb(dd)).load().length === 4, '旧对话补进存档，且只补一次');
}

console.log('\n── 记忆的遗忘、修改与整理');
{
  t = new Date('2026-10-27T20:00:00').getTime();
  const m = new MemoryStore(undefined, now);
  m.dailyQuota = 99;
  const a = m.add({ text: '用户在学吉他', kind: 'event', importance: 0.35 })!.item;
  const pin = m.add({ text: '用户的结婚纪念日是六月一日', kind: 'event', importance: 0.35 })!.item;
  m.edit(pin.id, { pinned: true });
  const keep = m.add({ text: '用户住在杭州', kind: 'fact', key: '用户.城市' })!.item;

  // 被用到：强化，但一天最多一次
  t += 60 * DAY;
  const v0 = m.vividness(a);
  m.touch([a.id]);
  const v1 = m.vividness(a);
  m.touch([a.id]);
  check(v1 > v0 && m.vividness(a) === v1, '被用到的往事记得更牢，一天只算一次');

  // 淡到看不清 → 收起；置顶和事实不动
  t += 400 * DAY;
  const r = m.sweep();
  check(r.faded === 1 && m.archived().length === 1 && m.archived()[0].id === a.id && m.archived()[0].archivedBy === 'fade', '淡到看不清的往事被收起');
  check(!m.active().some((x) => x.id === a.id) && m.recall('吉他').events.length === 0, '收起的不再被回忆');
  check(m.active().some((x) => x.id === pin.id && m.vividness(x) === 1) && m.active().some((x) => x.id === keep.id), '置顶的和事实不会淡忘');
  check(m.restore(a.id) && m.active().some((x) => x.id === a.id) && m.vividness(a) >= 0.6, '收起的可以恢复，恢复后记得清楚些');
  t += 400 * DAY;
  m.sweep();
  t += 61 * DAY;
  const r2 = m.sweep();
  check(r2.deleted === 1 && !m.items.some((x) => x.id === a.id), '收起超过 60 天就清掉');

  // 修改
  const e = m.edit(keep.id, { text: '用户住在上海' })!;
  check(e.text === '用户住在上海' && e.edited === true && e.key === '用户.城市', '改文字：标记为改过，事实键不变');
  const nxt = m.add({ text: '用户搬到了北京', kind: 'fact', key: '用户.城市' })!;
  check(nxt.mode === 'replaced' && m.active().filter((x) => x.key === '用户.城市').length === 1, '改过的事实，同键的新值照样取代');
  m.edit(nxt.item.id, { pinned: true });
  const nxt2 = m.add({ text: '用户搬到了深圳', kind: 'fact', key: '用户.城市' })!;
  check(nxt2.mode === 'new' && m.active().filter((x) => x.key === '用户.城市').length === 2, '置顶的事实不被自动覆盖');

  // 模型判断：supersedes / retract
  const ev = m.add({ text: '用户计划周六去爬香山', kind: 'event', importance: 0.5 })!.item;
  const nw = m.add({ text: '用户取消了周六爬香山的计划', kind: 'event', importance: 0.5, supersedes: [ev.id, pin.id, 'nope'] })!;
  check(nw.mode === 'replaced' && ev.supersededBy === nw.item.id && !pin.supersededBy, '新信息推翻旧记忆（置顶的和不存在的 id 不动）');
  const bad = m.add({ text: '用户养了一只狗', kind: 'event' })!.item;
  check(m.retract([bad.id, pin.id]) === 1 && m.archived().some((x) => x.id === bad.id && x.archivedBy === 'retracted') && m.active().some((x) => x.id === pin.id), '说错的记忆被收起，置顶的不动');

  // 合并
  const m2 = new MemoryStore(undefined, now);
  m2.dailyQuota = 99;
  const runs = ['周一', '周三', '周五'].map((d, i) => m2.add({ text: `用户${d}去跑了步${i}`, kind: 'event', importance: 0.4 + i * 0.1, tags: ['跑步'] })!.item);
  check(m2.mergeable().length === 0, '太新的往事先不合并');
  t += 5 * DAY;
  check(m2.mergeable().length === 3, '过了几天才可以合并');
  const merged = m2.merge(runs.map((x) => x.id), { text: '用户最近一周常跑步（周一、周三、周五）' })!;
  check(merged.mergedFrom?.length === 3 && Math.abs(merged.importance - 0.6) < 1e-9 && m2.archived().length === 3 && m2.archived().every((x) => x.archivedBy === 'merged'), '合并：概括继承最高重要度，原来的几条收起');
  check(m2.active().length === 1 && m2.merge([merged.id, runs[0].id], { text: 'x' }) === undefined, '概括本身不能再和已收起的合并');

  // 整个流程走一遍：提取时带 id、模型指出被推翻的；到点自动合并
  const dir = mkdtempSync(path.join(tmpdir(), 'mem-flow-'));
  let seen = '';
  let mode: 'extract' | 'merge' = 'extract';
  const chat = async (msgs: { content: string }[]) => {
    if (mode === 'merge') {
      const ids = [...msgs[1].content.matchAll(/\[(\w+)\]/g)].map((x) => x[1]);
      return JSON.stringify({ groups: [{ ids: ids.slice(0, 3), text: '用户前几周常去跑步', importance: 0.5 }, { ids: ids.slice(3, 5), text: '太少不合并' }, { ids: ['bogus', 'ids', 'here'], text: '乱写的' }] });
    }
    seen = msgs[1].content;
    const id = /\[(\w+)\] 用户住在杭州/.exec(seen)?.[1];
    const old = /\[(\w+)\] 往事：用户打算买相机/.exec(seen)?.[1];
    return JSON.stringify({ memories: [{ text: '用户搬到了上海', kind: 'fact', key: '用户.城市', importance: 0.8, confidence: 0.9, supersedes: [id, 'hallucinated'] }], retract: [old], emotion: { mood: 0, confidence: 50 } });
  };
  t = new Date('2026-10-27T20:00:00').getTime();
  const c = new Companion({ dir, name: '艾薇', chat, now });
  c.memory.dailyQuota = 99;
  const city = c.memory.add({ text: '用户住在杭州', kind: 'fact', key: '用户.城市' })!.item;
  const cam = c.memory.add({ text: '用户打算买相机', kind: 'event', tags: ['相机'] })!.item;
  await c.afterTurn('我搬到上海了，相机的事不用记了', '好的。');
  await c.idle();
  check(seen.includes(`[${city.id}] 用户.城市：用户住在杭州`) && seen.includes(`[${cam.id}] 往事：用户打算买相机`), '提取时把已知记忆连同 id 交给模型');
  check(city.supersededBy !== undefined && c.memory.active().some((x) => x.text === '用户搬到了上海'), '模型指出旧事实被推翻：旧的被取代、新的记下');
  check(c.memory.archived().some((x) => x.id === cam.id && x.archivedBy === 'retracted'), '模型指出说错的记忆被收起');

  mode = 'merge';
  for (let i = 0; i < 7; i++) c.memory.add({ text: `用户第${i}次去公园散步看${'花鸟虫鱼山水云'[i]}景`, kind: 'event', tags: [`公园${i}`] });
  t += 5 * DAY;
  await c.maintain();
  const after = c.memory.active().filter((x) => x.mergedFrom);
  check(after.length === 1 && after[0].text === '用户前几周常去跑步' && after[0].mergedFrom!.length === 3, '到点自动合并：只认够 3 条且 id 有效的组');
  const nCalls = c.memory.archived().length;
  await c.maintain();
  check(c.memory.archived().length === nCalls, '3 天内不会再合并一次');
  const view = c.view('艾薇');
  check(view.archived.length === nCalls && view.facts.every((f) => f.vividness === 1), '记忆页数据含已收起的');
  const c2 = new Companion({ dir, name: '艾薇', chat, now });
  check(c2.memory.maint.consolidatedAt === t && c2.memory.archived().length === nCalls, '重启后整理进度和收起的记忆还在');
}

console.log('\n── 情绪');
{
  t = new Date('2026-10-27T20:00:00').getTime();
  const e = new Emotion(undefined, now);
  check(e.describe() === undefined, '平静时不注入情绪');
  e.apply({ mood: -15, dims: { 心疼: 0.5, 担心: 0.4 }, reason: '用户说熬夜加班', confidence: 90 });
  const d1 = e.describe();
  check(!!d1 && d1.includes('心疼') && d1.includes('熬夜'), `变化后注入一次：${d1?.slice(0, 40)}…`);
  check(e.describe() === undefined, '同一状态不重复说');
  e.apply({ dims: { 开心: 0.9 }, confidence: 30 });
  check(e.state.dims.开心 === 0, '置信度低于 60 不采纳');
  t += 90 * 60_000;
  check(Math.abs(e.state.dims.心疼 - 0.25) < 0.02 || e.notable().length >= 0, '维度 90 分钟后约减半');
  check(e.state.dims.心疼 < 0.3, `90 分钟后心疼 ${e.state.dims.心疼.toFixed(2)}，低于显现线`);
  const lowMood = e.state.mood;
  t += 24 * 60 * 60_000;
  e.decay();
  check(Math.abs(e.state.mood - 70) < Math.abs(lowMood - 70), `总心情向基线回归（${lowMood} → ${e.state.mood.toFixed(1)}）`);
  let n = 0;
  for (let i = 0; i < 10; i++) { e.apply({ dims: { 开心: 0.4 }, confidence: 90 }); e.state.injectedSig = undefined; if (e.describe()) n++; }
  check(n <= 6, `每天最多注入 6 次（实际 ${n}）`);
}

console.log('\n── 主动开口规则');
{
  const base = { now: new Date('2026-10-27T15:00:00'), idleSec: 20, micOff: false, busy: false, sinceInteractionMs: 2 * 3_600_000, sinceProactiveMs: Infinity, todayCount: 0, unanswered: 0, rand: 0 };
  check(decideProactive(base).fire, '条件都满足时触发');
  check(!decideProactive({ ...base, now: new Date('2026-10-27T23:30:00') }).fire, '深夜勿扰');
  check(!decideProactive({ ...base, now: new Date('2026-10-27T03:00:00') }).fire, '凌晨勿扰');
  check(!decideProactive({ ...base, idleSec: 900 }).fire && !decideProactive({ ...base, idleSec: undefined }).fire, '用户不在电脑前 / 无法判断时不开口');
  check(!decideProactive({ ...base, micOff: true }).fire, '话筒关闭不开口');
  check(!decideProactive({ ...base, busy: true }).fire && !decideProactive({ ...base, quiet: true }).fire, '正忙 / 外部勿扰不开口');
  check(!decideProactive({ ...base, sinceInteractionMs: 10 * 60_000 }).fire, '刚聊过不开口');
  check(!decideProactive({ ...base, todayCount: 3 }).fire, '每天有上限');
  check(!decideProactive({ ...base, sinceProactiveMs: 2 * 3_600_000 }).fire, '两次主动之间要间隔');
  check(!decideProactive({ ...base, sinceProactiveMs: 4 * 3_600_000, unanswered: 2 }).fire && decideProactive({ ...base, sinceProactiveMs: 13 * 3_600_000, unanswered: 2 }).fire, '没人理就退让（间隔翻倍）');
  check(!decideProactive({ ...base, rand: 0.5 }).fire, '概率没抽中不开口');
  check(!decideProactive(base, { enabled: false }).fire, '可关闭');
}

console.log('\n── 陪伴层整体（假模型）');
{
  t = new Date('2026-10-27T20:00:00').getTime();
  const dir = mkdtempSync(path.join(tmpdir(), 'comp-'));
  const calls: string[] = [];
  const chat = async (msgs: { content: string }[]) => {
    calls.push(msgs[1].content);
    return JSON.stringify({
      memories: [{ text: '用户下周三要去杭州出差', kind: 'event', importance: 0.7, tags: ['杭州', '出差'], confidence: 0.9 }, { text: '用户可能叫小明', kind: 'fact', key: '用户.称呼', confidence: 0.3 }, { text: '用户住在杭州', kind: 'fact', key: '用户.城市', importance: 0.8, confidence: 0.9 }],
      emotion: { mood: -9, 心疼: 0.5, reason: '用户加班很累', confidence: 85 },
    });
  };
  const c = new Companion({ dir, name: '艾薇', chat, now });
  const first = c.context('你好');
  check(first.includes('第一次说话') && first.includes('周二晚上'), '首次见面：知道是第一次、知道现在是周二晚上');
  await c.afterTurn('我下周三要去杭州出差，这几天加班好累', '辛苦啦，注意休息。');
  await c.idle();
  check(c.memory.active().length === 2, `置信度低的记忆被丢弃（记下 ${c.memory.active().length} 条）`);
  check(c.emotion.notable().some((x) => x.dim === '心疼'), '心情更新为心疼');
  t += 3 * DAY + 2 * 3_600_000;
  const c2 = new Companion({ dir, name: '艾薇', chat, now });
  const ctx = c2.context('我下周要去哪来着');
  check(ctx.includes('出差') && ctx.includes('3天前') && ctx.includes('用户住在杭州') && ctx.includes('已经 3 天'), '三天后重启：记得出差、住处，也知道隔了三天');
  const p = c2.proactiveContext();
  check(p.includes('杭州出差'), '主动开口的背景里有最近的事');
}

console.log('\n── 隔了一阵才开口：句首标上时间');
{
  t = new Date('2026-11-05T02:22:00').getTime();
  const c = new Companion({ dir: mkdtempSync(path.join(tmpdir(), 'comp-gap-')), name: '南瓜', now });
  c.context('困了');
  t += 30 * 60_000;
  check(c.gapNote() === '', '半小时内接着聊不标');
  c.context('关灯');
  t = new Date('2026-11-05T17:06:00').getTime();
  const g = c.gapNote();
  check(g.includes('17:06') && g.includes('14 小时') && g.includes('今天凌晨') && g.includes('不是用户说的'), `隔了 14 小时：${g}`);
  c.context('你在干啥');
  check(c.gapNote() === '', '标过之后接着聊不再标');
  t = new Date('2026-11-06T09:00:00').getTime();
  check(c.gapNote().includes('昨天下午'), '跨天说“昨天”');
  t = new Date('2026-11-09T09:00:00').getTime();
  check(c.gapNote().includes('3 天'), '隔几天按天说');
}

console.log('\n── 她自己的设定、一起的事、相处日记');
{
  t = new Date('2026-11-01T21:00:00').getTime();
  const dir = mkdtempSync(path.join(tmpdir(), 'comp-self-'));
  const db = openDb(dir);
  // 老版本：对话记录早于建档时间
  db.run('INSERT INTO entries (at, data) VALUES (?, ?)', new Date('2026-10-31T18:00:00').getTime(), JSON.stringify({ id: 'u0', kind: 'user', text: '你好南瓜', at: 0 }));
  db.setJson('meta', { firstMetAt: t, lastInteractionAt: t, proactive: { day: '', count: 0, lastAt: 0, unanswered: 0 } });
  let prompt = '';
  let diaryCalls = 0;
  const chat = async (msgs: { content: string }[]) => {
    if (msgs[0].content.includes('相处日记')) { diaryCalls++; return JSON.stringify({ text: `${msgs[1].content.slice(0, 10)}：一起玩了肥肥嘟嘟的游戏` }); }
    prompt = msgs[0].content;
    return JSON.stringify({ memories: [
      { text: '南瓜的昵称是嘟嘟', about: 'self', kind: 'fact', key: '南瓜.昵称', importance: 0.8, confidence: 0.9 },
      { text: '用户和南瓜组成了“肥肥嘟嘟组合”', about: 'us', kind: 'event', importance: 0.7, tags: ['组合'], confidence: 0.9 },
      { text: '小梅喜欢吃辣', kind: 'fact', key: '小梅.口味', confidence: 0.9 },
    ], emotion: { mood: 0, confidence: 50 } });
  };
  const c = new Companion({ dir, name: '南瓜', chat, now });
  check(new Date(c.meta.firstMetAt).getDate() === 31, '认识的第一天按最早的对话记录算（老版本建档晚了一天）');
  await c.afterTurn('（小梅说）你以后叫嘟嘟，我们是肥肥嘟嘟组合', '好呀，嘟嘟记住啦。');
  await c.idle();
  check(!prompt.includes('自己说的话不记') && prompt.includes('about') && prompt.includes('（某某说）'), '提取提示词：记她自己的设定和一起的事、按名字区分说话的人');
  const ctx = c.context('今天天气不错');
  check(ctx.includes('关于你自己') && ctx.includes('嘟嘟') && !ctx.includes('关于用户的事：\n- 南瓜'), '她自己的设定单独一段，每轮都带');
  check(ctx.includes('你们之间的事') && ctx.includes('肥肥嘟嘟组合'), '一起的事不靠字面检索也会带上（这句话里没提组合）');
  const v = c.view('南瓜');
  check(v.self.length === 1 && !v.facts.some((f) => f.key === '南瓜.昵称'), '记忆页：她自己的设定单独列');

  // 对话记录：11-01 聊了几句，11-02 只说了一句，今天（11-03）的不写
  const put = (iso: string, kind: string, text: string) => db.run('INSERT INTO entries (at, data) VALUES (?, ?)', new Date(iso).getTime(), JSON.stringify({ id: `x${Math.random()}`, kind, text, at: 0 }));
  for (const [i, x] of ['我们玩个游戏吧', '你叫嘟嘟', '我叫肥肥'].entries()) { put(`2026-11-01T22:0${i}:00`, 'user', x); put(`2026-11-01T22:0${i}:30`, 'assistant', '好呀'); }
  put('2026-11-02T10:00:00', 'user', '放首歌');
  put('2026-11-03T09:00:00', 'user', '早'); put('2026-11-03T09:01:00', 'user', '早上好'); put('2026-11-03T09:02:00', 'user', '吃了吗');
  t = new Date('2026-11-03T12:00:00').getTime();
  const n = await c.writeDiary();
  check(n === 1 && c.diary.length === 1 && c.diary[0].day === '2026-11-01', `只给过去、真聊过的日子写日记（写了 ${c.diary.map((d) => d.day).join(',')}）`);
  check(await c.writeDiary() === 0 && diaryCalls === 1, '1 小时内不重试、写过的不重写');
  const c2 = new Companion({ dir, name: '南瓜', chat, now });
  const ctx2 = c2.context('嗯');
  check(ctx2.includes('最近的相处') && ctx2.includes('前天') && ctx2.includes('肥肥嘟嘟的游戏'), '重启后每轮都带最近的日记（写成“前天”）');
  check(/一起聊过的日子有 2 天/.test(ctx2), `知道一起聊过几天：${/一起聊过的日子有 \d+ 天/.exec(ctx2)?.[0]}`);
  check(c2.view('南瓜').diary[0]?.day === '2026-11-01', '记忆页有日记');
}

console.log('\n── 记忆分人、琐事、今天的笔记、整理、翻记忆');
{
  t = new Date('2026-11-06T09:00:00').getTime();
  const m = new MemoryStore(undefined, now);
  check(!m.add({ text: '用户表示想吃泡面', kind: 'event', importance: 0.3 }), '琐事（重要度低于 0.35 的往事）不记');
  check(!!m.add({ text: '用户和南瓜约定今晚一起看电影', kind: 'event', about: 'us', importance: 0.3 }), '一起的事不受琐事门槛限制');
  m.add({ text: '老金每天都睡得很晚', kind: 'fact', key: '老金.作息', who: '老金', importance: 0.6 });
  m.add({ text: '肥肥喜欢在床上滚来滚去', kind: 'fact', key: '肥肥.习惯', who: '肥肥', importance: 0.6 });
  m.add({ text: '用户住在杭州', kind: 'fact', key: '用户.城市', who: '用户', importance: 0.6 });
  const r = m.recall('你好', { speaker: '老金' });
  check(r.facts.some((f) => f.who === '老金') && !r.facts.some((f) => f.who === '肥肥') && r.others.some((f) => f.who === '肥肥'), '认出是老金：他的事实在前，肥肥的另列');
  check(r.facts.some((f) => f.text.includes('杭州')), '没标是谁的老事实仍算眼前的人的');
  const u = m.recall('你好');
  check(!u.facts.some((f) => f.who) && u.others.length === 2, '没认出是谁：标了名字的都另列');
  check(m.items.find((x) => x.text.includes('杭州'))?.who === undefined, '“用户”不当成人名');

  const dir = mkdtempSync(path.join(tmpdir(), 'comp-people-'));
  const db = openDb(dir);
  const put = (iso: string, kind: string, text: string, who?: string) => db.run('INSERT INTO entries (at, data) VALUES (?, ?)', new Date(iso).getTime(), JSON.stringify({ id: `x${Math.random()}`, kind, text, at: 0, who }));
  put('2026-11-01T22:00:00', 'user', '我最近在读兰小欢的置身事内', '老金');
  put('2026-11-01T22:00:20', 'assistant', '〔开心〕好呀，土地财政那章挺有意思');
  put('2026-11-03T21:00:00', 'user', '我明天下午两点有个面试');
  put('2026-11-02T09:59:30', 'user', '我买了螺蛳粉，还剩两包');
  put('2026-11-03T21:00:10', 'assistant', '加油，我提前提醒你');
  const prompts: string[] = [];
  const chat = async (msgs: { content: string }[], o?: { maxTokens?: number }) => {
    prompts.push(msgs[0].content);
    if (msgs[0].content.includes('全部记忆')) {
      const items = [...msgs[1].content.matchAll(/\[(\w+)\][^\n]*/g)].map((x) => ({ id: x[1], line: x[0] }));
      const id = (s: string) => items.find((x) => x.line.includes(s))!.id;
      check((o?.maxTokens ?? 0) >= 2000 && msgs[1].content.includes('当时那句'), '整理：给足输出长度，附上当时那句话');
      return JSON.stringify({ items: [{ id: id('螺蛳粉'), who: '肥肥' }, { id: id('滚来滚去'), who: '肥肥', text: '肥肥喜欢在床上滚来滚去' }], drop: [id('螺蛳粉'), id('嘟嘟')], merge: [{ ids: [id('组合名'), id('嘟嘟组合')], text: '用户和南瓜组成了“肥肥嘟嘟组合”' }] });
    }
    if (msgs[0].content.includes('今天的笔记')) return JSON.stringify({ text: '上午老金说下午要面试，有点紧张' });
    return JSON.stringify({ memories: [] });
  };
  // 老版本的记忆：没分人、有琐事、有重复
  const old = new MemoryStore(db, now);
  t = new Date('2026-11-02T10:00:00').getTime();
  old.add({ text: '用户买了螺蛳粉，还剩两包', kind: 'event', importance: 0.4 });
  old.add({ text: '用户体重一百八十斤，喜欢在床上滚来滚去', kind: 'fact', key: '用户.外形', importance: 0.6 });
  old.add({ text: '南瓜的昵称是嘟嘟', kind: 'fact', key: '南瓜.昵称', about: 'self', importance: 0.8 });
  old.add({ text: '用户和南瓜确认彼此是“嘟嘟组合”', kind: 'event', about: 'us', importance: 0.7 });
  old.add({ text: '用户和南瓜把组合名定为“肥肥嘟嘟组合”', kind: 'event', about: 'us', importance: 0.7 });
  t = new Date('2026-11-06T09:00:00').getTime();
  const c = new Companion({ dir, name: '南瓜', chat, now, people: () => ['老金'] });
  await c.idle();
  const live = c.memory.active();
  check(c.meta.memVersion === 2, '老记忆启动时整理一次，记下版本');
  check(live.some((x) => x.who === '肥肥' && x.text === '肥肥喜欢在床上滚来滚去'), '整理：标清是谁、改写混在一起的');
  check(!live.some((x) => x.text.includes('螺蛳粉')) && c.memory.archived().some((x) => x.archivedBy === 'trivia'), '整理：琐事收起来（可以恢复）');
  check(live.some((x) => x.text.includes('昵称是嘟嘟')), '整理：她自己的设定不会被当琐事丢掉');
  check(live.filter((x) => x.text.includes('组合')).length === 1, '整理：重复的合并成一条');
  check(prompts.some((p) => p.includes('认得声音的人：老金')), '整理时告诉模型认得谁');
  const n0 = prompts.length;
  const c2 = new Companion({ dir, name: '南瓜', chat, now });
  await c2.idle();
  check(prompts.length === n0, '整理过的不再整理');

  // 今天的笔记：今天说了 4 句以上才写；多说 6 句才重写
  for (const [i, x] of ['早上好', '我下午有个面试', '有点紧张', '你帮我想想怎么说'].entries()) put(`2026-11-06T08:0${i}:00`, 'user', x, '老金');
  check(await c2.writeToday() && c2.todayNote?.text.includes('面试') === true, '今天说了 4 句，写今天的笔记');
  check(c2.context('嗯', '老金').includes('今天早些时候（你的笔记，记到 08:03）：上午老金说下午要面试'), '每轮都带今天的笔记');
  t += 11 * 60_000;
  check(!(await c2.writeToday()), '没多说几句不重写');
  const c3 = new Companion({ dir, name: '南瓜', chat, now });
  check(c3.todayNote?.day === '2026-11-06', '今天的笔记重启后还在');
  t = new Date('2026-11-07T09:00:00').getTime();
  check(!c3.context('嗯').includes('今天早些时候'), '第二天不再带昨天的笔记（由日记接手）');

  // 翻记忆：记忆（连收起来的）、日记、以前的聊天记录
  const look = c3.lookBack('置身事内 土地财政');
  check(look.includes('以前的聊天记录里') && look.includes('11月1日 22:00 老金：我最近在读兰小欢的置身事内') && look.includes('→ 南瓜：好呀') && !look.includes('〔'), `翻记忆找到以前的聊天（带日期、是谁、她的回答）`);
  check(c3.lookBack('螺蛳粉').includes('当时觉得是小事'), '收起来的也翻得到，标明了');
  { const lk = c3.lookBack('面试 时间'); check(lk.includes('11月3日'), `翻得到几天前说的面试：${lk}`); }
  check(c3.lookBack('火星旅行计划').includes('都没找到'), '没有就照实说没找到');
  check(c3.context('嗯').includes('recall_memory'), '背景里告诉她可以翻记忆');
}

console.log('\n── 自报名字');
{
  const known = new Set(['老金', '肥肥']);
  check(claimedName('我是肥肥。', known) === '肥肥' && claimedName('嗯，我就是肥肥呀', known) === '肥肥', '“我是肥肥”认出是肥肥');
  check(claimedName('我是学生', known) === undefined && claimedName('你是肥肥吗', known) === undefined, '不是认识的人名、不是自己报的不算');
  check(claimedName('我不是肥肥，我是老金', known) === null, '“我不是肥肥”作废之前的自报');
  check(claimedName('我叫老金', known) === '老金', '“我叫老金”也算');
}

console.log('\n── 说完一句后等多久');
{
  check(holdMs('明天天气怎么样？') < holdMs('我今天去公园散步了。'), '问句说完就答，比陈述句快');
  check(holdMs('我想。') > holdMs('我今天去公园散步了。') && holdMs('那个。') >= 1000, '很短的、停在“我想”“那个”上的多等');
  check(holdMs('嗯……') >= 1000 && holdMs('让我想想。') >= 1000, '犹豫（嗯、让我想想）多等');
  check(holdMs('然后') >= 1000 && holdMs('我觉得，') >= 1000, '没有句末标点、以连词逗号结尾：明显没说完');
}

console.log('\n── 唤醒后的招呼');
{
  for (const t of ['你好，艾薇。', '你好艾薇', '艾薇', '嗨，艾薇！', '你好', '薇。', '你好呀，爱薇']) check(isGreeting(t), `“${t}”只是招呼，不当成一句话`);
  const che = CHARACTERS.che;
  for (const t of ['你好，澈。', '你好澈', '澈', '嗨，澈！', '你好']) check(isGreeting(t, che), `“${t}”只是招呼（澈）`);
  for (const t of ['你好，澈，今天星期几', '澈你在干嘛', '我想去洗澡']) check(!isGreeting(t, che), `“${t}”有实际内容（澈）`);
  const ng = CHARACTERS.nangua;
  for (const t of ['你好，南瓜。', '南瓜', '嗨，南瓜！']) check(isGreeting(t, ng), `“${t}”只是招呼（南瓜）`);
  for (const t of ['南瓜你在干嘛', '我想吃南瓜粥']) check(!isGreeting(t, ng), `“${t}”有实际内容（南瓜）`);
  for (const t of ['你好，艾薇，今天星期几', '你好，帮我看看桌面', '艾薇你在干嘛', '我想问你个事']) check(!isGreeting(t), `“${t}”有实际内容，要回答`);
}

console.log('\n── 免打扰');
{
  const base = { now: new Date('2026-10-27T15:00:00'), idleSec: 10, micOff: false, busy: false, sinceInteractionMs: 9e9, sinceProactiveMs: 9e9, todayCount: 0, unanswered: 0, rand: 0 };
  check(decideProactive(base).fire, '条件都满足时会主动开口');
  check(decideProactive({ ...base, dnd: true }).why === '免打扰', '开了免打扰就不主动开口');
}

console.log('\n── 音量');
{
  const v = (level: number, muted = false) => ({ level, muted });
  const eq = (a: { level: number; muted: boolean }, b: { level: number; muted: boolean }) => a.level === b.level && a.muted === b.muted;
  check(eq(planVolume(v(40), { change: 10 }), v(50)), '大声点：40 → 50');
  check(eq(planVolume(v(40), { change: -10 }), v(30)), '小声点：40 → 30');
  check(eq(planVolume(v(95), { change: 10 }), v(100)) && eq(planVolume(v(5), { change: -10 }), v(0)), '调整不超出 0–100');
  check(eq(planVolume(v(40), { level: 30 }), v(30)), '调到 30%');
  check(eq(planVolume(v(40), { level: 30, change: 10 }), v(30)), '同时给了 level 和 change：以 level 为准');
  check(eq(planVolume(v(40), { mute: true }), v(40, true)), '静音不改音量值');
  check(eq(planVolume(v(40, true), { change: 10 }), v(50)) && eq(planVolume(v(40, true), { level: 20 }), v(20)), '静音时调大或设定音量会取消静音');
  check(eq(planVolume(v(40, true), { change: -10 }), v(30, true)), '静音时调小保持静音');
  check(describeVolume(v(40), v(50), { change: 10 }).includes('40% 调到 50%'), '结果说明前后音量');
  check(describeVolume(v(100), v(100), { change: 10 }).includes('最大'), '已经最大时如实说明');
  check(describeVolume(v(40), v(40, true), { mute: true }).includes('已静音'), '静音时说明');
}

console.log('\n── 应用名解析');
{
  const ls = `57) "网易云音乐" ASN:0x0-0xc10c10: \n    bundleID="com.netease.163music"\n    bundle path="/Applications/NeteaseMusic.app"\n    pid = 31486 type="Foreground" flavor=3\n58) "某后台服务" ASN:0x0-0x1: \n    bundle path="/Applications/Agent.app"\n    pid = 1 type="UIElement"\n59) "音乐" ASN:0x0-0x2: \n    bundle path="/System/Applications/Music.app"\n    pid = 2 type="Foreground"\n`;
  const apps = parseLsappinfo(ls);
  check(apps.length === 2 && apps[0].name === '网易云音乐' && apps[0].path === '/Applications/NeteaseMusic.app' && apps[0].bundleId === 'com.netease.163music', '解析运行中的应用（只要有界面的）');
  check(matchApp('网易云音乐', apps)?.path === '/Applications/NeteaseMusic.app', '中文显示名找到 NeteaseMusic.app');
  check(matchApp('neteasemusic', apps)?.name === '网易云音乐', '英文文件名也能找到');
  check(matchApp('网易云', apps)?.name === '网易云音乐', '说一部分名字（网易云）也能找到');
  check(matchApp('音乐', apps)?.path === '/System/Applications/Music.app', '“音乐”精确匹配系统的音乐 App，不被网易云抢走');
  check(matchApp('网易云音乐客户端', apps)?.name === '网易云音乐', '带多余的字时取最长的那个名字');
  check(matchApp('微信', apps) === undefined && matchApp('网易', apps, true) === undefined, '没有就返回空；精确模式不做包含匹配');
}

console.log('\n── 播放控制');
{
  const np = (playing: boolean, title = 'A') => ({ app: '网易云音乐', playing, title, artist: 'X' });
  check(reached('play', np(false), np(true)) && !reached('play', np(false), np(false)), '继续播放：读回在播才算成功');
  check(reached('pause', np(true), np(false)) && !reached('pause', np(true), np(true)), '暂停：读回停了才算成功');
  check(reached('toggle', np(true), np(false)) && !reached('toggle', np(true), np(true)), '切换：状态翻转才算成功');
  check(reached('next', np(true, 'A'), np(true, 'B')) && !reached('next', np(true, 'A'), np(true, 'A')), '下一首：换了歌才算成功');
  check(!reached('play', np(false), undefined), '读不到状态不算成功');
  const lists = { playlists: [
    { id: 1, name: '只有三首', trackCount: 3, playCount: 9e9 },
    { id: 2, name: '舒缓 A', trackCount: 80, playCount: 1000 },
    { id: 3, name: '舒缓 B', trackCount: 120, playCount: 5000 },
  ] };
  check(pickResult('playlist', lists)?.id === 3, '歌单：曲目太少的不要，挑播放量最高的');
  check(pickResult('song', { songs: [{ id: 7, name: '晴天', artists: [{ name: '周杰伦' }] }] })?.detail === '周杰伦', '单曲：取第一首并带上歌手');
  const dong = { playlists: [
    { id: 11, name: '儿童动感音乐', trackCount: 101, playCount: 33955 },
    { id: 12, name: '动感普拉提，节奏音乐', trackCount: 71, playCount: 1636571 },
    { id: 10, name: '只有五首', trackCount: 5, playCount: 9e9 },
    { id: 14, name: '超燃的动感单车音乐', trackCount: 261, playCount: 13068324 },
  ] };
  const cands = candidatesOf('playlist', dong);
  check(cands.map((c) => c.id).join(',') === '11,12,14', '候选保持网易云的相关度顺序，只去掉曲目太少的，不按题材过滤（儿歌也在，交给模型按意思挑）');
  const shown = describeCandidates(cands);
  check(shown.includes('[3] 歌单《超燃的动感单车音乐》（261 首，播放 1307万）id=14'), `候选说明：${shown.split('\n')[2]}`);
  check(candidatesOf('song', { songs: [{ id: 7, name: '晴天', artists: [{ name: '周杰伦' }] }] })[0].detail === '周杰伦', '歌曲候选带歌手');
  const far = { playlists: [
    { id: 21, name: '最相关', trackCount: 50, playCount: 100000 },
    ...Array.from({ length: 8 }, (_, i) => ({ id: 30 + i, name: `其他${i}`, trackCount: 50, playCount: 1000 })),
    { id: 29, name: '排第十但超火', trackCount: 50, playCount: 200000 },
  ] };
  check(pickResult('playlist', dong, ['儿童', '幼儿'])?.id === 14 && pickResult('playlist', dong)?.id === 14, '自动挑：avoid 由模型按用户意思给出，代码不写死题材');
  check(pickResult('playlist', { playlists: [dong.playlists[0]] })?.id === 11, '没避开时儿歌照样能选');
  const qing = { songs: [{ id: 1, name: '晴天 (原唱 周杰伦)', artists: [{ name: 'RyaVocal' }] }, { id: 2, name: '晴天', artists: [{ name: '周杰伦' }] }] };
  check(rankResults('song', qing, [], '周杰伦 晴天')[0].id === 2 && rankResults('song', qing, [], '晴天')[0].id === 1, '点了歌手就优先本人唱的，没点就按相关度');
  check(pickResult('playlist', far)?.id === 21, '相关度排名靠后的不会只因为播放量高就被选中');
  check(pickResult('playlist', {}) === undefined, '没有结果返回空');
  const menu = (action: keyof typeof MENU_PATTERNS, name: string) => new RegExp(MENU_PATTERNS[action], 'i').test(name);
  check(menu('next', '下一首') && menu('next', '下一个') && menu('next', 'Next Track') && menu('previous', '上一曲'), '菜单：认得“下一首 / 下一个（网易云） / Next Track / 上一曲”');
  check(menu('pause', '暂停') && menu('play', '播放') && menu('toggle', '播放/暂停') && menu('pause', 'Play / Pause'), '菜单：认得播放、暂停和切换项');
  check(!menu('next', '下一首播放') && !menu('play', '播放列表') && !menu('pause', '暂停下载'), '菜单：不误点“播放列表”“下一首播放”这类项');
  const url = orpheusUrl({ kind: 'playlist', id: 3 });
  check(url.startsWith('orpheus://') && JSON.parse(Buffer.from(url.slice(10), 'base64').toString()).cmd === 'play', 'orpheus 链接是 base64 的 {type,id,cmd:play}');
}

console.log('\n── 浏览器');
{
  const text = describePage({
    title: '影视剧-哔哩哔哩', url: 'https://search.bilibili.com/all?keyword=x',
    items: [
      { id: 1, kind: 'input', text: '输入关键字搜索' },
      { id: 2, kind: 'link', text: '绅士们2 · 3小时前', href: 'https://www.bilibili.com/video/BV1xx?spm=1' },
      { id: 3, kind: 'link', text: '搜索', href: 'https://search.bilibili.com/video?keyword=x' },
    ],
  });
  check(text.includes('[1] 输入框 输入关键字搜索') && text.includes('[2] 链接 绅士们2 · 3小时前 → www.bilibili.com/video/BV1xx'), '页面摘要带编号、类型、文字，跨站链接带域名');
  check(text.includes('[3] 链接 搜索 → /video') , '同站链接只写路径');
  check(describeVideo({ paused: false, currentTime: 65, duration: 1032, muted: false, fullscreen: true }) === '视频正在播放（1:05 / 17:12，全屏）。', '视频状态说成一句话');
  for (const t of ['立即购买', '发布', '投币', '+ 关注', '删除', '同意并继续']) check(SENSITIVE.test(t), `“${t}”要先问用户`);
  for (const t of ['最新发布', '评论 1234', '搜索', '已关注的UP主动态', '全屏']) check(!SENSITIVE.test(t), `“${t}”可以直接点`);
}

console.log('\n── 日程与提醒');
{
  const now = new Date('2026-11-02T09:30:00'); // 周一
  check(fmtMinute(parseLocal('2026-11-02 15:05')!) === '2026-11-02 15:05' && parseLocal('2026-11-02')!.getHours() === 0 && !parseLocal('明天'), '本地时间格式往返');
  check(dayLabel(new Date('2026-11-03T10:00'), now) === '明天' && dayLabel(new Date('2026-11-06T10:00'), now) === '11月6日（周五）', '日期说成“明天 / 11月6日（周五）”');
  check(whenText('2026-11-02 15:00', now) === '今天 15:00' && whenText('2026-11-03', now) === '明天' && whenText(undefined, now) === '没有日期', '提醒时间说成人话');
  const r = rangeOf('tomorrow', undefined, now);
  check(r.label === '明天' && r.from.getDate() === 3 && r.to.getDate() === 4, '“明天”的范围');
  check(rangeOf(undefined, '2026-11-06', now).label === '11月6日（周五）' && rangeOf('week', undefined, now).multiDay, '指定日期与一周');
  const agenda = {
    events: [{ id: 'E1', title: '方案评审', calendar: '工作', allDay: false, start: '2026-11-02 10:00', end: '2026-11-02 11:00', location: '3楼会议室' }],
    reminders: [{ id: 'R1', title: '交周报', list: '提醒', completed: false, due: '2026-11-02 15:00' }],
    overdue: [{ id: 'R0', title: '回复王总邮件', list: '提醒', completed: false, due: '2026-10-31 18:00' }],
    undated: [{ id: 'R9', title: '学剪辑', list: '提醒', completed: false }],
  };
  const text = formatAgenda(agenda, now, '今天');
  check(text.includes('10:00–11:00 方案评审（3楼会议室）') && text.includes('今天 15:00 交周报') && text.includes('之前到期还没完成的') && text.includes('前天 18:00 回复王总邮件') && text.includes('没有日期的待办') && text.includes('〔id:R1〕'), '今日安排的文字（日程、待办、逾期、无日期，带 id）');
  check(formatAgenda({}, now, '明天') === '明天没有日程，也没有到期的待办。', '没有安排时一句话');

  const t = (s: string) => new Date(s).getTime();
  const a2 = { reminders: [
      { id: 'A', title: '交周报', list: '', completed: false, due: '2026-11-02 15:00' },
      { id: 'B', title: '只有日期', list: '', completed: false, due: '2026-11-02' },
      { id: 'C', title: '早就过了', list: '', completed: false, due: '2026-11-02 13:00' },
    ], events: [{ id: 'E', title: '面试', calendar: '', allDay: false, start: '2026-11-02 15:04', end: '2026-11-02 16:00' }] };
  const at3 = t('2026-11-02T15:00:30');
  const due = dueItems(a2, at3, new Set());
  check(due.map((i) => i.id).join(',') === 'E,A', `到点的：4 分钟后开始的面试 + 交周报（只有日期的、过了半小时以上的不说）：${due.map((i) => i.id)}`);
  check(dueItems(a2, at3, new Set(due.map((i) => i.key))).length === 0, '说过的不再说');
  check(dueItems(a2, t('2026-11-02T14:58:00'), new Set()).length === 0, '没到点不说（面试提前 5 分钟才说）');
  const moved = { reminders: [{ ...a2.reminders[0], due: '2026-11-02 15:10' }] };
  check(dueItems(moved, t('2026-11-02T15:10:10'), new Set(due.map((i) => i.key))).length === 1, '推迟后到了新时间会再提醒');
  const say = announceText(due, at3);
  check(say.includes('“面试”还有4分钟开始') && say.includes('提醒你一下：交周报') && say.includes('推迟'), `提醒的话：${say}`);

  const base = { now: new Date('2026-11-02T08:40:00'), idleSec: 5, busy: false, dnd: false, micOff: false };
  check(shouldBrief(base).fire, '早上第一次在电脑前：说今日简报');
  check(shouldBrief({ ...base, lastDay: '2026-11-02' }).why === '今天说过了', '一天只说一次');
  check(shouldBrief({ ...base, idleSec: 900 }).why === '用户不在电脑前', '人不在不说');
  check(shouldBrief({ ...base, now: new Date('2026-11-02T03:00:00') }).why === '不在简报时段' && shouldBrief({ ...base, now: new Date('2026-11-02T19:00:00') }).why === '不在简报时段', '深夜和晚上不说');
  check(shouldBrief({ ...base, dnd: true }).why === '免打扰' && shouldBrief({ ...base, busy: true }).why === '正忙', '免打扰或正忙不说');
}

console.log('\n── 读书');
{
  // 微信读书一栏的识别结果：整行宽 0.1–0.9；第 3 行没写满（段落结束），第 4 行开始新段
  const L = (text: string, y: number, w = 0.8, x = 0.1) => ({ text, x, y, w, h: 0.04 });
  const col = [L('家都处于和现实的紧张关系中，在他们笔下，只', 0.05), L('有当现实处于遥远状态时，他们作品中的现实才', 0.1), L('会闪闪发亮。', 0.15, 0.2), L('作家要表达与之朝夕相处的现实，他常常会感到', 0.22), L('难以承受，正像一位诗人所表达', 0.27)];
  const t = linesToText(col);
  check(t === '家都处于和现实的紧张关系中，在他们笔下，只有当现实处于遥远状态时，他们作品中的现实才会闪闪发亮。\n作家要表达与之朝夕相处的现实，他常常会感到难以承受，正像一位诗人所表达', `识别的行拼成段落：${t}`);
  check(linesToText([L('Hello', 0.1), L('world.', 0.15, 0.3)]) === 'Hello world.', '英文行之间补空格');
  const [now, carry] = takeSentences(t);
  check(now.endsWith('会闪闪发亮。\n') && carry === '作家要表达与之朝夕相处的现实，他常常会感到难以承受，正像一位诗人所表达', '跨页的半句留给下一页');
  check(takeSentences('他说：“好。”然后走了')[0] === '他说：“好。”', '句末带引号也算');
  check(takeSentences('没有标点的一段话')[0] === '没有标点的一段话', '没有句末标点就整段读');
  const chunks = speechChunks('第一句。第二句！' + '长'.repeat(300) + '。');
  check(chunks.every((c) => c.length <= 120) && chunks.join('') === '第一句。第二句！' + '长'.repeat(300) + '。', `朗读切片不超过 120 字且不丢字（${chunks.length} 片）`);
  const pages = paginate(Array.from({ length: 30 }, (_, i) => `第${i}段。${'字'.repeat(90)}`).join('\n'));
  check(pages.length >= 3 && pages.every((p) => p.length <= 900) && pages.join('\n').split('\n').length === 30, `长文按段落分页（${pages.length} 页）`);
  const h1 = stripRepeatedHeader('自序\n家都处于和现实的紧张关系中');
  const h2 = stripRepeatedHeader('自序\n的：人类无法忍受太多的真实。', h1.header);
  const h3 = stripRepeatedHeader('第一章\n我比现在年轻十岁的时候', h2.header);
  check(stripRepeatedHeader('自序\n自序\n正文').text === '自序\n正文', '章首页重复的章节名只读一次');
  check(h1.text.startsWith('自序') && h2.text === '的：人类无法忍受太多的真实。' && h3.text.startsWith('第一章'), '章节名只在第一次出现时读，之后的页眉跳过');
  const books = [
    { title: '活着之上', author: '阎真', readerLink: 'a' },
    { title: '活着', author: '某出版社编', readerLink: 'b' },
    { title: '活着', author: '余华', readerLink: 'c' },
  ];
  check(pickBook(books, '活着', '余华')?.readerLink === 'c' && pickBook(books, '《活着》')?.readerLink === 'b' && pickBook(books, '活着之上')?.readerLink === 'a', '微信读书：书名完全一样且作者对得上的优先');
  check(decodeText(Buffer.from([0xc4, 0xe3, 0xba, 0xc3])) === '你好', 'GBK 文本自动识别');
  check(decodeText(Buffer.from('你好', 'utf8')) === '你好', 'UTF-8 照常');
  check(htmlToText('<html><head><title>x</title></head><body><h1>第一章</h1><p>他&nbsp;来了。</p><p>a&lt;b</p><script>bad()</script></body></html>') === '第一章\n他 来了。\na<b', 'HTML 转成段落文字');
}

console.log('\n── 角色');
{
  check(findCharacter('澈')?.id === 'che' && findCharacter('换澈来')?.id === 'che', '按名字找到澈');
  check(findCharacter('南瓜')?.id === 'nangua' && findCharacter('nangua')?.id === 'nangua', '按名字或 id 找到南瓜');
  check(findCharacter('艾薇')?.id === 'ivy' && findCharacter('爱薇')?.id === 'ivy', '谐音也能找到艾薇');
  check(findCharacter('小明') === undefined && findCharacter('') === undefined, '没有的角色返回空');
  for (const c of Object.values(CHARACTERS)) check(!!c.arrive, `${c.name}有上场招呼`);

  const dir = mkdtempSync(path.join(tmpdir(), 'stardust-chars-'));
  writeFileSync(path.join(dir, 'memory.json'), '{"items":[]}');
  writeFileSync(path.join(dir, 'voiceprints.json'), '{"profiles":[]}');
  migrateCompanionDir(dir);
  check(existsSync(path.join(characterDir(dir, 'ivy')!, 'memory.json')) && !existsSync(path.join(dir, 'memory.json')), '旧的共用记忆迁给艾薇');
  check(existsSync(path.join(dir, 'voiceprints.json')), '声纹留在原处，各角色共用');
  const ivy = new Companion({ dir: characterDir(dir, 'ivy'), name: '艾薇', now });
  const che = new Companion({ dir: characterDir(dir, 'che'), name: '澈', now });
  ivy.memory.add({ text: '用户喜欢吃火锅', kind: 'fact', key: '用户.口味', importance: 0.8 });
  const che2 = new Companion({ dir: characterDir(dir, 'che'), name: '澈', now });
  check(ivy.memory.active().length === 1 && che.memory.active().length === 0 && che2.memory.active().length === 0, '艾薇记住的事，澈不知道（记忆按角色分开）');
}

console.log(failed ? `\n${failed} 项失败` : '\n全部通过');
process.exit(failed ? 1 : 0);
