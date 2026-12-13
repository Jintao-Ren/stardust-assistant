import { existsSync, mkdirSync, renameSync } from 'node:fs';
import path from 'node:path';
import { DIMS, Emotion, type Dim, type EmotionDelta } from './emotion';
import type { ChatFn } from './llm';
import { openDb, type Db } from '../store/db';
import { ago, cleanWho, grams, MemoryStore, type MemoryInput, type MemoryItem } from './memory';
import type { MemoryRow, MemoryView } from '../../shared/types';

export interface CompanionOptions {
  /** 数据目录（companion.db：记忆、心情、关系、对话记录）；不给就只在内存里 */
  dir?: string;
  name: string;
  chat?: ChatFn;
  now?: () => number;
  log?: (msg: string) => void;
  /** 认得声音的人的名字（整理记忆时用来分清是谁） */
  people?: () => string[];
  /** 记得相处的每一天（陪伴型角色）：聊过一句的日子也写日记，补写最近一年的，日记全都留着 */
  everyDay?: boolean;
}

/** 每天一条相处日记：哪天、聊了什么（模型在那天过去之后整理） */
export interface DiaryEntry { day: string; text: string; at: number }

/** 今天的笔记：今天到现在聊了什么（边聊边在后台更新；第二天由日记接手） */
export interface TodayNote { day: string; text: string; /** 记到的最后一句的时间 */ upTo: number; /** 当时今天用户说了几句 */ lines: number }

/** 记忆格式的版本：2 = 分清了是谁、清掉了琐事（老记忆启动时整理一次） */
const MEMORY_VERSION = 2;

interface Meta {
  firstMetAt: number;
  lastInteractionAt: number;
  proactive: { day: string; count: number; lastAt: number; unanswered: number; awaitingSince?: number };
  /** 记忆整理到了哪个版本（见 MEMORY_VERSION） */
  memVersion?: number;
  /** 陪伴模式的见面：见过几次、一共多久、上次什么时候结束（以后给“我们”界面看） */
  meetings?: { count: number; totalMs: number; lastEndAt: number };
}

const PERIOD = (h: number) => (h < 5 ? '凌晨' : h < 9 ? '早上' : h < 12 ? '上午' : h < 14 ? '中午' : h < 18 ? '下午' : h < 23 ? '晚上' : '深夜');
const WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

const extractSystem = (name: string) => `你是语音陪伴助手“${name}”的记忆整理员。根据最新一轮对话，输出 JSON：
{"memories":[{"text":"一句话，写清时间/对象","about":"user|self|us","who":"这条说的是谁：说话的人或提到的第三个人的名字；不知道名字写“用户”","kind":"event|fact","key":"对象.方面 或 null","importance":0到1,"emotion":0到1,"tags":["检索关键词，2到4个"],"confidence":0到1,"supersedes":["被这条取代的已知记忆的 id，没有就省略"]}],
 "retract":["用户说错了 / 明说“那不是真的、别记这个”的已知记忆的 id，没有就省略"],
 "emotion":{"mood":-30到30的整数,"开心":-0.6到0.6,"亲近":..,"心疼":..,"担心":..,"低落":..,"reason":"一句话","confidence":0到100}}
记三类（about）：
- user：关于说话的人。事件、计划、偏好、家人朋友、工作、健康、重要的情绪。text 以“用户”开头；如果这句话前面标了“（某某说）”，用这个名字代替“用户”（比如“小梅喜欢吃辣”），who 写这个名字，别把两个人的事混成一个人。说话的人提到的第三个人（家人、朋友、伴侣）的事，写清是谁、who 写那个人，别安到说话的人身上。一条只说一个人。事实的 key 用“名字.方面”（没名字用“用户.方面”）。
- self：关于${name}自己、并且是用户给的或认可的：名字和昵称、生日、来历（谁做的她）、性格设定、外形、你们给她起的称呼、${name}答应用户的事。text 以“${name}”开头，kind=fact 时 key 用“${name}.方面”（如“${name}.昵称”“${name}.生日”）。${name}自己随口编的、用户没接话的不算。
- us：你们一起的事：一起玩的游戏、梗、外号、组合、约定、好玩或感动的瞬间、纪念日。text 写清是谁和${name}（如“用户和${name}约定互称肥肥和嘟嘟”），kind=event，importance 至少 0.6。
规则：
- 只记一周后还值得提起的事。寒暄、一次性提问、操作指令（放歌、开网页、查天气）本身不记，除非透露了偏好；当天想吃什么、家里还剩什么、随口一提的小事也不记（今天的琐事有当天的笔记）。没有就给空数组。
- importance：0.2 随口的小事；0.5 近期的计划、经历、偏好；0.8 健康、工作变动、重要的人、约定、对方很在意的事。低于 0.35 的往事不会被记下。
- kind=fact 是长期稳定的事实，必须给 key（如“用户.城市”“用户.称呼”）；换了新值就用同一个 key。kind=event 是某次发生/将发生的事。
- 是谁说的只看“（某某说）”的标注：没有标注的话 who 写“用户”，不要按内容猜是哪个认识的人。
- ${name}的回答只是帮你理解上下文：${name}说的关于对方的话（尤其是猜的、认错的、对方没确认的，比如把一个人当成另一个人）不能记成事实；只记用户自己说的、或者明确认可的。
- 内容来自语音识别，可能有错字。不确定、听不清、像是识别错误的内容不要记，或把 confidence 压低（<0.6 会被丢弃）。
- emotion 是“${name}此刻的心情变化”：用户说没吃饭、熬夜、很累、不舒服、难过 → 心疼、担心上升；报平安、分享开心事、夸${name}、一起玩得开心 → 开心、亲近上升；日常闲聊几乎不变（全 0）。${name}自己的回复语气也算证据。不要因为用户语气差就让${name}低落。
- 下面会列出已知记忆，每条前面有 [id]。如果新的信息推翻、更新了某条已知记忆（搬家了、换工作了、计划取消了、改口了、把两个人弄混了），把那条的 id 写进新记忆的 supersedes；用户明确说某条记错了、不要记，把 id 写进 retract。只在确定说的是同一件事时才用，id 必须来自列表，不确定就不写。
- 只输出 JSON。`;

const diarySystem = (name: string) => `你是语音陪伴助手“${name}”。下面是某一天你和用户的对话记录（来自语音识别，可能有错字）。用你自己的口吻写这一天的相处日记，输出 JSON：{"text":"……"}
要求：一到三句，100 字以内；写聊了什么、有什么好玩的事或梗、定下了什么、对方的状态；人名、昵称、数字照原样保留；只写记录里真有的，不编；只是放歌、开网页这类操作、没怎么聊的一天，就一句带过。只输出 JSON。`;

const todaySystem = (name: string) => `你是语音陪伴助手“${name}”。下面是今天到现在为止你和用户的对话记录（来自语音识别，可能有错字；每句前面是时间和说话的人）。写一段今天的笔记给自己看，输出 JSON：{"text":"……"}
要求：150 字以内，按时间顺序；记下聊了什么、定了什么（计划、提醒、约定）、对方的状态和心情、好玩的事或梗；标上大概的时段（凌晨/上午/下午/晚上）；不止一个人时写清是谁；人名、昵称、数字照原样保留；只写记录里真有的，不编；放歌、开网页这类操作一笔带过。只输出 JSON。`;

const reorgSystem = (name: string, people: string[]) => `你是语音陪伴助手“${name}”的记忆整理员。下面是${name}现在记得的全部记忆，每条前面有 [id]、日期、现在标的“关于谁”，有的后面附了当时那句话；标了“已被取代”的是之前被判断为推翻了的。后面还有${name}的相处日记，当作判断是谁的线索。${people.length ? `${name}现在认得声音的人：${people.join('、')}（认声音是后来才有的，之前跟${name}聊天的不一定是他们）。` : ''}以前没有分清是谁，很多记成了“用户”，还混进了琐事和重复。请整理，输出 JSON：
{"items":[{"id":"…","who":"这条说的是谁（人名；分不清就写“用户”）","text":"改写后的文字，只在要把“用户”换成名字、或者原文把两个人混成一条要改正时才给"}],
 "drop":["不值得长期记的琐事的 id"],
 "merge":[{"ids":["讲同一件事的几条，至少 2 条"],"text":"合并后的一句话"}],
 "restore":["标了“已被取代”、但其实没被推翻、只是被误判的 id（比如有人澄清“我是A，B是另一个人”，B 的事并没有错，只是不是 A 的）"]}
规则：
- 只凭记忆文字、附的原话、日记和其他记忆里的明确线索判断是谁（比如日记里写了那天是谁在聊、有人澄清“我是老金，肥肥是另一个人”）；判断不了就写“用户”，不要猜，也不要因为只认得一个人就都算成他的。改了 who 的，text 里的“用户”也换成名字。
- 一条里混了两个人的事，用 text 改正成只说一个人。
- drop 只放琐事：当天想吃什么、家里还剩什么、随口一提的小事、一次性的操作（放歌、开网页、查天气、找视频）。${name}自己的设定、你们一起的事、约定、梗、计划、健康、工作、重要的人、偏好都不要丢。
- merge 只合并真正重复的；已被同一件事的新说法取代的旧说法，合并时以新的为准。
- items 只列要改的（who 和现在标的不同，或要改 text）。只输出 JSON。`;

const consolidateSystem = (name: string) => `你是语音陪伴助手“${name}”的记忆整理员。下面是一些较早发生的零散事件，每条前面有 [id] 和日期。把讲同一件事、同一段时期或同一类习惯的归并成一条更概括的记忆，输出 JSON：
{"groups":[{"ids":["要合并的 id，至少 3 条"],"text":"一句话，第三人称，以“用户”开头；保留关键的时间范围、人名、数量等具体信息","importance":0到1,"tags":["检索关键词，2到4个"]}]}
规则：只合并真正相关的；不要把不相干的硬凑；概括不能比原来多出没有的信息；没有可合并的就返回 {"groups":[]}。只输出 JSON。`;

/** 某个角色的陪伴数据目录：每个角色各有一份记忆、心情和关系 */
export const characterDir = (dir: string | undefined, id: string) => (dir ? path.join(dir, 'characters', id) : undefined);

const COMPANION_FILES = ['memory.json', 'emotion.json', 'meta.json'];

/** 旧版本所有角色共用 companion/ 下的一份记忆；改成按角色分开后，把旧数据归给默认角色（艾薇），只做一次 */
export function migrateCompanionDir(dir: string | undefined, to = 'ivy') {
  if (!dir) return;
  const target = characterDir(dir, to)!;
  if (existsSync(target)) return;
  const files = COMPANION_FILES.filter((f) => existsSync(path.join(dir, f)));
  if (!files.length) return;
  mkdirSync(target, { recursive: true });
  for (const f of files) renameSync(path.join(dir, f), path.join(target, f));
}

export class Companion {
  readonly memory: MemoryStore;
  readonly emotion: Emotion;
  meta: Meta;
  private now: () => number;
  private chain: Promise<void> = Promise.resolve();
  private last?: { user: string; reply: string };
  private db?: Db;

  constructor(private o: CompanionOptions) {
    this.now = o.now ?? Date.now;
    this.db = o.dir ? openDb(o.dir) : undefined;
    this.memory = new MemoryStore(this.db, this.now);
    this.emotion = new Emotion(this.db, this.now);
    const t = this.now();
    this.meta = { firstMetAt: t, lastInteractionAt: 0, proactive: { day: '', count: 0, lastAt: 0, unanswered: 0 } };
    const saved = this.db?.getJson<Partial<Meta>>('meta');
    if (saved) this.meta = { ...this.meta, ...saved };
    this.saveMeta();
    this.fixFirstMet();
    this.diary = this.db?.getJson<DiaryEntry[]>('diary') ?? [];
    if (this.now() - this.memory.maint.sweptAt > 20 * 3_600_000) this.memory.sweep(); // 启动时顺便清理一次，不需要模型
    // 启动时把前几天的日记补上（不挡启动；第一句话之前多半已经写好）
    if (o.chat) {
      this.chain = this.chain.then(() => this.writeDiary()).then(() => undefined).catch((e) => this.o.log?.(`[diary] ${(e as Error).message}`));
      if ((this.meta.memVersion ?? 1) < MEMORY_VERSION) this.chain = this.chain.then(() => this.reorganize()).then(() => undefined).catch((e) => this.o.log?.(`[memory] 整理失败：${(e as Error).message}`));
    } else if (!this.memory.items.length) { this.meta.memVersion = MEMORY_VERSION; this.saveMeta(); }
    this.todayNote = this.db?.getJson<TodayNote>('today');
  }

  diary: DiaryEntry[] = [];
  todayNote?: TodayNote;

  /** 认识的第一天以最早的记忆 / 对话记录为准（老版本建档晚于第一次聊天，会少算） */
  private fixFirstMet() {
    let first = this.meta.firstMetAt;
    for (const m of this.memory.items) first = Math.min(first, m.createdAt);
    try { const r = this.db?.all<{ at: number | null }>('SELECT MIN(at) AS at FROM entries')[0]; if (r?.at) first = Math.min(first, r.at); } catch { /* 没有对话记录表 */ }
    if (first < this.meta.firstMetAt) { this.meta.firstMetAt = first; this.saveMeta(); }
  }

  private saveMeta() { this.db?.setJson('meta', this.meta); }

  private timeLine(): string {
    const t = this.now(), d = new Date(t);
    const hh = String(d.getHours()).padStart(2, '0'), mm = String(d.getMinutes()).padStart(2, '0');
    const days = Math.max(1, Math.floor((t - this.meta.firstMetAt) / 86_400_000) + 1);
    let s = `现在是 ${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${WEEK[d.getDay()]}${PERIOD(d.getHours())} ${hh}:${mm}。你和用户认识的第 ${days} 天。`;
    const gap = this.meta.lastInteractionAt ? t - this.meta.lastInteractionAt : 0;
    if (!this.meta.lastInteractionAt) s += '这是你们第一次说话。';
    else if (gap > 3 * 86_400_000) s += `距离上次聊天已经 ${Math.floor(gap / 86_400_000)} 天了。`;
    else if (gap > 2 * 3_600_000) s += `距离上次聊天过了大约 ${Math.round(gap / 3_600_000)} 个小时。`;
    const talked = new Set([...this.diary.map((d) => d.day), dayKey(t)]).size;
    if (this.meta.lastInteractionAt && talked > 1) s += `你们一起聊过的日子有 ${talked} 天。`;
    const mark = milestone(this.meta.firstMetAt, t);
    if (mark) s += `今天是${mark}，可以找个自然的时机提一句。`;
    return s;
  }

  /** 给工作台“记忆”页看的：关系、心情、记得的事实和经历（已被新值取代的不列） */
  view(name: string): MemoryView {
    const t = this.now();
    const row = (m: MemoryItem): MemoryRow => ({
      id: m.id, text: m.text, key: m.key, who: m.who, tags: m.tags, at: m.eventAt, importance: m.importance, vividness: this.memory.vividness(m, t),
      pinned: m.pinned, edited: m.edited, mergedCount: m.mergedFrom?.length, archivedBy: m.archivedBy, archivedAt: m.archivedAt,
    });
    const live = this.memory.active();
    this.emotion.decay();
    const { mood, dims } = this.emotion.state;
    return {
      name,
      firstMetAt: this.meta.firstMetAt,
      lastInteractionAt: this.meta.lastInteractionAt,
      days: Math.max(1, Math.floor((t - this.meta.firstMetAt) / 86_400_000) + 1),
      mood: { value: Math.round(mood), dims: DIMS.filter((d) => dims[d] >= 0.1).map((d) => ({ name: d, value: dims[d] })) },
      self: live.filter((m) => m.about === 'self').sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || b.createdAt - a.createdAt).map(row),
      diary: [...this.diary].reverse().map((d) => ({ day: d.day, text: d.text })),
      facts: live.filter((m) => m.kind === 'fact' && m.about !== 'self').sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || b.importance - a.importance || b.createdAt - a.createdAt).map(row),
      events: live.filter((m) => m.kind === 'event' && m.about !== 'self').sort((a, b) => b.eventAt - a.eventAt).map(row),
      archived: this.memory.archived().map(row),
    };
  }

  private memoryLines(query: string, speaker?: string): string[] {
    const t = this.now();
    const r = this.memory.recall(query, { speaker });
    this.memory.touch(r.events.map((m) => m.id)); // 用到的往事记得更牢一点
    return [...this.standingLines(r, t, 5, speaker), ...(r.events.length ? ['这句话可能相关的往事：', ...r.events.map((m) => `- ${ago(m.eventAt, t)}：${m.text}`)] : [])];
  }

  /** 每轮都带的：她自己的设定、关于对方的事、一起的趣事、最近几天的相处 */
  private standingLines(r: { facts: MemoryItem[]; others: MemoryItem[]; self: MemoryItem[]; shared: MemoryItem[] }, t: number, days = 5, speaker?: string): string[] {
    const lines: string[] = [];
    if (r.self.length) lines.push(`关于你自己（相处中定下的，算数，自然地当成自己的事）：`, ...r.self.map((m) => `- ${m.text}`));
    if (r.facts.length) lines.push(`你记得的关于${speaker ?? '用户'}的事：`, ...r.facts.map((m) => `- ${m.text}`));
    if (r.others.length) lines.push(`你认识的${speaker ? '其他' : ''}人（别安到${speaker ? `${speaker}` : '眼前的人'}身上）：`, ...r.others.map((m) => `- ${m.text}`));
    if (r.shared.length) lines.push('你们之间的事：', ...r.shared.map((m) => `- ${ago(m.eventAt, t)}：${m.text}`));
    const recent = this.diary.slice(-days);
    if (recent.length) lines.push('最近的相处（你的日记）：', ...recent.map((d) => `- ${diaryDate(d.day, t)}：${d.text}`));
    // 一个月前、一年前的今天（有日记才说）：像真的记得那天
    for (const [label, back] of [['一年前的今天', yearsAgo(t, 1)], ['一个月前的今天', monthsAgo(t, 1)]] as const) {
      const d = this.diary.find((x) => x.day === back);
      if (d) lines.push(`${label}（${back}，你的日记）：${d.text}`);
    }
    const today = this.todayNote;
    if (today?.day === dayKey(t) && today.text) lines.push(`今天早些时候（你的笔记，记到 ${hhmm(today.upTo)}）：${today.text}`);
    lines.push('想不起来的事可以用 recall_memory 翻一翻记忆和以前的聊天记录。');
    return lines;
  }

  /**
   * 隔了一阵（2 小时以上）才再开口：在这句话前面标上时间，跟着这句话留在对话记录里。
   * 背景里的“距离上次聊天”只在隔了之后的第一句有，第二句起就没了，而记录里还满是昨晚的话，她会以为还是昨晚、接着催人睡觉。
   * 要在 context() 之前取（context 会更新上次聊天的时间）。
   */
  gapNote(): string {
    const last = this.meta.lastInteractionAt, t = this.now();
    if (!last || t - last < 2 * 3_600_000) return '';
    const d = new Date(t), h = (t - last) / 3_600_000, p = PERIOD(new Date(last).getHours());
    const was = dayKey(last) === dayKey(t) ? `今天${p}` : dayKey(last) === dayKey(t - 86_400_000) ? `昨天${p}` : '';
    const ago = h >= 48 ? `${Math.floor(h / 24)} 天` : `大约 ${Math.round(h)} 小时${was ? `（上次是${was}）` : ''}`;
    return `〔系统标注，不是用户说的：现在是${d.getMonth() + 1}月${d.getDate()}日${PERIOD(d.getHours())} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}，距上次说话过了${ago}。前面聊的已经是那时候的事了，按现在的时间说话〕`;
  }

  /** 记忆里出现过的人名（记着是谁的） */
  people(): string[] { return [...new Set(this.memory.items.filter((m) => !m.supersededBy).map((m) => m.who).filter((w): w is string => !!w))]; }

  /**
   * 给语音识别的热词：记忆里加了引号的短词（昵称、外号、组合名、书名这类，识别最容易写错的），她自己的设定和一起的事优先。
   */
  hotwords(max = 12): string[] {
    const items = [...this.memory.active()].sort((a, b) => Number(b.about === 'self' || b.about === 'us') - Number(a.about === 'self' || a.about === 'us') || b.importance - a.importance);
    const out = new Set<string>();
    for (const m of items) {
      for (const [, w] of m.text.matchAll(/[“"「《]([^”"」》]{1,10})[”"」》]/g)) { if (w.trim()) out.add(w.trim()); if (out.size >= max) return [...out]; }
    }
    return [...out];
  }

  /** 本轮动态上下文：时间与关系、记得的事、此刻心情。交给模型参考，不要念出来 */
  context(userText: string, speaker?: string): string {
    const q = this.last && userText.length <= 6 ? `${this.last.user} ${userText}` : userText;
    const parts = ['【背景，仅供你参考，不要照着念】', this.timeLine(), ...this.memoryLines(q, speaker)];
    const mood = this.emotion.describe();
    if (mood) parts.push(mood);
    parts.push('像真的记得一样自然地用这些信息；别逐条复述，没有把握的就别硬说。');
    this.noteUserSpoke();
    return parts.join('\n');
  }

  /** 主动开口前的上下文：时间、近期最鲜活的事、心情 */
  proactiveContext(): string {
    const t = this.now();
    const parts = ['【背景，仅供你参考，不要照着念】', this.timeLine()];
    const r = this.memory.recall('');
    parts.push(...this.standingLines(r, t, 3));
    const vivid = this.memory.vivid(3);
    if (vivid.length) parts.push('最近发生的事：', ...vivid.map((m) => `- ${ago(m.eventAt, t)}：${m.text}`));
    const mood = this.emotion.describe();
    if (mood) parts.push(mood);
    return parts.join('\n');
  }

  noteUserSpoke() {
    const t = this.now();
    this.meta.lastInteractionAt = t;
    if (this.meta.proactive.awaitingSince && t - this.meta.proactive.awaitingSince < 3 * 60_000) this.meta.proactive.unanswered = 0;
    this.meta.proactive.awaitingSince = undefined;
    this.saveMeta();
  }

  /** 艾薇主动开口了（记录次数；之后 3 分钟内用户开口算有回应） */
  noteProactive() {
    const t = this.now(), day = new Date(t).toDateString(), p = this.meta.proactive;
    if (p.awaitingSince) p.unanswered++; // 上一次没人理
    if (p.day !== day) { p.day = day; p.count = 0; }
    p.count++; p.lastAt = t; p.awaitingSince = t;
    this.meta.lastInteractionAt = t;
    this.saveMeta();
  }

  proactiveStats() {
    const p = this.meta.proactive, t = this.now();
    const unanswered = p.awaitingSince && t - p.awaitingSince > 3 * 60_000 ? p.unanswered + 1 : p.unanswered;
    return {
      todayCount: p.day === new Date(t).toDateString() ? p.count : 0,
      sinceProactiveMs: p.lastAt ? t - p.lastAt : Infinity,
      sinceInteractionMs: this.meta.lastInteractionAt ? t - this.meta.lastInteractionAt : Infinity,
      unanswered,
    };
  }

  /**
   * 一次见面结束（陪伴模式）：记下见面次数和时长；聊过几句就排队重写“今天的笔记”，下次见面开口时她记得这次聊了什么。
   * 排在记忆整理后面（串行），失败只记日志
   */
  afterMeeting(since: number, until: number, userTurns: number): Promise<void> {
    if (userTurns > 0) {
      const m = this.meta.meetings ?? { count: 0, totalMs: 0, lastEndAt: 0 };
      this.meta.meetings = { count: m.count + 1, totalMs: m.totalMs + Math.max(0, until - since), lastEndAt: until };
      this.saveMeta();
    }
    if (!this.o.chat || userTurns < 2) return this.chain;
    this.chain = this.chain.then(() => this.writeToday(true)).then(() => undefined).catch((e) => this.o.log?.(`[today] ${(e as Error).message}`));
    return this.chain;
  }

  /** 一轮结束后异步整理：抽记忆、更新心情。串行执行，失败只记日志，不影响对话 */
  afterTurn(userText: string, reply: string): Promise<void> {
    const prev = this.last;
    this.last = { user: userText, reply };
    if (!this.o.chat || userText.trim().length < 3) return this.chain;
    this.chain = this.chain
      .then(() => this.extract(userText, reply, prev))
      .then(() => this.maintain())
      .catch((e) => this.o.log?.(`[companion] ${(e as Error).message}`));
    return this.chain;
  }

  private consolidateTriedAt = 0;

  /**
   * 长期整理（每轮之后顺带检查，到点才做）：
   * - 每天清理一次：淡到看不清的往事收起来，收起很久的删掉
   * - 每 3 天合并一次：较早的零散往事攒够 6 条以上，让模型把相关的归并成概括（需要模型）
   */
  async maintain(): Promise<void> {
    const t = this.now(), m = this.memory;
    if (t - m.maint.sweptAt > 20 * 3_600_000) {
      const r = m.sweep();
      if (r.faded || r.deleted) this.o.log?.(`[memory] 清理：淡忘收起 ${r.faded} 条，删除 ${r.deleted} 条`);
    }
    if (this.o.chat) await this.writeDiary().catch((e) => this.o.log?.(`[diary] ${(e as Error).message}`));
    if (this.o.chat) await this.writeToday().catch((e) => this.o.log?.(`[today] ${(e as Error).message}`));
    if (!this.o.chat || t - m.maint.consolidatedAt < 3 * 86_400_000 || t - this.consolidateTriedAt < 6 * 3_600_000) return;
    const cand = m.mergeable().slice(0, 40);
    if (cand.length < 6) return;
    this.consolidateTriedAt = t;
    const day = (x: number) => { const d = new Date(x); return `${d.getMonth() + 1}月${d.getDate()}日`; };
    const raw = await this.o.chat([{ role: 'system', content: consolidateSystem(this.o.name) }, { role: 'user', content: cand.map((x) => `[${x.id}] ${day(x.eventAt)}：${x.text}`).join('\n') }]);
    const j = JSON.parse(raw.replace(/^```(?:json)?|```$/g, '').trim());
    const ok = new Set(cand.map((x) => x.id)), used = new Set<string>();
    let n = 0;
    for (const g of (j.groups ?? []) as { ids?: unknown; text?: unknown; importance?: number; tags?: unknown }[]) {
      const ids = Array.isArray(g.ids) ? [...new Set(g.ids.map(String))].filter((id) => ok.has(id) && !used.has(id)) : [];
      if (ids.length < 3 || typeof g.text !== 'string' || !g.text.trim() || g.text.length > 160) continue;
      const item = m.merge(ids, { text: g.text, importance: g.importance, tags: Array.isArray(g.tags) ? g.tags.map(String) : [] });
      if (item) { ids.forEach((id) => used.add(id)); n++; this.o.log?.(`[memory] 合并 ${ids.length} 条：${item.text}`); }
    }
    m.maint.consolidatedAt = t;
    m.sweep(); // 顺便落盘 maint
  }

  private diaryTriedAt = 0;

  /**
   * 相处日记：今天之前、最近 30 天里有对话但还没写日记的日子，每次最多补 2 天（按时间顺序）。
   * 只看对话记录（用户说的 ≥ 3 句才算聊过）；失败的 1 小时后再试。
   */
  async writeDiary(): Promise<number> {
    const db = this.db, t = this.now();
    if (!db || !this.o.chat || t - this.diaryTriedAt < 3_600_000) return 0;
    const today = dayKey(t), done = new Set(this.diary.map((d) => d.day));
    const byDay = new Map<string, string[]>();
    const every = !!this.o.everyDay;
    for (const l of this.talk(t - (every ? 365 : 30) * 86_400_000)) {
      const day = dayKey(l.at);
      if (day === today || done.has(day)) continue;
      (byDay.get(day) ?? byDay.set(day, []).get(day)!).push(`${hhmm(l.at)} ${l.who}：${l.text}`);
    }
    let n = 0;
    for (const [day, lines] of [...byDay].sort(([a], [b]) => a.localeCompare(b))) {
      if (n >= (every ? 6 : 2)) break;
      if (lines.filter((l) => !l.includes(` ${this.o.name}：`)).length < (every ? 1 : 3)) continue;
      this.diaryTriedAt = t;
      let body = lines.join('\n');
      if (body.length > 8000) body = `${body.slice(0, 2500)}\n……（中间省略）……\n${body.slice(-5500)}`; // 开头和后面的都留着，中间省略
      const raw = await this.o.chat([{ role: 'system', content: diarySystem(this.o.name) }, { role: 'user', content: `${day}\n${body}` }]);
      const text = String(JSON.parse(raw.replace(/^```(?:json)?|```$/g, '').trim()).text ?? '').trim().slice(0, 200);
      if (!text) continue;
      this.diary = [...this.diary, { day, text, at: t }].sort((a, b) => a.day.localeCompare(b.day)).slice(-3650);
      db.setJson('diary', this.diary);
      this.o.log?.(`[diary] ${day}：${text}`);
      n++;
    }
    return n;
  }

  /**
   * 对话记录里的话（用户和她说的，不含工具、错误、还没说完的）：时间、谁说的、去掉标签的文字。
   * 用户的话标了是谁（认出了声音的）就用名字，否则是“用户”。
   */
  private talk(since: number, until = Infinity): { at: number; who: string; user: boolean; text: string }[] {
    if (!this.db) return [];
    const out: { at: number; who: string; user: boolean; text: string }[] = [];
    let rows: { at: number; data: string }[] = [];
    try { rows = this.db.all<{ at: number; data: string }>('SELECT at, data FROM entries WHERE at >= ? AND at < ? ORDER BY seq', since, Number.isFinite(until) ? until : 8.64e15); } catch { return out; }
    for (const r of rows) {
      let e: { kind?: string; text?: string; partial?: boolean; who?: string };
      try { e = JSON.parse(r.data); } catch { continue; }
      if (e.partial || !e.text?.trim() || (e.kind !== 'user' && e.kind !== 'assistant')) continue;
      const text = e.text.replace(/〔[^〕]*〕/g, '').replace(/\s+/g, ' ').trim();
      if (text) out.push({ at: r.at, who: e.kind === 'user' ? e.who || '用户' : this.o.name, user: e.kind === 'user', text });
    }
    return out;
  }

  private todayTriedAt = 0;

  /**
   * 今天的笔记：今天用户说了 ≥4 句、且比上次笔记又多了 ≥6 句时，按今天到现在的对话重写一遍（后台，失败 10 分钟后再试）。
   * 历史被压缩、或者隔了几个小时再聊，她也知道今天早些时候聊过什么。
   */
  async writeToday(force = false): Promise<boolean> {
    const t = this.now();
    if (!this.db || !this.o.chat || (!force && t - this.todayTriedAt < 10 * 60_000)) return false;
    const day = dayKey(t), start = new Date(t); start.setHours(0, 0, 0, 0);
    const lines = this.talk(start.getTime());
    const users = lines.filter((l) => l.user).length;
    const prev = this.todayNote?.day === day ? this.todayNote : undefined;
    if (users < 4 || (!force && prev && users - prev.lines < 6)) return false;
    this.todayTriedAt = t;
    let body = lines.map((l) => `${hhmm(l.at)} ${l.who}：${l.text}`).join('\n');
    if (body.length > 8000) body = `${body.slice(0, 2500)}\n……（中间省略）……\n${body.slice(-5500)}`;
    const raw = await this.o.chat([{ role: 'system', content: todaySystem(this.o.name) }, { role: 'user', content: `${day}\n${body}` }]);
    const text = String(JSON.parse(raw.replace(/^```(?:json)?|```$/g, '').trim()).text ?? '').trim().slice(0, 240);
    if (!text) return false;
    this.todayNote = { day, text, upTo: lines[lines.length - 1].at, lines: users };
    this.db.setJson('today', this.todayNote);
    this.o.log?.(`[today] ${text}`);
    return true;
  }

  /**
   * 老记忆整理一次（记忆格式升级时）：分清每条是谁的、改正混在一起的、清掉琐事、合并重复。
   * 清掉的都只是收起来（记忆页能恢复）；用户改过、置顶的不动。
   */
  async reorganize(): Promise<{ who: number; text: number; dropped: number; merged: number; restored: number } | undefined> {
    const chat = this.o.chat;
    if (!chat) return undefined;
    const live = this.memory.active().slice(-120);
    const replaced = this.memory.items.filter((m) => m.supersededBy && !m.archivedAt && this.now() - m.createdAt < 30 * 86_400_000).slice(-40);
    const done = () => { this.meta.memVersion = MEMORY_VERSION; this.saveMeta(); };
    if (!live.length && !replaced.length) { done(); return { who: 0, text: 0, dropped: 0, merged: 0, restored: 0 }; }
    const all = [...live, ...replaced];
    const talk = this.talk(Math.min(...all.map((m) => m.createdAt)) - 10 * 60_000).filter((l) => l.user);
    /** 这条记忆是从哪句话来的：记下之前 3 分钟内用户说的最后一句 */
    const said = (m: MemoryItem) => { let s: string | undefined; let at = 0; for (const l of talk) if (l.at <= m.createdAt && m.createdAt - l.at < 180_000 && l.at >= at) { at = l.at; s = l.text; } return s; };
    const day = (x: number) => { const d = new Date(x); return `${d.getMonth() + 1}月${d.getDate()}日`; };
    const list = all.sort((a, b) => a.createdAt - b.createdAt).map((m) => {
      const src = said(m);
      return `[${m.id}] ${day(m.createdAt)}（关于${m.about === 'self' ? `${this.o.name}自己` : m.who ?? '用户'}${m.about === 'us' ? '，一起的事' : ''}${m.kind === 'fact' ? `，${m.key}` : ''}${m.supersededBy ? '，已被取代' : ''}）${m.text}${src ? `　〔当时那句：${src.slice(0, 50)}〕` : ''}`;
    }).join('\n');
    const diary = this.diary.slice(-14).map((d) => `${d.day}：${d.text}`).join('\n');
    const raw = await chat([{ role: 'system', content: reorgSystem(this.o.name, this.o.people?.() ?? []) }, { role: 'user', content: `${list}${diary ? `\n\n相处日记：\n${diary}` : ''}` }], { maxTokens: 3000 });
    const j = JSON.parse(raw.replace(/^```(?:json)?|```$/g, '').trim());
    const r = { who: 0, text: 0, dropped: 0, merged: 0, restored: 0 };
    const rid = new Set(replaced.map((m) => m.id));
    r.restored = this.memory.reinstate((Array.isArray(j.restore) ? j.restore.map(String) : []).filter((id: string) => rid.has(id)));
    if (r.restored) this.o.log?.(`[memory] 整理恢复被误判取代的 ${r.restored} 条`);
    const back = replaced.filter((m) => !m.supersededBy);
    live.push(...back);
    const ok = new Set(live.map((m) => m.id));
    for (const it of (Array.isArray(j.items) ? j.items : []) as { id?: unknown; who?: unknown; text?: unknown }[]) {
      const m = live.find((x) => x.id === String(it.id));
      if (!m || m.about === 'self') continue;
      const before = m.who;
      const text = typeof it.text === 'string' && it.text.trim() && it.text.length <= 160 && !m.edited ? it.text.trim() : undefined;
      if (cleanWho(it.who)) this.memory.edit(m.id, { who: String(it.who) }); // 只补上、改成具体的人；“用户”（分不清）不清掉已有的名字
      if (m.who !== before) r.who++;
      if (text && text !== m.text) { m.text = text; r.text++; this.o.log?.(`[memory] 整理改写：${text}`); }
    }
    const used = new Set<string>();
    for (const g of (Array.isArray(j.merge) ? j.merge : []) as { ids?: unknown; text?: unknown }[]) {
      const ids = Array.isArray(g.ids) ? [...new Set(g.ids.map(String))].filter((id) => ok.has(id) && !used.has(id)) : [];
      if (ids.length < 2 || typeof g.text !== 'string' || g.text.length > 160) continue;
      const item = this.memory.fold(ids, g.text);
      if (item) { ids.forEach((id) => used.add(id)); r.merged++; this.o.log?.(`[memory] 整理合并 ${ids.length} 条：${item.text}`); }
    }
    const drop = (Array.isArray(j.drop) ? j.drop.map(String) : []).filter((id: string) => ok.has(id) && !used.has(id));
    const dropIds = drop.filter((id: string) => { const m = live.find((x) => x.id === id); return m && m.kind === 'event' && m.about !== 'self' && m.about !== 'us'; }); // 只收起琐碎的往事；事实（偏好、身份）不当琐事
    r.dropped = this.memory.dismiss(dropIds);
    if (r.dropped) this.o.log?.(`[memory] 整理收起琐事 ${r.dropped} 条`);
    this.memory.sweep(); // 落盘（edit 改文字不一定落盘）
    done();
    this.o.log?.(`[memory] 整理完：标清是谁 ${r.who} 条，改写 ${r.text} 条，合并 ${r.merged} 组，收起琐事 ${r.dropped} 条，恢复 ${r.restored} 条`);
    return r;
  }

  /**
   * 翻记忆（recall_memory 工具）：记忆（连收起来的）、相处日记、以前的聊天记录里找和这件事有关的，带上日期。
   * 最近 10 分钟的对话不算（就在眼前的历史里）。
   */
  lookBack(query: string): string {
    const t = this.now();
    const q = [...new Set(grams(query))];
    if (!q.length) return '没给要找的内容。';
    const talk = this.talk(t - 180 * 86_400_000, t - 10 * 60_000);
    // 查询词按在聊天记录里有多常见加权：“面试”这种少见的词比“时间”重要得多
    const docs = talk.map((l) => new Set(grams(l.text)));
    // 记录里根本没出现过的词不算（不然它权重最高，反而把真正说过的压下去）
    const idf = new Map(q.map((g) => { const df = docs.filter((d) => d.has(g)).length; return [g, df ? Math.log(1 + (docs.length + 1) / (df + 1)) : 0]; }));
    const total = q.reduce((s, g) => s + idf.get(g)!, 0) || 1;
    const cover = (text: string, g = new Set(grams(text))) => q.reduce((s, x) => s + (g.has(x) ? idf.get(x)! : 0), 0) / total;
    const md = (x: number) => { const d = new Date(x); return `${d.getMonth() + 1}月${d.getDate()}日`; };
    const REASON = { fade: '已经淡忘', merged: '已合并', retracted: '后来说这条是错的', trivia: '当时觉得是小事' } as const;
    const out: string[] = [];
    const mem = this.memory.search(query, 6);
    if (mem.length) out.push('记忆里：', ...mem.map(({ m }) => `- ${md(m.eventAt)}：${m.text}${m.supersededBy ? '（后来有了新说法）' : m.archivedBy ? `（${REASON[m.archivedBy]}）` : ''}`));
    const diary = this.diary.map((d) => ({ d, c: cover(d.text) })).filter((x) => x.c >= 0.3).sort((a, b) => b.c - a.c).slice(0, 3);
    if (diary.length) out.push('日记里：', ...diary.map(({ d }) => `- ${diaryDate(d.day, t)}：${d.text}`));
    const hits = talk.map((l, i) => ({ i, c: cover(l.text, docs[i]) })).filter((x) => x.c >= 0.5).sort((a, b) => b.c - a.c || b.i - a.i).slice(0, 4).sort((a, b) => a.i - b.i);
    if (hits.length) {
      out.push('以前的聊天记录里：');
      for (const { i } of hits) {
        const l = talk[i], next = talk[i + 1];
        out.push(`- ${md(l.at)} ${hhmm(l.at)} ${l.who}：${l.text.slice(0, 80)}${next && next.at - l.at < 5 * 60_000 && next.user !== l.user ? `　→ ${next.who}：${next.text.slice(0, 80)}` : ''}`);
      }
    }
    return out.length ? `${out.join('\n')}\n（按这些自然地说；记录里没有的别编，拿不准就说记不太清了）` : '记忆、日记和以前的聊天记录里都没找到相关的。照实说不太记得了，别编。';
  }

  /**
   * 翻某一天（recall_day 工具）：那天的日记、那天记下的事、那天聊天记录的摘录。
   * day 是 YYYY-MM-DD，或者“今天 / 昨天 / 前天 / 第一天”；不给就列出最近一起聊过的日子。
   */
  dayLook(query?: string): string {
    const t = this.now();
    const q = (query ?? '').trim();
    const talked = [...new Set([...this.diary.map((d) => d.day), ...this.talk(t - 400 * 86_400_000).map((l) => dayKey(l.at))])].sort();
    const first = dayKey(this.meta.firstMetAt);
    if (!q) {
      const recent = talked.slice(-14).reverse().map((d) => { const e = this.diary.find((x) => x.day === d); return `- ${d}（${diaryDate(d, t)}）${e ? `：${e.text}` : d === dayKey(t) ? '：今天' : '：聊过，还没写日记'}`; });
      return `你们认识的第一天是 ${first}，一起聊过的日子共 ${talked.length} 天。最近的：\n${recent.join('\n')}`;
    }
    const day = q === '今天' ? dayKey(t) : q === '昨天' ? dayKey(t - 86_400_000) : q === '前天' ? dayKey(t - 2 * 86_400_000) : /第一天|初识|认识那天|first/.test(q) ? first : normDay(q);
    if (!day) return `看不懂“${q}”是哪天。用 YYYY-MM-DD 写日期，或者写今天、昨天、前天、第一天。`;
    const [y, mo, d] = day.split('-').map(Number);
    const start = new Date(y, mo - 1, d).getTime(), end = start + 86_400_000;
    const out: string[] = [`${day}（${diaryDate(day, t)}${day === first ? '，你们认识的第一天' : ''}，认识的第 ${Math.floor((start - new Date(new Date(this.meta.firstMetAt).toDateString()).getTime()) / 86_400_000) + 1} 天）`];
    const entry = this.diary.find((x) => x.day === day);
    if (entry) out.push(`你的日记：${entry.text}`);
    const mem = this.memory.items.filter((m) => m.createdAt >= start && m.createdAt < end && !m.supersededBy);
    if (mem.length) out.push('那天记下的事：', ...mem.slice(0, 8).map((m) => `- ${m.text}`));
    const lines = this.talk(start, end);
    if (lines.length) {
      let body = lines.map((l) => `${hhmm(l.at)} ${l.who}：${l.text.slice(0, 80)}`).join('\n');
      if (body.length > 2400) body = `${body.slice(0, 900)}\n……\n${body.slice(-1400)}`;
      out.push('那天的聊天（摘录）：', body);
    }
    if (out.length === 1) {
      const near = talked.filter((x) => Math.abs(new Date(x).getTime() - start) < 4 * 86_400_000);
      return `${out[0]}：那天你们没有聊天的记录。${near.length ? `前后几天聊过的是：${near.join('、')}。` : ''}照实说，别编。`;
    }
    return `${out.join('\n')}\n（像真的记得那天一样自然地说，挑一两件说；记录里没有的别编）`;
  }

  /** 等待所有整理任务完成（测试与退出前用） */
  idle() { return this.chain; }

  private async extract(userText: string, reply: string, prev?: { user: string; reply: string }) {
    // 已知记忆带上 id，让模型能指出“这条被推翻了”：全部事实 + 和这句话相关的往事
    const facts = this.memory.active().filter((m) => m.kind === 'fact' || m.about);
    const related = this.memory.recall(`${prev?.user ?? ''} ${userText}`, { maxEvents: 6, gate: 0.08 }).events;
    const known = [...facts, ...related];
    const ids = new Set(known.map((m) => m.id));
    const user = [
      known.length ? `已知记忆（同一事实换了新值请用同一个 key；被推翻的写进 supersedes / retract）：\n${known.map((m) => `[${m.id}] ${m.kind === 'fact' ? `${m.key}：` : m.about === 'us' ? '一起的事：' : '往事：'}${m.text}${m.who ? `（关于${m.who}）` : ''}`).join('\n')}` : '',
      prev ? `上一轮：\n用户：${prev.user}\n${this.o.name}：${prev.reply}` : '',
      `最新一轮：\n用户：${userText}\n${this.o.name}：${reply}`,
    ].filter(Boolean).join('\n\n');
    const raw = await this.o.chat!([{ role: 'system', content: extractSystem(this.o.name) }, { role: 'user', content: user }]);
    const j = JSON.parse(raw.replace(/^```(?:json)?|```$/g, '').trim());
    const pick = (v: unknown) => (Array.isArray(v) ? v.map(String).filter((id) => ids.has(id)) : []); // 只认列表里的 id
    for (const m of (j.memories ?? []) as (MemoryInput & { confidence?: number })[]) {
      if (typeof m?.text !== 'string' || (m.confidence ?? 1) < 0.6) continue;
      const about = (m as { about?: string }).about;
      const r = this.memory.add({ text: m.text, kind: m.kind === 'fact' ? 'fact' : 'event', key: m.key || undefined, about: about === 'self' || about === 'us' ? about : undefined, who: m.who, importance: m.importance, emotion: m.emotion, tags: Array.isArray(m.tags) ? m.tags.map(String) : [], supersedes: pick(m.supersedes) });
      if (r) this.o.log?.(`[memory] ${r.mode}：${r.item.text}`);
    }
    const gone = this.memory.retract(pick(j.retract));
    if (gone) this.o.log?.(`[memory] 判断说错了，收起 ${gone} 条`);
    const e = j.emotion;
    if (e && typeof e === 'object') {
      const dims: Partial<Record<Dim, number>> = {};
      for (const d of DIMS) if (typeof e[d] === 'number') dims[d] = e[d];
      const delta: EmotionDelta = { mood: typeof e.mood === 'number' ? e.mood : 0, dims, reason: typeof e.reason === 'string' ? e.reason : undefined, confidence: typeof e.confidence === 'number' ? e.confidence : 100 };
      this.emotion.apply(delta);
      this.o.log?.(`[emotion] mood ${this.emotion.state.mood} ${JSON.stringify(dims)}`);
    }
  }
}

const hhmm = (t: number) => { const d = new Date(t); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };

/** 本地日期键 YYYY-MM-DD */
export const dayKey = (t: number) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

/** 本地日期（YYYY-MM-DD）往前推几个月 / 几年的同一天；那个月没有这一天（31 号、2 月 29）就没有 */
function monthsAgo(t: number, n: number): string | undefined {
  const d = new Date(t), b = new Date(d.getFullYear(), d.getMonth() - n, d.getDate());
  return b.getDate() === d.getDate() ? dayKey(b.getTime()) : undefined;
}
const yearsAgo = (t: number, n: number) => monthsAgo(t, 12 * n);

/** 今天是不是值得一提的日子：认识第 7 / 30 / 52 / 99 / 100 / 每满一百天，或者认识满一年、几年那天 */
export function milestone(firstMetAt: number, t: number): string | undefined {
  const a = new Date(firstMetAt); a.setHours(0, 0, 0, 0);
  const b = new Date(t); b.setHours(0, 0, 0, 0);
  const n = Math.round((b.getTime() - a.getTime()) / 86_400_000) + 1;
  if (n <= 1) return undefined;
  const years = b.getFullYear() - a.getFullYear();
  if (years >= 1 && b.getMonth() === a.getMonth() && b.getDate() === a.getDate()) return `你们认识满 ${years} 年的日子（第 ${n} 天）`;
  if ([7, 30, 52, 99].includes(n) || n % 100 === 0) return `你们认识的第 ${n} 天`;
  return undefined;
}

/** “2026-11-3”“11月3日”“11.3” → YYYY-MM-DD（没写年份按今年；比今天晚就算去年） */
function normDay(q: string): string | undefined {
  let m = /(\d{4})\D(\d{1,2})\D(\d{1,2})/.exec(q);
  let y: number, mo: number, d: number;
  if (m) { y = +m[1]; mo = +m[2]; d = +m[3]; }
  else {
    m = /(\d{1,2})\s*[月./-]\s*(\d{1,2})/.exec(q);
    if (!m) return undefined;
    const now = new Date(); y = now.getFullYear(); mo = +m[1]; d = +m[2];
    if (new Date(y, mo - 1, d) > now) y--;
  }
  const at = new Date(y, mo - 1, d);
  return at.getMonth() === mo - 1 ? dayKey(at.getTime()) : undefined;
}

/** 日记日期的说法：昨天 / 前天 / 11月3日（周二） */
function diaryDate(day: string, now: number): string {
  const [y, mo, d] = day.split('-').map(Number);
  const at = new Date(y, mo - 1, d), today = new Date(now); today.setHours(0, 0, 0, 0);
  const diff = Math.round((today.getTime() - at.getTime()) / 86_400_000);
  if (diff === 1) return '昨天';
  if (diff === 2) return '前天';
  return `${mo}月${d}日（${WEEK[at.getDay()]}）`;
}

export const PROACTIVE_PROMPT =
  '【内部触发，不是用户说的话】你想主动跟用户说句话。参考背景里的时间、你记得的事和你此刻的心情，像朋友随口一句，一到两句，自然开口：' +
  '可以接上他最近的事、关心一下状态、或者只是打个招呼。不要自我介绍，不要问“有什么可以帮你”，不要连问。' +
  '如果觉得现在不适合打扰，只回复“[沉默]”。';
