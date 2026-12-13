/**
 * 表情：用现有表情图的局部（眼睛、嘴）拼出来，再加漫画符号和小动作，补出素材里没有的情绪。
 * 主进程（解析回复里的表情标签、按心情定底色）与渲染进程（画出来）共用，不依赖运行时 API。
 */

/** 眼睛：正常 / 闭眼笑（“闭眼”格）/ 看向一边（“思考”格）/ 单眼眨（只闭右眼） */
export type Eyes = 'open' | 'smile' | 'aside' | 'wink';
/** 嘴：底图的微笑 / 张嘴笑（“张嘴”格）/ 圆口（“圆口”格）/ 不笑的平嘴（“思考”格） */
export type Mouth = 'rest' | 'open' | 'o' | 'flat';
/** 漫画符号 */
export type Mark = 'blush' | 'sweat' | 'anger' | 'tear' | 'sparkle' | 'question' | 'exclaim' | 'notes' | 'heart' | 'gloom';
/** 表情出现时做一次的小动作 */
export type Motion = 'none' | 'bounce' | 'shake' | 'droop' | 'tilt' | 'nod';

export interface ExpressionSpec { eyes: Eyes; mouth: Mouth; marks: Mark[]; motion: Motion }

export const EXPRESSIONS = {
  平静: { eyes: 'open', mouth: 'rest', marks: [], motion: 'none' },
  开心: { eyes: 'smile', mouth: 'rest', marks: ['blush'], motion: 'bounce' },
  大笑: { eyes: 'smile', mouth: 'open', marks: ['sparkle'], motion: 'bounce' },
  害羞: { eyes: 'aside', mouth: 'rest', marks: ['blush'], motion: 'tilt' },
  惊讶: { eyes: 'open', mouth: 'o', marks: ['exclaim'], motion: 'nod' },
  思考: { eyes: 'aside', mouth: 'flat', marks: [], motion: 'tilt' },
  疑惑: { eyes: 'aside', mouth: 'o', marks: ['question'], motion: 'tilt' },
  担心: { eyes: 'open', mouth: 'flat', marks: ['sweat'], motion: 'droop' },
  难过: { eyes: 'aside', mouth: 'flat', marks: ['tear', 'gloom'], motion: 'droop' },
  生气: { eyes: 'open', mouth: 'flat', marks: ['anger'], motion: 'shake' },
  调皮: { eyes: 'wink', mouth: 'open', marks: ['sparkle'], motion: 'tilt' },
  心动: { eyes: 'smile', mouth: 'rest', marks: ['blush', 'heart'], motion: 'bounce' },
  尴尬: { eyes: 'aside', mouth: 'flat', marks: ['sweat', 'blush'], motion: 'nod' },
  哼歌: { eyes: 'smile', mouth: 'rest', marks: ['notes'], motion: 'tilt' },
} satisfies Record<string, ExpressionSpec>;

export type ExpressionId = keyof typeof EXPRESSIONS;
export const EXPRESSION_IDS = Object.keys(EXPRESSIONS) as ExpressionId[];
export const isExpression = (s: string): s is ExpressionId => s in EXPRESSIONS;

/** 别名：模型偶尔不用规定的词 */
const ALIASES: Record<string, ExpressionId> = { 微笑: '平静', 高兴: '开心', 笑: '开心', 哈哈: '大笑', 羞: '害羞', 吃惊: '惊讶', 疑问: '疑惑', 伤心: '难过', 委屈: '难过', 愤怒: '生气', 鬼脸: '调皮', 俏皮: '调皮', 喜欢: '心动', 唱歌: '哼歌' };
export const toExpression = (s: string): ExpressionId | undefined => (isExpression(s) ? s : ALIASES[s]);

/**
 * 每种表情默认的说话语气（豆包 TTS 2.0 的语音指令）：模型只写了〔表情〕没写语气时用。平静不加指令，用音色本来的样子。
 * 写成说话方式，不写动作；别太夸张，同一个人换了心情说话的样子。
 */
export const EXPRESSION_TONES: Partial<Record<ExpressionId, string>> = {
  开心: '带着笑意，语气轻快',
  大笑: '笑着说，开心得收不住，语速快一点',
  害羞: '有点不好意思，声音放轻一点',
  惊讶: '有点吃惊，语调上扬',
  思考: '边想边说，语速慢一点，有点犹豫',
  疑惑: '有点疑惑，带着问的语气',
  担心: '有点担心，语气放软、慢一点',
  难过: '有点难过，声音低一点、慢一点',
  生气: '有点生气，语气重一点，但不凶',
  调皮: '调皮地逗对方，带点坏笑',
  心动: '温柔、甜一点，像在撒娇',
  尴尬: '有点尴尬，干笑着说',
  哼歌: '轻快地像在哼着歌说话',
};

/** 一个标签：表情（可能没有）、写明的语气、停顿（毫秒）；或者〔声音:老爷爷〕换一种声音说接下来的话（voice 是模型写的名字） */
export interface SpeechTag { id?: ExpressionId; tone?: string; pauseMs?: number; voice?: string }
export type TagPart = { text: string } | { tag: SpeechTag };

/** 标签对应的语音指令：写了语气就带上表情的情绪（“担心的情绪，轻轻地”），只写了表情用这个表情默认的语气；平静、只是停顿时没有 */
export function toneOf(tag: SpeechTag): string | undefined {
  if (tag.tone) return tag.id && tag.id !== '平静' ? `${tag.id}的情绪，${tag.tone}` : tag.tone;
  return tag.id ? EXPRESSION_TONES[tag.id] : undefined;
}

/** 〔停顿〕这类：停一下再接着说 */
const PAUSES: Record<string, number> = { 停顿: 700, 停一下: 700, 停: 700, 顿: 500, 长停顿: 1500, 沉默: 1500 };
/** 表情和语气之间的分隔：〔害羞｜小声说〕；模型也常写成冒号、逗号 */
const SEP = /[｜|：:，,、]/;

/** 〔声音:老爷爷〕的“声音”：模型也会写成音色、嗓音 */
const VOICE_HEADS = new Set(['声音', '音色', '嗓音', '换声音', '用声音']);

/** 〔老爷爷〕〔老爷爷｜慢悠悠〕：开头直接是能换的声音名字（模型常这么写），也当换声音 */
function voiceTag(inner: string, voices: readonly string[]): SpeechTag | undefined {
  if (!voices.length) return undefined;
  const m = SEP.exec(inner);
  const head = (m ? inner.slice(0, m.index) : inner).trim();
  if (!voices.includes(head)) return undefined;
  const tone = m ? inner.slice(m.index + 1).trim() : '';
  return { voice: head, ...(tone ? { tone } : {}) };
}

function parseTag(inner: string, voices: readonly string[] = []): SpeechTag | undefined {
  if (inner in PAUSES) return { pauseMs: PAUSES[inner] };
  const v = voiceTag(inner, voices);
  if (v) return v;
  const m = SEP.exec(inner);
  if (!m) { const id = toExpression(inner); return id ? { id } : undefined; }
  const head = inner.slice(0, m.index).trim(), tone = inner.slice(m.index + 1).trim();
  if (VOICE_HEADS.has(head)) {
    // 〔声音:反派｜傲慢〕：后面再有说明就当语气，声音只取名字
    const m2 = SEP.exec(tone);
    const voice = (m2 ? tone.slice(0, m2.index) : tone).trim(), extra = m2 ? tone.slice(m2.index + 1).trim() : '';
    return voice ? { voice, ...(extra ? { tone: extra } : {}) } : undefined;
  }
  const id = toExpression(head);
  if (!id && !tone) return undefined;
  return { id, tone: tone || undefined, ...(head in PAUSES ? { pauseMs: PAUSES[head] } : {}) };
}

/**
 * 从流式回复里摘掉〔表情〕〔表情｜语气〕〔停顿〕标签：标签不念、不进字幕，表情交给形象、语气和停顿交给语音合成。
 * 半个标签（“〔开”）先扣住，等闭合再判断；扣了一阵还没闭合就当普通文字放出去。
 */
export class ExpressionTags {
  private pending = '';
  /**
   * voices：能换的声音名字（含角色自己的名字，用来换回来）。有了它，〔老爷爷〕和模型常写的圆括号（老爷爷｜慢悠悠）也认成换声音；
   * 圆括号里开头不是这些名字的照常当普通文字
   */
  constructor(private voices: readonly string[] = []) {}

  /** 圆括号开了头还没闭合：里面的字还可能是某个声音的名字，就先扣住 */
  private mayBeVoice(open: string) {
    const head = open.slice(1).split(SEP)[0];
    return this.voices.some((v) => v.startsWith(head) || head.startsWith(v));
  }

  /** 方括号开了头还没闭合：里面的字还可能是表情、停顿或声音名（[开…），就先扣住 */
  private mayBeTag(open: string) {
    const head = open.slice(1).split(SEP)[0];
    if (!head) return true;
    return [...EXPRESSION_IDS, ...Object.keys(ALIASES), ...Object.keys(PAUSES), ...this.voices].some((v) => v.startsWith(head) || head.startsWith(v));
  }

  /** 按顺序拆成文字和标签（语音要知道标签在哪两句之间） */
  pushParts(delta: string): TagPart[] {
    let s = this.pending + delta;
    const out: TagPart[] = [];
    const text = (t: string) => { if (!t) return; const last = out.at(-1); if (last && 'text' in last) last.text += t; else out.push({ text: t }); };
    this.pending = '';
    for (;;) {
      const i = s.search(this.voices.length ? /[〔（(\[【［]/ : /[〔\[【［]/);
      if (i < 0) { text(s); break; }
      text(s.slice(0, i));
      if (s[i] === '[' || s[i] === '【' || s[i] === '［') {
        // 模型偶尔把〔开心〕写成 [开心]、【开心】、［开心］（南瓜常这样）：里面是表情、停顿、声音名才当标签，别的方括号原样留着；“[沉默]”是主动开口的暗号，不动
        const j = s.slice(i).search(/[\]】］〕]/);
        if (j < 0) {
          const open = s.slice(i);
          if (open.length <= MAX_TAG + 1 && this.mayBeTag(open)) this.pending = open; else text(open);
          break;
        }
        const inner = s.slice(i + 1, i + j).trim();
        const tag = inner !== '沉默' && inner.length <= MAX_TAG ? parseTag(inner, this.voices) : undefined;
        if (tag && (tag.id || tag.pauseMs || tag.voice)) out.push({ tag }); else text(s.slice(i, i + j + 1));
        s = s.slice(i + j + 1);
        continue;
      }
      if (s[i] !== '〔') {
        // （老爷爷｜慢悠悠）：只有开头是声音名字才当标签，别的圆括号原样留着
        const j = s.slice(i).search(/[）)]/);
        if (j < 0) {
          const open = s.slice(i);
          if (open.length <= MAX_TAG + 1 && this.mayBeVoice(open)) this.pending = open; else text(open);
          break;
        }
        const tag = voiceTag(s.slice(i + 1, i + j).trim(), this.voices);
        if (tag) out.push({ tag }); else text(s.slice(i, i + j + 1));
        s = s.slice(i + j + 1);
        continue;
      }
      // 收尾的括号模型偶尔写错（〔平静］、〔开心]），一样认：不然整个标签会被念出来、进字幕
      const k = s.slice(i).search(/[〕］\]】]/);
      const j = k < 0 ? -1 : i + k;
      if (j < 0) {
        const open = s.slice(i);
        if (open.length > MAX_TAG + 1) text(open); else this.pending = open;
        break;
      }
      const inner = s.slice(i + 1, j).trim();
      const tag = inner.length <= (SEP.test(inner) ? MAX_TAG : 6) ? parseTag(inner, this.voices) : undefined;
      if (tag) out.push({ tag });
      else if (inner.length > MAX_TAG) text(s.slice(i, j + 1)); // 太长又认不出，是普通文字里的括号（系统标注这类）
      // 其余认不出的（〔轻轻蹭了你一下〕这种动作、神态）：不念、不进字幕
      s = s.slice(j + 1);
    }
    return out;
  }
  push(delta: string): { text: string; tags: ExpressionId[] } {
    const parts = this.pushParts(delta);
    return { text: parts.map((p) => ('text' in p ? p.text : '')).join(''), tags: parts.flatMap((p) => ('tag' in p && p.tag.id ? [p.tag.id] : [])) };
  }
  /** 回复结束：扣住的半个标签当普通文字 */
  flush(): string { const t = this.pending; this.pending = ''; return t; }
}
/** 带语气的标签最长多少字（〔害羞｜有点不好意思，声音放轻一点〕） */
const MAX_TAG = 30;

/** 心情底色（陪伴层的情绪维度，0..1；mood 0..100，基线 70）：只用安静的表情，不带动作 */
export function moodExpression(dims: Partial<Record<'开心' | '亲近' | '心疼' | '担心' | '低落', number>>, mood: number): ExpressionId {
  const v = (k: keyof typeof dims) => dims[k] ?? 0;
  const top = (['低落', '担心', '心疼', '开心', '亲近'] as const).map((k) => ({ k, v: v(k) })).sort((a, b) => b.v - a.v)[0];
  if (top.v >= 0.35) return ({ 低落: '难过', 担心: '担心', 心疼: '担心', 开心: '开心', 亲近: '心动' } as const)[top.k];
  if (mood < 45) return '难过';
  return '平静';
}

/**
 * 给模型的说明（放进人设）。expressions：表情开着（标签会让形象做表情）；tone：语气开着（标签里的语气会用来说话）。style 是角色自己的表情风格
 */
export function expressionGuide(style = '', opts: { expressions?: boolean; tone?: boolean } = { expressions: true, tone: true }) {
  const { expressions = true, tone = true } = opts;
  if (!expressions && !tone) return '';
  const what = expressions && tone ? '只会让你的形象做出这个表情、用这种情绪的声音说话' : expressions ? '只会让你的形象做出这个表情' : '只会让你用这种情绪的声音说话';
  let s = `表情：每次回复最开头加一个表情标签，写成〔开心〕这样，从这些里选：${EXPRESSION_IDS.join('、')}。标签不会被念出来，${what}；` +
    '按你这句话真实的情绪选，平常就用〔平静〕，别每句都很夸张。';
  if (expressions) s += '用户让你做表情（“笑一个”“做个鬼脸”“生气给我看看”）就用对应的标签，再配一句话。';
  if (tone) s += '\n说话的语气和节奏：像真人说话，不用一口气说完，可以分成一两小段，情绪变了就在新的一段前再加一个标签。' +
    '想要特别的语气就写成〔表情｜语气〕，比如〔害羞｜小声，有点不好意思〕〔担心｜轻轻地、慢一点〕〔调皮｜憋着笑〕；语气写说话的样子，不写动作，十个字以内。' +
    '想停一下（卖个关子、心里一软、话到嘴边犹豫了）就加〔停顿〕，比如“其实吧……〔停顿〕我也有点想你。”。大部分时候一句话一个标签就够了，别为了花样硬换。';
  return s + (expressions ? style : '');
}

/** 念出来会很怪的符号：Markdown 的 * # `、emoji。流式的每一小段都能直接去掉（“**”被拆成两段也没关系） */
const UNSPOKEN = /[*#`]|\p{Extended_Pictographic}|[\u{FE0F}\u{200D}\u{20E3}]|[\u{1F3FB}-\u{1F3FF}]/gu;
export const stripMarkup = (s: string) => s.replace(UNSPOKEN, '').replace(/^[ \t]*[-•][ \t]+/gm, '');

/** 括号里写的动作、神态（“（笑）”“(摸摸头)”“（轻轻晃了晃身子）”）：只在念的时候去掉；括号里的正常补充（“（1点半）”）保留 */
const ACTION = /[（(]\s*[^（）()\d]{0,12}(笑|摸|蹭|歪|晃|点头|摇头|眨|抱|拍|叹|捂|吐舌|挥|转圈|戳|揉|害羞|脸红|跳|趴|伸|眯|撒娇|嘟嘴|托腮|鞠躬|比心|偷看|凑近|小声|哼)[^（）()]{0,12}[）)]/g;
export const forSpeech = (s: string) => stripMarkup(s).replace(ACTION, '');
