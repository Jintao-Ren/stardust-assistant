import type { Db } from '../store/db';

/** 长期记忆：带时间的事件会随时间淡忘，稳定事实不淡忘；同一事实键的新值取代旧值。只存本地。 */
export interface MemoryItem {
  id: string;
  /** 一句话，第三人称视角（“用户……”） */
  text: string;
  kind: 'event' | 'fact';
  /** 事实键“对象.方面”，如“用户.城市”；同键新值取代旧值 */
  key?: string;
  /** 关于谁：user 说话的人（默认）；self 角色自己（相处中定下的名字、生日、设定，她答应的事）；us 一起的事（玩过的梗、组合、约定） */
  about?: 'self' | 'us';
  /** 这条说的是哪个人（认得的人的名字，或提到的第三个人）；没有就是“用户”（没认出是谁的说话人） */
  who?: string;
  importance: number; // 0..1
  emotion: number; // 0..1，情绪浓度
  tags: string[];
  createdAt: number;
  /** 事件发生/被提到的时间 */
  eventAt: number;
  /** 鲜活度衰减锚点：从这个时刻的 vividness 起算 */
  anchorAt: number;
  vividness: number; // 锚点时刻的鲜活度 0..1
  supersededBy?: string;
  /** 用户置顶：不淡忘、不归档、不被新信息自动取代 */
  pinned?: boolean;
  /** 已淡忘 / 已合并而收起来：不再参与回忆，留一段时间后删除，可以恢复 */
  archivedAt?: number;
  /** 归档原因：fade 淡忘到看不清了；merged 合并进了更概括的一条；retracted 被判断为说错了；trivia 整理时判断为不值得记的琐事 */
  archivedBy?: 'fade' | 'merged' | 'retracted' | 'trivia';
  /** 合并而成的概括：来自这些记忆 */
  mergedFrom?: string[];
  /** 用户改过文字 */
  edited?: boolean;
  /** 上一次在对话里被用到（用到会强化，但一天最多一次） */
  usedAt?: number;
}

export interface MemoryInput {
  text: string;
  kind: 'event' | 'fact';
  key?: string;
  about?: 'self' | 'us';
  who?: string;
  importance?: number;
  emotion?: number;
  tags?: string[];
  /** 这一条取代（推翻）的已有记忆 id：模型对照已知的事判断出来的 */
  supersedes?: string[];
}

const DAY = 86_400_000;
/** 事件的鲜活度低于这个就不再回忆（收起来） */
const FADE_AT = 0.1;
/** 重要度低于这个的往事是琐事（想吃泡面、还剩两包螺蛳粉），不记；一起的事不受限 */
export const TRIVIA_BELOW = 0.35;

/** 不是具体的人名：这些当作“用户” */
const GENERIC_WHO = new Set(['用户', '说话的人', '对方', '他', '她', '我', '主人']);
export const cleanWho = (w?: unknown) => { const s = typeof w === 'string' ? w.trim() : ''; return s && !GENERIC_WHO.has(s) && s.length <= 8 ? s : undefined; };
const STOP = new Set('我们 你们 他们 什么 怎么 这个 那个 一个 可以 没有 就是 还是 但是 因为 所以 不是 知道 觉得 一下 有点 一些 现在 然后 如果 已经 应该 可能 哪里 为什么 是不 不要 还有 自己 的话 来着 一直 今天 昨天 明天'.split(' '));

/** 虚词/代词等功能字：在这些字处断开，只在内容字之间取二元组，避免“你还”“记得吗”这类噪声 */
const FUNC = /[我你他她它咱们的了吗呢啊吧嘛哪儿还是在有不也就都着过会要去来和跟把被给让对从向往又才很太再都没]/g;

/** 中文取二元组（先在功能字处断开），英文数字取整词；去掉虚词二元组 */
export function grams(s: string): string[] {
  const t = s.toLowerCase();
  const out: string[] = [];
  for (const w of t.match(/[a-z0-9]+/g) ?? []) out.push(w);
  for (const run of t.replace(FUNC, ' ').match(/[一-鿿]{2,}/g) ?? []) {
    for (let i = 0; i + 2 <= run.length; i++) { const g = run.slice(i, i + 2); if (!STOP.has(g)) out.push(g); }
  }
  return out;
}

export interface RecallOptions {
  gate?: number; // 相关性门槛
  maxEvents?: number;
  maxFacts?: number;
  budgetChars?: number;
  /** 现在说话的人（认出了声音）：关于他的事实排在前面，别人的事另列 */
  speaker?: string;
}

export interface Recall {
  /** 关于说话的人的稳定事实（认出了是谁：他的；没认出：没标是谁的） */
  facts: MemoryItem[];
  /** 认识的其他人的事实（每条文字里写着是谁） */
  others: MemoryItem[];
  /** 角色自己的设定（名字、生日、来历、答应过的事）：常驻 */
  self: MemoryItem[];
  /** 一起的事里最鲜活的几条（梗、组合、约定）：常驻，不靠字面检索 */
  shared: MemoryItem[];
  events: MemoryItem[];
}

export class MemoryStore {
  items: MemoryItem[] = [];
  /** 每日新增上限（重提强化不计）；聊得久、玩得多的日子要记的也多 */
  dailyQuota = 16;
  private quota = { day: '', n: 0 };
  /** 整理：上次清理 / 合并的时间 */
  maint = { sweptAt: 0, consolidatedAt: 0 };

  /** 已经落盘的每条记忆的序列化结果；save 时只写有变化的 */
  private persisted = new Map<string, string>();

  constructor(private db?: Db, private now: () => number = Date.now) {
    if (!db) return;
    try {
      for (const r of db.all<{ id: string; data: string }>('SELECT id, data FROM memories ORDER BY created_at, rowid')) {
        this.items.push(JSON.parse(r.data));
        this.persisted.set(r.id, r.data);
      }
      this.quota = db.getJson('memory.quota') ?? this.quota;
      this.maint = { ...this.maint, ...db.getJson<object>('memory.maint') };
    } catch { /* 读不出来就当空库 */ }
  }

  private save() {
    const db = this.db;
    if (!db) return;
    db.tx(() => {
      const keep = new Set<string>();
      for (const m of this.items) {
        keep.add(m.id);
        const data = JSON.stringify(m);
        if (this.persisted.get(m.id) === data) continue;
        db.run('INSERT INTO memories (id, created_at, data) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data', m.id, m.createdAt, data);
        this.persisted.set(m.id, data);
      }
      for (const id of [...this.persisted.keys()]) if (!keep.has(id)) { db.run('DELETE FROM memories WHERE id = ?', id); this.persisted.delete(id); }
      db.setJson('memory.quota', this.quota);
      db.setJson('memory.maint', this.maint);
    });
  }

  /** 当前鲜活度：事件按 H = 30×(1+2×重要度) 天半衰期指数衰减，事实恒为 1 */
  vividness(m: MemoryItem, at = this.now()): number {
    if (m.kind === 'fact' || m.pinned) return 1;
    const H = 30 * (1 + 2 * m.importance);
    return m.vividness * Math.pow(0.5, Math.max(0, at - m.anchorAt) / DAY / H);
  }

  /** 现在还有效的：没被取代，也没被收起来 */
  active() { return this.items.filter((m) => !m.supersededBy && !m.archivedAt); }

  /** 收起来的（淡忘、合并、被判断为说错），新的在前 */
  archived() { return this.items.filter((m) => m.archivedAt && !m.supersededBy).sort((a, b) => b.archivedAt! - a.archivedAt!); }

  private similar(a: string, b: string) {
    const x = new Set(grams(a)), y = new Set(grams(b));
    if (!x.size || !y.size) return 0;
    let n = 0; for (const g of x) if (y.has(g)) n++;
    return n / (x.size + y.size - n);
  }

  /** 写入一条：同键事实取代旧值；与已有条目高度重合则强化而不新增 */
  add(inp: MemoryInput): { item: MemoryItem; mode: 'new' | 'reinforced' | 'replaced' | 'quota' } | undefined {
    const text = inp.text.trim();
    if (!text) return undefined;
    const t = this.now();
    const importance = clamp01(inp.importance ?? 0.5);
    const kind = inp.kind === 'fact' && inp.key ? 'fact' : 'event';
    const about = inp.about === 'self' || inp.about === 'us' ? inp.about : undefined;
    if (kind === 'event' && about !== 'us' && importance < TRIVIA_BELOW) return undefined;
    const who = about === 'self' ? undefined : cleanWho(inp.who);
    const live = this.active();

    // 事实只有一字不差才算重复（措辞相近但内容变了——“搬到北京”→“搬到深圳”——是更新，不是重复）；往事才按相似度判断
    const dup = live.find((m) => m.kind === kind && (kind === 'fact' ? m.key === inp.key && m.text === text : this.similar(m.text, text) >= 0.6));
    if (dup) {
      const a = this.vividness(dup, t);
      dup.vividness = a + 0.2 * (1 - a);
      dup.anchorAt = t;
      dup.importance = Math.max(dup.importance, importance);
      dup.tags = [...new Set([...dup.tags, ...(inp.tags ?? [])])].slice(0, 8);
      dup.who ??= who;
      this.save();
      return { item: dup, mode: 'reinforced' };
    }

    const day = new Date(t).toDateString();
    if (this.quota.day !== day) this.quota = { day, n: 0 };
    if (this.quota.n >= this.dailyQuota) return undefined;
    this.quota.n++;

    const item: MemoryItem = {
      id: `${t.toString(36)}${Math.random().toString(36).slice(2, 6)}`,
      text, kind, key: kind === 'fact' ? inp.key : undefined, about, who,
      importance, emotion: clamp01(inp.emotion ?? 0), tags: (inp.tags ?? []).slice(0, 8),
      createdAt: t, eventAt: t, anchorAt: t, vividness: 1,
    };
    let mode: 'new' | 'replaced' = 'new';
    if (item.key) for (const m of live) if (m.kind === 'fact' && m.key === item.key && !m.pinned) { m.supersededBy = item.id; mode = 'replaced'; }
    for (const id of inp.supersedes ?? []) {
      const old = live.find((m) => m.id === id);
      if (old && !old.pinned && !old.supersededBy) { old.supersededBy = item.id; mode = 'replaced'; }
    }
    this.items.push(item);
    this.save();
    return { item, mode };
  }

  /** 用户改一条：文字、置顶、重要度（事实保持原来的键，所以之后同键的新值仍然会取代它，除非置顶） */
  edit(id: string, patch: { text?: string; pinned?: boolean; importance?: number; who?: string | null }): MemoryItem | undefined {
    const m = this.items.find((x) => x.id === id);
    if (!m) return undefined;
    const text = patch.text?.trim();
    if (text && text !== m.text) { m.text = text; m.edited = true; }
    if (typeof patch.pinned === 'boolean') m.pinned = patch.pinned || undefined;
    if (typeof patch.importance === 'number') m.importance = clamp01(patch.importance);
    if (patch.who !== undefined) m.who = cleanWho(patch.who);
    if (m.pinned && m.archivedAt) this.unarchive(m);
    this.save();
    return m;
  }

  private unarchive(m: MemoryItem) {
    m.archivedAt = undefined; m.archivedBy = undefined;
    m.vividness = Math.max(this.vividness(m), 0.6); // 恢复的事重新记得清楚一些
    m.anchorAt = this.now();
  }

  /** 把收起来的恢复；它是合并来的概括的话，原来的几条不动 */
  restore(id: string): boolean {
    const m = this.items.find((x) => x.id === id);
    if (!m?.archivedAt) return false;
    this.unarchive(m);
    this.save();
    return true;
  }

  /** 整理时判断为“被错误取代了”（比如澄清“我是老金，肥肥是另一个人”把肥肥的事都当成推翻了）：重新算数 */
  reinstate(ids: string[]): number {
    let n = 0;
    for (const id of ids) {
      const m = this.items.find((x) => x.id === id);
      if (m?.supersededBy && !m.archivedAt) { m.supersededBy = undefined; n++; }
    }
    if (n) this.save();
    return n;
  }

  /** 整理时判断为琐事：收起来（置顶、改过的不动），可以恢复 */
  dismiss(ids: string[]): number {
    let n = 0;
    for (const id of ids) {
      const m = this.active().find((x) => x.id === id);
      if (m && !m.pinned && !m.edited) { this.archive(m, 'trivia'); n++; }
    }
    if (n) this.save();
    return n;
  }

  private archive(m: MemoryItem, by: NonNullable<MemoryItem['archivedBy']>) {
    m.archivedAt = this.now();
    m.archivedBy = by;
  }

  /** 模型判断这些记忆是说错的 / 用户明说“那不是真的”：收起来（置顶的不动），过一阵清掉 */
  retract(ids: string[]): number {
    let n = 0;
    for (const id of ids) {
      const m = this.active().find((x) => x.id === id);
      if (m && !m.pinned) { this.archive(m, 'retracted'); n++; }
    }
    if (n) this.save();
    return n;
  }

  /** 这些记忆刚被用在了回答里：强化一点（每条一天最多一次，免得天天被提的事永远不淡） */
  touch(ids: string[]) {
    const t = this.now();
    let n = 0;
    for (const id of ids) {
      const m = this.items.find((x) => x.id === id);
      if (!m || m.kind !== 'event' || m.pinned || (m.usedAt && t - m.usedAt < DAY)) continue;
      const a = this.vividness(m, t);
      m.vividness = a + 0.1 * (1 - a);
      m.anchorAt = t;
      m.usedAt = t;
      n++;
    }
    if (n) this.save();
  }

  /**
   * 清理：事件淡到看不清（鲜活度低于 FADE_AT）就收起来；收起来超过 60 天、被取代超过 180 天的删掉。
   * 置顶和事实不动。返回各做了几条。
   */
  sweep(): { faded: number; deleted: number } {
    const t = this.now();
    let faded = 0;
    for (const m of this.active()) if (m.kind === 'event' && !m.pinned && this.vividness(m, t) < FADE_AT) { this.archive(m, 'fade'); faded++; }
    const before = this.items.length;
    this.items = this.items.filter((m) => !((m.archivedAt && t - m.archivedAt > 60 * DAY) || (m.supersededBy && t - m.createdAt > 180 * DAY && !m.pinned)));
    this.maint.sweptAt = t;
    this.save();
    return { faded, deleted: before - this.items.length };
  }

  /** 可以拿去合并的事件：不是置顶、不是合并来的、已经过了几天（太新的先别动） */
  mergeable(minAgeDays = 3): MemoryItem[] {
    const t = this.now();
    return this.active().filter((m) => m.kind === 'event' && !m.pinned && !m.mergedFrom && t - m.eventAt > minAgeDays * DAY).sort((a, b) => a.eventAt - b.eventAt);
  }

  /** 把几条事件合并成一条概括：概括继承其中最清楚的鲜活度和最高的重要度；原来的几条收起来 */
  merge(ids: string[], inp: { text: string; importance?: number; tags?: string[]; who?: string }): MemoryItem | undefined {
    const src = ids.map((id) => this.active().find((m) => m.id === id)).filter((m): m is MemoryItem => !!m && m.kind === 'event' && !m.pinned);
    const text = inp.text.trim();
    if (src.length < 2 || !text) return undefined;
    const t = this.now();
    const item: MemoryItem = {
      id: `${t.toString(36)}${Math.random().toString(36).slice(2, 6)}`,
      text, kind: 'event',
      importance: clamp01(Math.max(inp.importance ?? 0, ...src.map((m) => m.importance))),
      emotion: Math.max(...src.map((m) => m.emotion)),
      tags: [...new Set([...(inp.tags ?? []), ...src.flatMap((m) => m.tags)])].slice(0, 8),
      createdAt: t, eventAt: Math.max(...src.map((m) => m.eventAt)), anchorAt: t,
      vividness: Math.max(...src.map((m) => this.vividness(m, t))),
      mergedFrom: src.map((m) => m.id),
      who: src.every((m) => m.who === src[0].who) ? src[0].who : undefined,
      about: src.every((m) => m.about === 'us') ? 'us' : undefined,
    };
    if (inp.who !== undefined) item.who = cleanWho(inp.who);
    for (const m of src) this.archive(m, 'merged');
    this.items.push(item);
    this.save();
    return item;
  }

  /** 整理时把讲同一件事的几条（事实也行）归成一条：留第一条、改成合并后的文字，其余收起来 */
  fold(ids: string[], text: string): MemoryItem | undefined {
    const src = ids.map((id) => this.active().find((m) => m.id === id)).filter((m): m is MemoryItem => !!m && !m.pinned);
    text = text.trim();
    if (src.length < 2 || !text) return undefined;
    if (src.every((m) => m.kind === 'event') && !src.some((m) => m.about === 'self')) return this.merge(src.map((m) => m.id), { text });
    const [keep, ...rest] = src;
    if (!keep.edited) keep.text = text;
    keep.importance = Math.max(...src.map((m) => m.importance));
    keep.tags = [...new Set(src.flatMap((m) => m.tags))].slice(0, 8);
    keep.mergedFrom = [...(keep.mergedFrom ?? []), ...rest.map((m) => m.id)];
    for (const m of rest) this.archive(m, 'merged');
    this.save();
    return keep;
  }

  remove(id: string) { this.items = this.items.filter((m) => m.id !== id); this.save(); }

  /**
   * 召回：稳定事实常驻（按重要度）；事件先过相关性门槛 C，再按 C×(0.55+0.25A+0.15I+0.05E) 排序。
   * C 是查询词（IDF 加权）被这条记忆（正文+标签）覆盖的比例。
   */
  recall(query: string, o: RecallOptions = {}): Recall {
    const at = this.now();
    const live = this.active();
    const byImp = (a: MemoryItem, b: MemoryItem) => Number(!!b.pinned) - Number(!!a.pinned) || b.importance - a.importance || b.createdAt - a.createdAt;
    const allFacts = live.filter((m) => m.kind === 'fact' && m.about !== 'self').sort(byImp);
    // 认出了是谁：他的事实 + 没标是谁的（老记忆、只有一个人时）；没认出：没标是谁的。别人的另列，少给几条
    const mine = (m: MemoryItem) => (o.speaker ? m.who === o.speaker || !m.who : !m.who);
    const facts = allFacts.filter(mine).slice(0, o.maxFacts ?? 10);
    const others = allFacts.filter((m) => !mine(m)).slice(0, 6);
    const self = live.filter((m) => m.about === 'self').sort(byImp).slice(0, 10);
    const shared = live.filter((m) => m.kind === 'event' && m.about === 'us')
      .sort((a, b) => this.vividness(b, at) * (0.5 + b.importance) - this.vividness(a, at) * (0.5 + a.importance)).slice(0, 4);
    const pinnedIds = new Set(shared.map((m) => m.id));

    const events = live.filter((m) => m.kind === 'event' && m.about !== 'self' && !pinnedIds.has(m.id));
    const q = [...new Set(grams(query))];
    const scored: { m: MemoryItem; p: number }[] = [];
    if (q.length) {
      const docs = events.map((m) => new Set([...grams(m.text), ...m.tags.flatMap(grams)]));
      const idf = (g: string) => { const df = docs.filter((d) => d.has(g)).length; return Math.log(1 + (docs.length + 1) / (df + 1)); };
      const total = q.reduce((s, g) => s + idf(g), 0);
      events.forEach((m, i) => {
        const hit = q.filter((g) => docs[i].has(g));
        // 检索关键词（标签，如人名、地名）直接出现在话里，是强信号
        const tagHit = m.tags.some((t) => t.length >= 2 && query.toLowerCase().includes(t.toLowerCase()));
        if (!hit.length && !tagHit) return;
        const c = Math.max(hit.reduce((s, g) => s + idf(g), 0) / total, tagHit ? 0.3 : 0);
        if (c < (o.gate ?? 0.12)) return;
        scored.push({ m, p: c * (0.55 + 0.25 * this.vividness(m, at) + 0.15 * m.importance + 0.05 * m.emotion) });
      });
    }
    scored.sort((a, b) => b.p - a.p);
    const out: MemoryItem[] = [];
    let used = 0;
    for (const { m } of scored) {
      if (out.length >= (o.maxEvents ?? 4) || used + m.text.length > (o.budgetChars ?? 500)) break;
      out.push(m); used += m.text.length;
    }
    return { facts, others, self, shared, events: out };
  }

  /**
   * 翻记忆（她主动去想）：所有记忆里找，连收起来的、被新值取代的也算（标出来），按相关性排。
   * 不过门槛只要有字面重合；查询词 IDF 加权，标签直接出现在查询里加分。
   */
  search(query: string, n = 6): { m: MemoryItem; score: number }[] {
    const q = [...new Set(grams(query))];
    if (!q.length) return [];
    const docs = this.items.map((m) => new Set([...grams(m.text), ...m.tags.flatMap(grams), ...(m.who ? grams(m.who) : [])]));
    const idf = (g: string) => Math.log(1 + (docs.length + 1) / (docs.filter((d) => d.has(g)).length + 1));
    const total = q.reduce((s, g) => s + idf(g), 0);
    const lq = query.toLowerCase();
    return this.items
      .map((m, i) => {
        let c = q.filter((g) => docs[i].has(g)).reduce((s, g) => s + idf(g), 0) / total;
        if (m.tags.some((t) => t.length >= 2 && lq.includes(t.toLowerCase())) || (m.who && lq.includes(m.who))) c += 0.2;
        const live = !m.archivedAt && !m.supersededBy;
        return { m, score: c * (live ? 1 : 0.7) };
      })
      .filter((x) => x.score >= 0.15)
      .sort((a, b) => b.score - a.score)
      .slice(0, n);
  }

  /** 主动开口用：最鲜活的几条近期事件 */
  vivid(n = 3): MemoryItem[] {
    const at = this.now();
    return this.active().filter((m) => m.kind === 'event').sort((a, b) => this.vividness(b, at) * (0.5 + b.importance) - this.vividness(a, at) * (0.5 + a.importance)).slice(0, n);
  }
}

const clamp01 = (n: number) => Math.min(1, Math.max(0, Number.isFinite(n) ? n : 0));

export function ago(t: number, now: number): string {
  const d = now - t;
  if (d < 3_600_000) return '刚才';
  if (d < DAY) return '今天早些时候';
  const days = Math.floor(d / DAY);
  if (days === 1) return '昨天';
  if (days < 7) return `${days}天前`;
  if (days < 30) return `${Math.round(days / 7)}周前`;
  return `${Math.round(days / 30)}个月前`;
}
