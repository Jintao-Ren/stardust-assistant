import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AssistantState, Entry, ToolCall } from '../../shared/types';
import type { AppConfig } from '../config';
import { characterOf, CHARACTERS, COMPANION_CHARACTER, DEFAULT_CHARACTER, isCompanion, type Character, type CharacterId } from '../../shared/characters';
import { fillCall, findRelation, relationOf, RELATIONS, RELATION_IDS, type RelationSetting } from '../../shared/relations';
import { DshBridge, type TurnEvent } from '../dsh/bridge';
import { LlmBrain, type ChatMessage, DEFAULT_MAX_TOKENS } from '../llm/openai';
import { chatHistory } from '../llm/history';
import { brainOptions, providerName, type Brain, type Provider } from './brains';
import { recallDayTool, recallTool } from '../companion/tool';
import { Companion, characterDir, migrateCompanionDir } from '../companion';
import { openDb, Transcript } from '../store/db';
import { buildProviders, fetchDeepseekBalance } from '../llm/billing';
import { importDshHistory } from '../store/dsh-import';
import { deepseekChat, openaiChat } from '../companion/llm';
import { AudioRing, RATE, SpeakerId, withContext, type Who } from '../speaker';
import { ToolRegistry, type Tool } from '../tools';
import { browserTools, type BrowserControl } from '../tools/browser';
import type { CalendarHelper } from '../calendar/helper';
import { parseMcpName } from '../tools/external';
import { unrequested } from '../tools/intent';
import { ExpressionTags, forSpeech, moodExpression, stripMarkup, toneOf, type SpeechTag } from '../../shared/expressions';
import { wereadTool } from '../tools/weread';
import { speechChunks } from '../reading/text';
import { AsrClient, type AsrContext } from '../volc/asr';
import { TtsClient, type SpeechClient, type SpeechSession } from '../volc/tts';
import { BreezeTtsClient, breezeCharacters } from '../breeze/tts';
import { FallbackTts } from '../breeze/fallback';
import { WakeWord } from '../wake/kws';
import type { AppStatus, LogEntry, MeetingInfo, MicInfo, MicMode, PersonaView, ProviderInfo, WindowMode } from '../../shared/types';
import type { SessionHost, SessionModule } from './host';
import { TaskManager } from './tasks';
import { NEEDS_RESTART, SWITCH_KEYS, SWITCHES, Switches, switchDefaults, type SwitchKey } from './switches';
import { defaultPersonaFor, nameFor, personaFor } from './persona';
import { classifyReply, DISMISS, isEchoOf, isFarewell, isGreeting, isLeaving, takeFlushable } from './utterance';
import { ReadingModule } from './modules/reading';
import { AgendaModule } from './modules/agenda';
import { VoiceprintModule } from './modules/voiceprint';
import { ProactiveModule } from './modules/proactive';
import { SilenceModule } from './modules/silence';
import { SelfModule } from './modules/self';
import { MediaDuckModule } from './modules/media-duck';
import { SystemModule } from './modules/system';
import { AwarenessModule } from './modules/awareness';
import { platform } from '../platform';

export { classifyReply, isEchoOf, isFarewell, isGreeting, isLeaving, takeFlushable } from './utterance';

/** 她自己的窗口（主进程提供）：知道自己现在怎么显示，也能按用户的话切换 */
export interface AppControl {
  status(): AppStatus;
  /** 切换小助手 / 工作台，等新窗口加载完再返回 */
  setMode(mode: WindowMode): Promise<void>;
  /** 全屏（小助手模式下会先切到工作台）/ 退出全屏 */
  setFullscreen(on: boolean): Promise<void>;
}

/** 主进程与渲染进程之间的通道，测试时可以换成假的 */
export interface Link {
  emit(channel: string, data?: unknown): void;
}

export interface SessionOptions {
  /** 把文件移到废纸篓（主进程传入 shell.trashItem） */
  trash?: (path: string) => Promise<void>;
  /** 启动时的角色（名字、人设、唤醒词、音色、记忆）；默认艾薇。之后可用 switchCharacter 热切换 */
  character?: Character;
  /** 唤醒词模型目录（绝对路径）；不给就只能点击/快捷键唤醒 */
  wakeModelDir?: string;
  /** 启动时的麦克风模式 */
  micMode?: MicMode;
  /** dsh 可执行文件，默认 <cwd>/dsh/runtime/node_modules/.bin/dsh（npm run setup:dsh 安装） */
  dshBin?: string;
  /** ivy-bridge 插件入口，默认 <cwd>/dsh/ivy-bridge/index.js */
  bridgePlugin?: string;
  /** DSH_HOME（会话持久化等），默认放在系统临时目录 */
  dshHome?: string;
  /** 聊天记录跨重启保留：每个角色一个固定会话，存在 dshHome 里；不开就每次启动从头聊 */
  persistChat?: boolean;
  /** 声纹模型（绝对路径，npm run setup:speaker 下载）；不给就不启用声纹 */
  speakerModel?: string;
  /** 陪伴层数据目录：声纹、能力开关放在这里，记忆、情绪、关系按角色放在 characters/<id>/；不给就只在内存里 */
  dataDir?: string;
  /** 系统空闲秒数（用户有没有在电脑前）；不给就不会主动开口 */
  idleSeconds?: () => number | undefined;
  /** 外部勿扰（会议、正在播放声音等） */
  quiet?: () => boolean;
  /** 窗口状态与控制；不给就只知道话筒、角色和免打扰 */
  app?: AppControl;
  /** 系统「提醒事项」「日历」（一般是 platform().calendar）；不给就没有日程工具、到点提醒和每日简报 */
  calendar?: CalendarHelper;
  /** 到点提醒与每日简报的检查间隔，默认 20 秒；0 关闭（测试里直接调用） */
  agendaTickMs?: number;
  /** 她自己的浏览器窗口（主进程提供）；不给就没有浏览器工具 */
  browser?: BrowserControl;
  /** 启动时是否开着免打扰（用户用语音改过的以开关存储为准） */
  dnd?: boolean;
  /** 主动开口的检查间隔，默认 30 秒；0 关闭定时检查（测试里直接调用 proactiveNow） */
  proactiveTickMs?: number;
  /** 见面中冷场检查的间隔，默认 1000；0 = 不检查（测试里手动调） */
  silenceTickMs?: number;
  /** 对话时压低 / 暂停正在放的音乐和视频（会真的去动这台电脑上的播放器，主进程才开；测试里不开） */
  duckMedia?: boolean;
  /** 启动时的大脑（brainOptions 里的 id）；不给或无效就用第一个（配置里的 DeepSeek 模型） */
  brain?: string;
}

const BARGE_CONFIRM_MS = 1200; // 检测到可能开口后，等 ASR 出字确认的时间
/** 她开口后这么久之内被打断，算用户刚才没说完（和上一句合并），而不是换了话题 */
const CONTINUE_AFTER_SPEECH_MS = 1800;
const CONFIRM_TIMEOUT_MS = 60_000;
/** 唤醒后如果用户没有接着说话，先应一声 */
const ACKS = ['我在。', '嗯，我在。', '在呢。', '你说。'];
/** 随机挑一句，不和上一次一样 */
const pick = (list: string[], last?: string) => { const l = list.length > 1 ? list.filter((x) => x !== last) : list; return l[Math.floor(Math.random() * l.length)]; };
/** 去掉标点和语气符号后是不是同一句（识别出来的回声标点常常不一样） */
const sameWords = (a: string, b: string) => { const n = (x: string) => x.replace(/[\s，。！？、,.!?~～]/g, ''); return !!n(a) && n(a) === n(b); };
const ACK_DELAY_MS = 600;
const GREET_GRACE_MS = 1500;
/** 确定句之后的缓冲：句子看上去说完了就短等，明显没说完（没有句末标点、以连词/助词结尾）就多等，期间用户继续说就合并成一句 */
const HOLD_DONE_MS = 300;
const HOLD_OPEN_MS = 1400;
/** 很短的一句（“我想……”“那个”）：多等一会儿，多半还有下文 */
const HOLD_SHORT_MS = 700;
const HELD_FALLBACK_MS = 4000;
/** 句末是语气词 / 犹豫（“嗯”“呃”“就是说”）：话没说完 */
const HESITANT = /(嗯+|呃+|额+|唔|那个|这个|就是说|怎么说|我想想|让我想想)[。，,.…]*$/;
const OPEN_ENDING = /[，,、]$|(然后|而且|并且|还有|以及|或者|因为|所以|但是|不过|如果|就是|那个|这个|比如|的|了|吗|呢|和|跟|与|把|被|在|给|让|对|从|到|是|有|要|想|能|会)$/;
/**
 * 话里自报名字（“我是肥肥”“我叫小梅”）：名字是认识的人才算，返回名字；“我不是肥肥”返回 null；没说返回 undefined。
 */
export function claimedName(text: string, known: Set<string>): string | null | undefined {
  for (const n of known) if (text.includes(`我不是${n}`) || text.includes(`我可不是${n}`)) return null;
  for (const [, n] of text.matchAll(/我(?:是|叫|就是)([一-鿿A-Za-z]{1,6})/g)) {
    for (const k of known) if (n.startsWith(k)) return k;
  }
  return undefined;
}

/**
 * 确定句之后再等多久才交给大脑：问句说完就答；犹豫、话说一半多等；很短的一句稍等；陈述句居中。
 * 等得短也不怕抢话：她还没开口时用户接着说，这一轮会被收回、和后半句合并（见 retract）
 */
export function holdMs(text: string): number {
  const t = text.trim();
  if (HESITANT.test(t)) return HOLD_OPEN_MS;
  if (!/[。！？!?.~～]$/.test(t) || OPEN_ENDING.test(t)) return HOLD_OPEN_MS;
  if (/[？?]$/.test(t)) return HOLD_DONE_MS;
  if (t.replace(/[\s，。！？、,.!?~～…]/g, '').length <= 3) return HOLD_SHORT_MS;
  return HOLD_DONE_MS + 150;
}
const FOLLOWUP_MS = 20_000; // 一轮说完后等用户接话的时间
/** 她停止出声后这么久之内，听到和她刚说的话几乎一样的句子，当作回声丢掉 */
const ECHO_TAIL_MS = 3000;
const PROACTIVE_FOLLOWUP_MS = 40_000; // 她主动开口后，给用户更久的时间注意到并回应
/** 一轮对话里工具调用的上限，防止模型陷入反复调用 */
/** 把 [-1, 1] 的浮点样本切成 16 位 PCM 包（每包 n 个样本） */
function pcmChunks(x: Float32Array, n: number): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let i = 0; i < x.length; i += n) {
    const part = x.subarray(i, i + n), i16 = new Int16Array(part.length);
    for (let j = 0; j < part.length; j++) i16[j] = Math.max(-32768, Math.min(32767, Math.round(part[j] * 32768)));
    out.push(new Uint8Array(i16.buffer));
  }
  return out;
}

/** 换语气分段时，两段之间默认停多久（像换了口气） */
const SEGMENT_GAP_MS = 250;
const MAX_TOOL_CALLS = 12;
const SILENT = /[\[【(（]?\s*沉默/;

interface TurnMetrics {
  turn: number;
  t0: number; // ASR 确定句到达
  llmFirst: number;
  ttsFirst: number;
}

/**
 * 对话核心：ASR → LLM（可调用工具）→ TTS 流水线 + 状态机 + 打断 + 操作确认。
 * 状态：idle（未开始对话）→ listening → thinking → acting → speaking → listening …
 * 读书、日程、声纹注册、主动开口是能力模块（./modules），经 SessionHost 接口使用这里的说话、对话开关和一轮对话。
 */
/** 刚打开应用时小雯挥手打招呼 */
/** 手机上发来的一句话：她要知道人不在电脑前、回复是文字、但电脑照样能操作 */
export const PHONE_CONTEXT = '【这句话是他用手机打字发来的】他现在多半不在电脑前（可能在外面，也可能在别的房间），你的回复会以文字显示在他手机上，电脑这边不出声。' +
  '你照样能操作这台电脑：打开应用、放音乐、调音量、开网页、查日程……他让你做就直接做，做完用一两句告诉他结果（他看不到电脑屏幕，屏幕上的东西要用文字说清楚）。' +
  '像发消息那样回，简短自然；不要用 Markdown，不要说“在屏幕上点一下”，要确认的操作他会在手机上点“允许”。';
const GREET_PROMPT = '【内部触发，不是用户说的话】他刚把你打开，你出现在他屏幕上，正挥着手跟他打招呼。参考背景里的时间、你们上次聊天隔了多久、你记得的他的事和你的心情，' +
  '用你们之间的称呼，自然地说一句（最多两句）：像见到他很开心，可以接上他最近的事或问问他现在怎么样。不要自我介绍，不要问“有什么可以帮你”，不要回复[沉默]。';

export class Session {
  state: AssistantState = 'idle';
  /** 对话时间线（工作台显示用） */
  entries: Entry[] = [];
  /** 这个角色的对话存档（落盘，重启后接着看）；没有数据目录时只在内存里 */
  private transcript!: Transcript;
  readonly tools: ToolRegistry;
  /** 能力开关（用户的，跨角色） */
  readonly switches: Switches;
  /** 正在做 / 被打断后还在做的操作（用户的，跨角色） */
  readonly tasks = new TaskManager();
  private active = false;
  /** DSH 大脑；没配 dsh.apiKey 时没有，只用 llm */
  private bridge?: DshBridge;
  /** 当前角色的陪伴层（记忆、心情、关系），换角色时整个换掉 */
  companion: Companion;
  private opts: SessionOptions;
  private asr?: AsrClient;
  private volcTts?: TtsClient;
  private breezeTts?: SpeechClient;
  private turn = 0;
  private running = false;
  private abort?: AbortController;
  private ttsSession?: SpeechSession;
  /**
   * 这一轮还活着的所有 TTS 会话。换语气、换声音会把一段话切成好几个会话排队合成；
   * 本地 Breeze 合成只比实时快一点，打断时前面排着的会话还在出声，必须一起取消（只取消最后一个就停不下来）
   */
  private ttsLive = new Set<SpeechSession>();
  private ttsActive = 0;
  /** 这一轮送去播放的语音字节数（24kHz 16bit 单声道，48000 字节 ≈ 1 秒），用来估计该播多久 */
  private ttsBytes = 0;
  private ttsBytesTurn = -1;
  /** 下一段话的语气（语音指令）和开口前停多久；speak() 开新的 TTS 会话时用掉 */
  private nextTone?: string;
  private nextPauseMs = 0;
  /** 正在说的这一段的语气 */
  private curTone?: string;
  /** 〔声音:名字〕：下一段 / 这一段用哪个声音（没有就是角色本来的声音），每轮回到本来的声音 */
  private nextVoice?: string;
  private curVoice?: string;
  /** 语音都送完了、等界面报“播完”的看门狗：界面的播放器卡住时不能一直“说话中” */
  private playbackWatchdog?: ReturnType<typeof setTimeout>;
  private bargePending = 0;
  private bargeTimer?: ReturnType<typeof setTimeout>;
  private metrics?: TurnMetrics;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private pending?: { id: string; risk: string; resolve: (ok: boolean) => void };
  private speakTurn = true; // 本轮是否朗读回复（文字输入时可以关闭）
  private audible = false; // 渲染进程是否正在出声
  private lastAudibleAt = 0;
  private micMode: MicMode = 'standby';
  private wake?: WakeWord;
  private wakeError?: string;
  private followupTimer?: ReturnType<typeof setTimeout>;
  private lastPartialAt = 0;
  /** 现在这个识别会话是哪一轮开的（上下文是那时候的对话） */
  private asrSince = -1;
  private greetTimer?: ReturnType<typeof setTimeout>;
  /** 已收到但还在等用户是否接着说的确定句 */
  private held?: { text: string; unknown: boolean; name?: string };
  /** 这一轮句首的时间标注（隔了一阵才开口时有）；这一轮被收回、和下一句合并时要接着带上 */
  private turnMark = '';
  private carryMark = '';
  /** 上一句交给大脑的话（语音）：她还没开口 / 刚开口用户就接着说了，收回这一轮，和后半句合成一句重新问 */
  private lastInput?: { text: string; unknown: boolean; name?: string; turn: number };
  /** 这一轮已经动手（调了工具、发起了确认）：不能再收回 */
  private turnActed = false;
  /** 这一轮开始出声的时刻 */
  private speechStartAt = 0;
  private holdTimer?: ReturnType<typeof setTimeout>;
  private followupOverride?: number;
  // 声纹：识别谁在说话（注册流程在 VoiceprintModule）
  private speaker?: SpeakerId;
  private ring = new AudioRing(12);
  private uttStart?: number;
  private lastFinalPos = 0;
  private lastWho?: { who: Who; at: number; id?: string };
  private character: Character;
  private name: string;
  /** 本轮里模型决定换的角色：等这轮道别的话播完再换 */
  private pendingSwitch?: CharacterId;
  /** 真人形象的角色（小雯）等形象连上了再打招呼：start=刚打开应用，switch=刚换上场 */
  private greetPending?: 'start' | 'switch';
  /** 已排队、等播放结束的换角色；被打断（cancelTurn）就作废 */
  private switchJob?: object;
  /** 改了要重启大脑的开关（表情、联网）：等这一轮说完再重启 */
  private pendingRestart = false;
  /** llm 答过的话（当主力或备用）：DSH 的会话里没有，下次轮到 DSH 时作为背景补给它，免得接不上 */
  private dshMissed: string[] = [];
  /** OpenAI 兼容大脑（配置了 llm 才有）：可以当主力，有 DSH 时也是它的备用 */
  private readonly llm?: LlmBrain;
  private brainId: string;
  private playbackWaiters: { turn: number; resolve: () => void }[] = [];
  /** 这一轮用过浏览器工具 */
  private turnBrowser = false;
  /** 这一轮用户说的原话（内部触发的轮次是空串） */
  private turnText = '';
  private ackTurn = -1; // 唤醒应答那一“轮”：很短，期间用户接着说话也要听
  /**
   * 陪伴模式（小雯的窗口开着）：进来之前是哪个助手、话筒什么状态，关窗时换回去。
   * meeting：正在见面（一直在听，不超时下线）；道别之后窗口还开着时没有，点她或叫她再开始
   */
  private companionMode?: { prevCharacter: CharacterId; prevMic: MicMode };
  private meeting?: { since: number; userTurns: number; lastUserAt: number; lastUserText: string };
  /** 她上一次说完（声音播完）的时间：见面中的冷场从这里或他说完算起 */
  private herLastSpokeAt = 0;
  /** 这一轮她调了 end_meeting：说完就结束见面；被打断（cancelTurn）就作废 */
  private farewellPending = false;
  private farewellJob?: object;
  /** 她最近说出口的话（回声判断用） */
  private said: { text: string; at: number }[] = [];
  // 能力模块
  private readonly host: SessionHost;
  private readonly reading: ReadingModule;
  private readonly agenda?: AgendaModule;
  private readonly voiceprint: VoiceprintModule;
  private readonly proactive: ProactiveModule;
  private readonly awareness?: AwarenessModule;
  private readonly modules: SessionModule[];

  constructor(private cfg: AppConfig, private link: Link, opts: SessionOptions = {}) {
    this.opts = opts;
    this.brainId = brainOptions(cfg).find((b) => b.id === opts.brain)?.id ?? brainOptions(cfg)[0].id;
    if (cfg.llm?.apiKey) this.llm = new LlmBrain(cfg.llm, () => this.tools.specs(), (level, text, detail) => this.log(level, text, providerName(cfg, 'llm'), detail));
    this.character = characterOf(opts.character?.id);
    if (isCompanion(this.character)) this.character = CHARACTERS[DEFAULT_CHARACTER]; // 小雯只在陪伴模式里出现（enterCompanion）
    this.name = nameFor(cfg, this.character);
    if (cfg.tts.breeze?.url) {
      const breeze = new BreezeTtsClient(cfg.tts.breeze);
      // 豆包也配了：Breeze 那台机器没开 / 出错时用豆包兜底（艾薇用她在豆包里的音色）
      const volc = !!(cfg.tts.apiKey || (cfg.tts.appId && cfg.tts.accessToken));
      this.breezeTts = volc ? new FallbackTts(breeze, () => this.volc, (level, text) => this.log(level, text, 'Breeze TTS')) : breeze;
    }
    this.switches = new Switches(switchDefaults(cfg, !!opts.dnd), opts.dataDir ? path.join(opts.dataDir, 'switches.json') : undefined);
    this.switches.onChange((key, on) => this.onSwitch(key, on));
    this.micMode = opts.micMode ?? 'standby';
    migrateCompanionDir(opts.dataDir);
    this.companion = this.makeCompanion();
    this.openTranscript();
    if (cfg.speaker?.enabled !== false && opts.speakerModel) {
      try { this.speaker = new SpeakerId({ modelPath: opts.speakerModel, dir: opts.dataDir, thresholds: cfg.speaker }); } catch (e) { console.error('[speaker]', (e as Error).message); }
    }

    this.host = this.makeHost();
    this.reading = new ReadingModule(this.host);
    this.voiceprint = new VoiceprintModule(this.host, this.speaker, (ok, id) => { this.lastWho = ok ? { who: 'owner', at: Date.now(), id } : undefined; });
    const awareness = this.awareness = platform().desktop ? new AwarenessModule(this.host) : undefined;
    this.proactive = new ProactiveModule(this.host, () => !!awareness?.quiet());
    if (opts.calendar?.available) this.agenda = new AgendaModule(this.host, opts.calendar, () => !this.busy && !this.voiceprint.enrolling && (this.state === 'idle' || this.state === 'listening'));
    const media = platform().media;
    const duck = opts.duckMedia && media ? new MediaDuckModule(this.host, media) : undefined;
    const system = new SystemModule(this.host);
    this.modules = [this.agenda, this.reading, this.voiceprint, this.proactive, new SilenceModule(this.host), duck, system, awareness].filter((m): m is NonNullable<typeof m> => !!m);

    const self = new SelfModule(this.host, { characterId: () => this.character.id, selfStatus: () => this.selfStatus(), requestSwitch: (id) => { this.pendingSwitch = id; } });
    this.tools = new ToolRegistry(cfg.tools, opts.trash ?? (async () => { throw new Error('当前环境不支持移到废纸篓'); }), opts.dataDir ? path.join(opts.dataDir, 'tools.json') : undefined);
    for (const t of self.tools()) this.tools.register(t);
    if (opts.browser) for (const t of browserTools(opts.browser)) this.tools.register(t);
    for (const m of this.modules) for (const t of m.tools?.() ?? []) this.tools.register(t);
    if (opts.browser) this.tools.register(wereadTool(opts.browser));
    this.tools.register(recallTool(() => this.companion));
    this.tools.register(recallDayTool(() => this.companion));
    this.tools.register(this.relationTool());
    this.tools.register(this.farewellTool());
    this.tools.setScope(this.character.tools);

    this.bridge = this.makeBridge();
    this.startBridge();
    this.loadWake();
  }

  /** 给能力模块用的对话主干（只暴露模块需要的部分） */
  private makeHost(): SessionHost {
    const s = this;
    return {
      cfg: s.cfg, opts: s.opts, link: s.link, switches: s.switches,
      get companion() { return s.companion; },
      get state() { return s.state; },
      get busy() { return s.busy; },
      get isActive() { return s.active; },
      get turnText() { return s.turnText; },
      get micMode() { return s.micMode; },
      get currentTurn() { return s.turn; },
      meetingTimes: () => s.meeting && {
        since: s.meeting.since, lastUserAt: s.meeting.lastUserAt, lastUserText: s.meeting.lastUserText,
        herLastSpokeAt: s.herLastSpokeAt, hearing: Date.now() - s.lastPartialAt < 1500,
      },
      start: () => s.start(),
      narrate: (text) => s.narrate(text),
      speakLong: (text, caption, entry) => s.speakLong(text, caption, entry),
      afterPlayback: (turn, ms) => s.afterPlayback(turn, ms),
      runInternalTurn: (prompt, extra) => s.runTurn(prompt, true, true, extra),
      setFollowup: (ms) => { s.followupOverride = ms; },
      armFollowup: () => s.armFollowup(),
      upsert: (e) => s.upsert(e),
      reportError: (e) => s.reportError(e),
      stateFile: (name) => (s.opts.dataDir ? path.join(s.opts.dataDir, name) : undefined),
    };
  }

  // ---------- 角色 ----------
  /** 当前角色用哪个语音合成：tts.breeze.characters 里的角色（默认只有艾薇）用 Breeze，其他用豆包；
   *  真人形象的角色（小雯）一直用豆包（Breeze 和口型抢同一张显卡，两边都会卡） */
  private get tts(): SpeechClient {
    if (this.breezeTts && breezeCharacters(this.cfg.tts.breeze!).includes(this.character.id) && !this.character.portrait) return this.breezeTts;
    return this.volc;
  }
  private get volc(): TtsClient { return this.volcTts ??= new TtsClient({ ...this.cfg.tts, voice: this.voiceFor(this.character) }); }
  private voiceFor(c: Character) { return this.cfg.tts.voices?.[c.id] ?? c.voice ?? this.cfg.tts.voice; }

  private makeBridge(): DshBridge | undefined {
    const o = this.opts;
    const dsh = this.cfg.dsh;
    if (!dsh?.apiKey) return undefined;
    return new DshBridge({
      dshBin: o.dshBin ?? path.join(process.cwd(), 'dsh/runtime/node_modules/.bin/dsh'),
      pluginPath: o.bridgePlugin ?? path.join(process.cwd(), 'dsh/ivy-bridge/index.js'),
      home: o.dshHome ?? path.join(tmpdir(), 'ivy-dsh-home'),
      sessionId: o.persistChat ? `ivy-${this.character.id}` : undefined,
      web: this.switches.get('web'),
      apiKey: dsh.apiKey,
      persona: personaFor(this.cfg, this.character, { web: this.switches.get('web'), expressions: this.switches.get('expressions'), tone: this.switches.get('tone'), voices: this.tts.voiceNames?.(), override: this.personaOverride(), relation: this.relation() }),
      model: this.dshModel(),
      effort: dsh.effort,
      maxTokens: dsh.maxTokens ?? DEFAULT_MAX_TOKENS,
      onLog: (e) => this.log(e.level, e.text, 'DSH', e.detail),
    });
  }

  private startBridge() {
    const b = this.bridge;
    if (!b) return;
    this.sendTools();
    b.start().catch((e) => { if (this.bridge === b) this.reportError(e); }); // 预热：第一句话不用等 dsh 启动。还没起来就被换掉了（刚启动就换角色）不算出错
  }

  /** 把（开着的）工具交给 DSH；豆包每次请求现取 */
  private sendTools() { this.bridge?.setTools(this.tools.specs().map((t) => t.function)); }

  // ---------- 能力：工具与功能开关（工作台“能力”里看和改） ----------
  capabilities() {
    return {
      tools: this.tools.info().tools,
      switches: SWITCH_KEYS.map((key) => ({ key, label: SWITCHES[key].label, hint: SWITCHES[key].hint, on: this.switches.get(key) })),
    };
  }

  /** 开关一个工具：马上从两个大脑的工具列表里拿掉 / 加回 */
  setToolEnabled(name: string, on: boolean) {
    if (!this.tools.setEnabled(name, on)) return;
    this.sendTools();
    this.log('info', `${on ? '打开' : '关闭'}了能力：${this.tools.info().tools.find((t) => t.name === name)?.label ?? name}`);
    this.link.emit('capabilities', this.capabilities());
  }

  setSwitch(key: string, on: boolean) {
    if (key in SWITCHES) this.switches.set(key as SwitchKey, on);
  }

  /** 重启大脑（人设或工具变了：换角色、改了表情 / 联网开关）。持久会话会接着上次的记录 */
  private restartBrain() {
    this.bridge?.close();
    this.bridge = this.makeBridge();
    this.startBridge();
  }

  /** 每个角色一份独立的记忆、心情和关系 */
  private makeCompanion() {
    return new Companion({
      dir: characterDir(this.opts.dataDir, this.character.id), name: this.name,
      chat: this.cfg.companion?.enabled === false ? undefined : this.cfg.dsh?.apiKey ? deepseekChat(this.cfg.dsh) : this.cfg.llm?.apiKey ? openaiChat(this.cfg.llm) : undefined,
      log: (m) => console.log(m),
      people: () => (this.speaker?.store.profiles ?? []).map((p) => this.nameOf(p.id)).filter((n): n is string => !!n),
      everyDay: !!this.character.tools,
    });
  }

  private loadWake() {
    this.wake = undefined;
    this.wakeError = undefined;
    if (!this.opts.wakeModelDir || this.cfg.wake?.enabled === false) return;
    try { this.wake = new WakeWord(this.opts.wakeModelDir, this.cfg.wake, this.character); } catch (e) { this.wakeError = (e as Error).message; console.error('[wake]', this.wakeError); }
  }

  get characterId() { return this.character.id; }

  // ---------- 自身状态与开关 ----------
  get doNotDisturb() { return this.switches.get('dnd'); }

  setDnd(on: boolean) { this.switches.set('dnd', on); }

  /** 开关变了：免打扰通知界面；表情、联网要重启大脑（正在说话就等这一轮说完） */
  private onSwitch(key: string, on: boolean) {
    console.log(`[switch] ${SWITCHES[key as keyof typeof SWITCHES].label}：${on ? '开' : '关'}`);
    if (key === 'dnd') this.link.emit('dnd', on);
    if (key === 'voiceprint') this.lastWho = undefined;
    this.log('info', `${SWITCHES[key as SwitchKey].label}：${on ? '开' : '关'}`);
    this.link.emit('capabilities', this.capabilities());
    if (NEEDS_RESTART.has(key as keyof typeof SWITCHES)) {
      if (this.running) this.pendingRestart = true;
      else this.restartBrain();
    }
  }

  /** 她对自己此刻处境的认知（一句话）：每轮放进背景，切换后也用它报告结果 */
  selfStatus(): string {
    const parts: string[] = [`当前角色是${this.name}`];
    const a = this.opts.app?.status();
    if (a?.mode === 'companion') parts.push(this.meeting ? '在陪伴窗口里和他面对面聊天，窗口开着你就一直在听' : '你们刚道别，窗口还开着，他叫你或点你才会再聊');
    else if (a) parts.push(a.mode === 'compact'
      ? (a.docked ? '小助手模式，但被收到了屏幕边缘，只露出一个小标记' : '小助手模式（桌面角落的悬浮小窗）')
      : `工作台模式（大窗口，${a.fullscreen ? '全屏' : '没有全屏'}）`);
    parts.push(this.switches.get('dnd') ? '你自己的免打扰已开启（不主动开口，被叫到才回应；和电脑系统的勿扰无关）' : '你自己的免打扰没开');
    parts.push(`能力开关：${this.switches.describe()}`);
    parts.push(this.micMode === 'off' ? '话筒关着（听不到唤醒词）' : '话筒开着');
    for (const m of this.modules) { const s = m.status?.(); if (s) parts.push(s); }
    const b = this.opts.browser?.status();
    if (b?.open) parts.push(`你的浏览器窗口开着，在看“${b.title || b.url}”${b.videoPlaying ? '，视频正在播放（暂停、继续、全屏用 browser_video）' : ''}`);
    return parts.join('；');
  }

  private selfContext() {
    // 每个角色的对话记录是持久的，里面可能留着“好，让X来陪你”之类的交接；这里每轮重申身份，免得把历史里别人的话当成自己
    const lines = [`你现在是${this.name}，不是别的角色。对话记录里出现过的其他角色、以及换角色的交接，都已经过去了；用户问你是谁，就答${this.name}。`, `你自己此刻的状态：${this.selfStatus()}。用户问起你现在的模式或状态时以此为准；要切换模式、全屏或你自己的免打扰时调用 set_self_mode，开关其他能力用 set_switch；电脑系统的勿扰（菜单栏月亮）用 system_control 的 focus_on / focus_off。`];
    lines.push(...this.tasks.context());
    const off = this.tools.disabledLabels();
    if (off.length) lines.push(`用户在设置里关掉了这些能力，你现在用不了：${off.join('、')}。用户要你做这些事时，告诉他可以在工作台的“能力”里打开。`);
    for (const m of this.modules) {
      if (this.character.tools && (m === this.awareness || m === this.reading)) continue; // 陪伴型角色不看桌面、不读书
      const c = m.context?.(); if (c) lines.push(c);
    }
    return lines.join('\n');
  }

  /**
   * 换角色：形象、声音、人设、唤醒词、记忆一起换，不重启。
   * 声纹、话筒状态、对话开关、能力开关、进行中的任务保持不变；对话开着时由新角色先打个招呼。返回是否真的换了
   */
  switchCharacter(id: string, greet = true): boolean {
    if (!(id in CHARACTERS) || id === this.character.id) return false;
    if (!!this.companionMode !== isCompanion(CHARACTERS[id as CharacterId])) return false; // 助手们之间换；小雯只在陪伴模式里
    this.cancelTurn();
    for (const m of this.modules) m.onReset?.();
    const c = CHARACTERS[id as CharacterId];
    console.log(`[character] ${this.character.name} → ${c.name}`);
    this.character = c;
    this.name = nameFor(this.cfg, c);
    this.volcTts?.setVoice(this.voiceFor(c));
    this.tts.warm().catch((e) => this.reportError(e));
    this.companion = this.makeCompanion();
    this.tools.setScope(c.tools);
    for (const e of this.entries) this.link.emit('entry-remove', e.id);
    this.openTranscript();
    for (const e of this.entries) this.link.emit('entry', e);
    this.restartBrain();
    this.emitMood();
    this.loadWake();
    this.link.emit('character', { id: c.id, name: this.name });
    this.emitMic();
    // 真人形象要等新形象连上服务再开口（不然声音先出来、口型没跟上），由界面调 avatarReady()
    if (c.portrait) this.greetPending = greet ? 'switch' : undefined;
    else if (greet && this.active) { this.narrate(c.arrive); this.armFollowup(); }
    return true;
  }

  /**
   * 界面上真人形象连上了（或者连不上、只显示照片）：刚打开应用 / 刚换上场的小雯挥手打招呼。
   * 刚打开时让大脑按时间、上次聊天和记得的事说一句；换上场时用固定的一句（马上出声）。
   */
  avatarReady() {
    const why = this.greetPending;
    this.greetPending = undefined;
    if (!why || !this.character.portrait || this.busy || this.state !== 'idle' && this.state !== 'listening') return;
    if (why === 'switch') { this.narrate(this.character.arrive); if (this.active) this.armFollowup(); return; }
    if (!this.meeting && (this.switches.get('dnd') || this.micMode === 'off')) return;
    void this.runTurn(GREET_PROMPT, true, true, this.meeting ? { countProactive: false } : {}).catch((e) => this.reportError(e));
  }

  /** 等这一轮的声音播完（没有声音就立刻返回；默认最多等 10 秒） */
  private afterPlayback(turn: number, timeoutMs = 10_000): Promise<void> {
    if (this.ttsActive === 0 && !this.ttsSession && this.state !== 'speaking') return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(done, timeoutMs);
      const w = { turn, resolve: done };
      function done() { clearTimeout(timer); resolve(); }
      this.playbackWaiters.push(w);
    });
  }

  // ---------- 麦克风模式与唤醒 ----------
  mic(): MicInfo {
    return { mode: this.micMode, active: this.active, wakeWord: this.wake ? (this.cfg.wake?.keywords?.[0]?.split('@')[1] ?? `你好${this.name}`) : undefined, wakeError: this.wakeError };
  }

  private emitMic() { this.link.emit('mic', this.mic()); }

  /** 话筒按钮：关闭 ↔ 待命。关闭时连对话一起结束 */
  setMicMode(mode: MicMode) {
    if (mode === 'off') this.stop();
    this.micMode = mode;
    this.wake?.reset();
    this.emitMic();
    if (mode !== 'off' && this.meeting && !this.active) void this.start(); // 见面中取消静音：接着听，不用再叫她
  }

  toggleMic() { this.setMicMode(this.micMode === 'off' ? 'standby' : 'off'); }

  /** 点击形象 / 快捷键：没在对话就唤醒，正在对话就回到待命 */
  async toggleConversation() {
    if (this.companionMode) { if (!this.meeting) this.meetAgain(); else if (!this.active) this.setMicMode('standby'); return; } // 见面中点她不会让她走
    if (this.active) this.stop();
    else await this.wakeUp();
  }

  /** 唤醒：进入对话（麦克风关着也会先打开） */
  async wakeUp() {
    if (this.companionMode) { if (!this.meeting) this.meetAgain(); return; } // 道别后叫她：再见一次面
    if (this.active) return;
    if (this.micMode === 'off') { this.micMode = 'standby'; }
    this.link.emit('wake');
    const wokeAt = Date.now();
    await this.start();
    // 用户唤醒后没有紧接着说话，就先应一声，让人知道她听见了
    setTimeout(() => {
      if (this.active && this.state === 'listening' && !this.busy && this.lastPartialAt < wokeAt) this.acknowledge();
    }, ACK_DELAY_MS);
  }

  private acknowledge() {
    const turn = ++this.turn;
    this.ackTurn = turn;
    this.speakTurn = true;
    const text = this.ackText();
    this.lastAck = text;
    // 陪伴型角色应声时笑一下（真人形象会放个微笑）
    if (this.character.tools && this.switches.get('expressions')) this.link.emit('expression', { id: '开心' });
    this.link.emit('caption', { role: 'assistant', text });
    this.speak(turn, text);
    this.endSpeech();
  }

  private lastAck = '';
  /**
   * 被叫醒时应的一声。陪伴型角色（小雯）按关系和称呼说，隔了几个小时第一次叫她换成见面的那种；不和上一次重复。
   * 要在 companion.context() 之前取（那时还没更新上次聊天的时间）
   */
  private ackText(): string {
    const rel = this.relation();
    if (!this.character.tools) return pick(ACKS, this.lastAck);
    const r = relationOf(rel?.id), call = rel?.call?.trim() || r.call;
    const gap = Date.now() - (this.companion.meta.lastInteractionAt || 0);
    const pool = gap > 3 * 3_600_000 ? r.hellos : r.acks;
    return fillCall(pick(pool.map((t) => fillCall(t, call)), this.lastAck), call);
  }

  /** 对话里一段时间没人说话，回到待命 */
  private armFollowup() {
    clearTimeout(this.followupTimer);
    if (!this.active || this.meeting) return; // 见面中不会因为安静就下线
    this.followupTimer = setTimeout(() => {
      if (this.active && this.state === 'listening' && !this.busy) this.stop();
    }, this.followupOverride ?? this.cfg.wake?.followupMs ?? FOLLOWUP_MS);
  }

  // ---------- 陪伴模式：见面 ----------
  /**
   * 打开陪伴窗口：先收起助手的对话，换成小雯，开始见面（一直在听）。等窗口里的形象连上（avatarReady）她先开口打招呼
   */
  enterCompanion() {
    if (this.companionMode) return;
    this.stop();
    this.companionMode = { prevCharacter: this.character.id, prevMic: this.micMode };
    this.switchCharacter(COMPANION_CHARACTER, false);
    this.beginMeeting();
    this.greetPending = 'start';
  }

  /** 关掉陪伴窗口：结束见面，换回原来的助手和话筒状态（不打招呼） */
  leaveCompanion() {
    const cm = this.companionMode;
    if (!cm) return;
    this.endMeeting('closed');
    this.companionMode = undefined;
    this.greetPending = undefined;
    this.switchCharacter(cm.prevCharacter, false);
    this.setMicMode(cm.prevMic);
  }

  get inCompanion() { return !!this.companionMode; }

  meetingInfo(): MeetingInfo { return { companion: !!this.companionMode, on: !!this.meeting, since: this.meeting?.since }; }

  /** 开始见面：话筒打开，一直在听 */
  private beginMeeting() {
    this.meeting = { since: Date.now(), userTurns: 0, lastUserAt: 0, lastUserText: '' };
    this.farewellPending = false;
    if (this.micMode === 'off') this.micMode = 'standby';
    void this.start();
    this.link.emit('meeting', this.meetingInfo());
    this.log('info', `和${this.name}见面了`, this.name);
  }

  /** 道别之后窗口还开着，又点了她 / 叫了她：再见一次，她直接开口（形象早就连着） */
  private meetAgain() {
    if (!this.companionMode || this.meeting) return;
    this.beginMeeting();
    void this.runTurn(GREET_PROMPT, true, true, { countProactive: false, context: '（你们刚才道过别，窗口一直开着，他又回来找你了：别当成刚打开，像他没走成 / 又回来了那样接着聊）' }).catch((e) => this.reportError(e));
  }

  /** 关掉陪伴窗口、整个应用要退出了：结束见面，返回“整理今天聊了什么”的那个任务（退出前等它写完） */
  closeCompanion(): Promise<void> { return this.endMeeting('closed'); }

  /** 结束见面（道别 / 关窗）：不再听；见面次数、时长记下来，聊过几句就整理一下今天聊了什么 */
  private endMeeting(why: 'farewell' | 'closed'): Promise<void> {
    const m = this.meeting;
    if (!m) return Promise.resolve();
    this.meeting = undefined;
    this.farewellPending = false;
    this.farewellJob = undefined;
    this.stop();
    const now = Date.now();
    const after = this.companion.afterMeeting(m.since, now, m.userTurns);
    this.link.emit('meeting', this.meetingInfo());
    this.log('info', `这次见面结束了（${why === 'farewell' ? '道别' : '关了窗口'}，${Math.max(1, Math.round((now - m.since) / 60_000))} 分钟，他说了 ${m.userTurns} 句）`, this.name);
    return after;
  }

  /** 她自己道别：用户要走了，说完再见这次见面就结束 */
  private farewellTool(): Tool {
    return {
      name: 'end_meeting',
      description: '结束这次见面。他明确要走了（“我去睡了”“先下了”“拜拜”“明天再聊”）时：先在回复里自然地跟他道别，再调用它；这句话说完你就不再听了，等他下次来找你。他只是说“晚安”却还在接着聊、或者你拿不准时，不要调用。',
      parameters: { type: 'object', properties: {} },
      risk: 'safe',
      title: () => '道别',
      run: async () => {
        if (!this.meeting) return '现在没在见面，不用道别。';
        this.farewellPending = true;
        return '好，这句话说完这次见面就结束。还没道别的话，用一句很短的话道别；不要再调用工具。';
      },
    };
  }

  get isActive() { return this.active; }
  /** 一轮对话还没结束（含等待用户确认） */
  get busy() { return this.running || !!this.pending; }

  // ---------- 对话开关 ----------
  async start() {
    if (this.active) return;
    this.active = true;
    this.setState('listening');
    this.emitMic();
    this.emitMood(); // 被叫醒时按此刻的心情摆好表情（心情会随时间回落）
    for (const m of this.modules) m.onConversationStart?.();
    this.armFollowup();
    this.tts.warm().catch((e) => this.reportError(e));
    await this.connectAsr();
  }

  stop() {
    if (!this.active) return;
    this.active = false;
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.followupTimer);
    clearTimeout(this.holdTimer);
    this.held = undefined;
    this.voiceprint.onReset();
    this.followupOverride = undefined;
    this.cancelTurn();
    this.asr?.stop();
    this.asr = undefined;
    this.wake?.reset();
    this.setState('idle');
    for (const m of this.modules) m.onConversationEnd?.();
    this.link.emit('sleep');
    this.emitMic();
  }

  /**
   * 用文字输入。如果正在等用户确认，“可以/不要”会当作确认回答。
   * via='phone'：手机网页上发来的——人不在电脑前，回复只显示在手机上、电脑不出声；她知道这一点，照样能操作电脑
   */
  say(text: string, speak = true, via?: 'phone') {
    if (!text.trim()) return Promise.resolve();
    if (via === 'phone') speak = false;
    if (this.pending) {
      const v = classifyReply(text);
      // 要点“允许”的危险操作，手机上打字不算（手机上有按钮，点了走 confirmReply）；也不能当成新的一句话，那样会把这次确认取消掉
      if (v === 'yes' && via === 'phone' && this.pending.risk === 'danger') {
        this.upsert({ id: `u${Date.now()}`, kind: 'user', text, at: Date.now(), via });
        this.upsert({ id: `a${Date.now()}`, kind: 'assistant', text: '这个操作要点一下上面的“允许”按钮才算数哦。', at: Date.now() });
        return Promise.resolve();
      }
      if (v) {
        this.upsert({ id: `u${Date.now()}`, kind: 'user', text, at: Date.now(), ...(via ? { via } : {}) });
        this.pending.resolve(v === 'yes');
        return Promise.resolve();
      }
    }
    const who = this.claimSpeaker(text); // 打字也认自报的名字
    return this.runTurn(text, speak, false, { ...(who ? { speaker: who.name, claimed: who.claimed } : {}), ...(via ? { via, context: PHONE_CONTEXT } : {}) });
  }

  snapshot() { return this.entries; }

  /** 用户给当前角色改过的人设（存在这个角色自己的库里）；没改过是 undefined */
  private personaOverride(): string | undefined {
    const dir = characterDir(this.opts.dataDir, this.character.id);
    return dir ? openDb(dir).getJson<string>('persona') : undefined;
  }

  personaView(): PersonaView {
    const rel = this.relation();
    const defaultText = defaultPersonaFor(this.cfg, this.character, rel), custom = this.personaOverride();
    return {
      id: this.character.id, name: this.name, text: custom ?? defaultText, customized: custom !== undefined, defaultText,
      relation: this.character.tools ? { id: relationOf(rel?.id).id, call: rel?.call ?? '', options: RELATION_IDS.map((id) => ({ id, label: RELATIONS[id].label })) } : undefined,
    };
  }

  /** 陪伴型角色和用户的关系（存在这个角色自己的库里）；别的角色没有 */
  private relation(): RelationSetting | undefined {
    if (!this.character.tools) return undefined;
    const dir = characterDir(this.opts.dataDir, this.character.id);
    return (dir ? openDb(dir).getJson<RelationSetting>('relation') : undefined) ?? this.memRelation;
  }
  /** 没有数据目录（测试）时只记在内存里 */
  private memRelation?: RelationSetting;

  /** 改关系 / 称呼（设置页或她自己的 set_relation）：人设跟着变，大脑重启后生效（正说着话就等这一句说完） */
  setRelation(r: { id?: string; call?: string }): string | undefined {
    if (!this.character.tools) return undefined;
    const cur = this.relation();
    const next: RelationSetting = { id: relationOf(r.id ?? cur?.id).id, call: (r.call ?? cur?.call ?? '').trim().slice(0, 12) || undefined };
    if (next.id === relationOf(cur?.id).id && (next.call ?? '') === (cur?.call ?? '')) return undefined;
    const dir = characterDir(this.opts.dataDir, this.character.id);
    if (dir) openDb(dir).setJson('relation', next); else this.memRelation = next;
    if (this.running) this.pendingRestart = true; else this.restartBrain();
    const text = `${this.name}现在是你的${RELATIONS[next.id].label}${next.call ? `，叫你“${next.call}”` : ''}`;
    this.log('info', text, this.name);
    return text;
  }

  /** 让她自己记下关系和称呼（“做我女朋友吧”“以后叫我宝宝”） */
  private relationTool(): Tool {
    const labels = RELATION_IDS.map((id) => RELATIONS[id].label).join('、');
    return {
      name: 'set_relation',
      description: `改你和用户的关系或你对他的称呼，会一直记住。用户明确说想让你当他的${labels}，或者让你以后叫他什么（“叫我哥哥”“以后叫我宝宝”）时用；只改他说到的那项。`,
      parameters: {
        type: 'object',
        properties: { relation: { type: 'string', description: `关系：${labels}` }, call: { type: 'string', description: '你以后怎么叫他（几个字）' } },
      },
      risk: 'safe',
      title: (a) => [a.relation ? `当${a.relation}` : '', a.call ? `叫他${a.call}` : ''].filter(Boolean).join('，') || '关系',
      run: async (a) => {
        const rel = a.relation ? findRelation(String(a.relation)) : undefined;
        if (a.relation && !rel) return `没有“${a.relation}”这种关系，可以是：${labels}。`;
        const done = this.setRelation({ id: rel?.id, call: typeof a.call === 'string' ? a.call : undefined });
        return done ? `记好了：${done}。这句话说完就按新的关系相处，现在自然地回应他一句。` : '本来就是这样，不用改。';
      },
    };
  }

  /** 改人设：和默认一样或传 null 就是恢复默认。大脑重启后生效（正说着话就等这一句说完），对话记录接着用 */
  setPersona(text: string | null) {
    const dir = characterDir(this.opts.dataDir, this.character.id);
    if (!dir) return;
    const db = openDb(dir), t = text?.trim();
    if (!t || t === defaultPersonaFor(this.cfg, this.character).trim()) db.run('DELETE FROM kv WHERE key = ?', 'persona');
    else db.setJson('persona', t);
    if (this.running) this.pendingRestart = true; else this.restartBrain();
    this.log('info', t ? `${this.name}的人设已改（${t.length} 字）` : `${this.name}的人设恢复默认`, '艾薇');
  }

  memoryView() { return this.companion.view(this.name); }

  forgetMemory(id: string) { this.companion.memory.remove(id); }

  editMemory(id: string, patch: { text?: string; pinned?: boolean }) { this.companion.memory.edit(id, patch); }

  restoreMemory(id: string) { this.companion.memory.restore(id); }

  /** 打开当前角色的对话存档，把最近的对话读回来 */
  private openTranscript() {
    const dir = characterDir(this.opts.dataDir, this.character.id);
    const db = openDb(dir);
    if (dir && this.opts.persistChat) { try { importDshHistory(db, this.opts.dshHome, this.character.id); } catch (e) { console.error('[transcript]', (e as Error).message); } }
    this.transcript = new Transcript(db);
    this.entries = dir ? this.transcript.load() : [];
  }

  private upsert(e: Entry) {
    const i = this.entries.findIndex((x) => x.id === e.id);
    if (i >= 0) this.entries[i] = e; else this.entries.push(e);
    if (this.entries.length > 400) this.entries.splice(0, this.entries.length - 400);
    try { this.transcript.put(e); } catch (err) { console.error('[transcript]', (err as Error).message); }
    this.link.emit('entry', e);
  }

  private removeEntry(id: string) {
    this.entries = this.entries.filter((x) => x.id !== id);
    try { this.transcript.remove(id); } catch { /* 存档失败不影响对话 */ }
    this.link.emit('entry-remove', id);
  }

  /** 没有任务时的静止状态：对话开着是聆听，没开是待机 */
  private restState(): AssistantState { return this.active ? 'listening' : 'idle'; }

  /**
   * 开一个识别会话（替换掉旧的）。带上识别上下文：热词（角色名、认得的人、记忆里的昵称）和最近几句对话，
   * 同音字、人名认得准（实测“澈”不再认成“撤”、“兰小欢”不再是“蓝小欢”，不增加延迟；scripts/asr-probe.ts）。
   * 上下文只在会话开头给一次，所以她每说完一段、用户没在说话时换一个新会话（refreshAsr）。
   */
  private async connectAsr() {
    const old = this.asr;
    const asr = new AsrClient(this.cfg.asr, this.cfg.audio?.endWindowMs, {
      context: this.asrContext(),
      extra: this.cfg.audio?.secondPass ? { enable_nonstream: true } : undefined,
    });
    this.asr = asr;
    this.asrSince = this.turn;
    old?.stop();
    asr.on('partial', (t) => this.onPartial(t));
    asr.on('utterance', (t) => this.onUtterance(t));
    asr.on('error', (e) => {
      // 服务端结束了这个会话（比如一阵没收到声音就超时 45000081）：连接不一定会断，不重连的话后面说什么都听不到了
      const ended = /ASR 错误/.test(e.message);
      if (ended && /45000081/.test(e.message)) this.log('debug', '识别会话一阵没收到声音被服务端结束了，重新连上');
      else this.reportError(e);
      if (ended && this.active && this.asr === asr) { clearTimeout(this.reconnectTimer); this.reconnectTimer = setTimeout(() => { if (this.active && this.asr === asr) void this.connectAsr().catch((err) => this.reportError(err)); }, 300); }
    });
    asr.on('close', () => {
      if (this.active && this.asr === asr) this.reconnectTimer = setTimeout(() => this.connectAsr().catch((e) => this.reportError(e)), 500);
    });
    try {
      const started = asr.start();
      // 换会话：把最近 1 秒的声音补给新会话。用户可能刚开口、旧会话还没来得及出中间结果，这半个字不能丢
      if (old) for (const pcm of pcmChunks(this.ring.last(1), 3200)) asr.sendAudio(pcm);
      await started;
    } catch (e) {
      this.reportError(e as Error);
      if (this.active) this.reconnectTimer = setTimeout(() => this.connectAsr().catch(() => {}), 2000);
    }
  }

  /** 识别上下文：热词和最近的对话（新的在前） */
  private asrContext(): AsrContext {
    const names = Object.values(CHARACTERS).map((c) => c.name);
    const people = (this.speaker?.store.profiles ?? []).map((p) => this.nameOf(p.id)).filter((n): n is string => !!n);
    const hotwords = [this.name, ...names, ...people, ...this.companion.hotwords()];
    const dialog = this.entries
      .filter((e) => (e.kind === 'user' || e.kind === 'assistant') && !e.partial && e.text?.trim())
      .slice(-8).reverse()
      .map((e) => `${e.kind === 'user' ? '用户' : this.name}：${(e.text ?? '').replace(/〔[^〕]*〕/g, '').trim()}`);
    return { hotwords, dialog };
  }

  /**
   * 她说完了、用户还没开口：换一个带着最新对话的识别会话。正在说话（有中间结果、有扣住的半句）时不换，免得把半句话切断。
   * 新会话连上之前的声音会先排队，不会丢。
   */
  private refreshAsr() {
    if (!this.active || !this.asr || this.asrSince === this.turn || this.held || this.uttStart !== undefined) return;
    if (Date.now() - this.lastPartialAt < 1500) return;
    void this.connectAsr();
  }

  // ---------- 来自渲染进程的输入 ----------
  onMicAudio(pcm: Uint8Array) {
    if (this.speaker || this.active) this.ring.push(pcm); // 声纹要截取说话的那段；换识别会话时要补最近一秒
    if (this.active) { this.asr?.sendAudio(pcm); return; }
    // 待命：只在本机检测唤醒词，声音不离开电脑
    if (this.micMode === 'standby' && this.wake?.accept(pcm)) void this.wakeUp(); // 谁说唤醒词都应：声纹只用来认人，不用来拦人
  }

  /** 声纹识别在用：模型在、有人注册了、开关开着。只用来认出是谁、按名字称呼；认不出的人照常聊、照常用工具。关着时不认人（注册的声纹保留） */
  private get speakerOn() { return !!this.speaker?.enrolled && this.switches.get('voiceprint'); }

  /** 渲染进程的能量检测认为用户可能开口了（此时渲染进程已经把播放音量压低） */
  onVad() {
    if (this.state !== 'speaking') return;
    this.bargePending = Date.now();
    clearTimeout(this.bargeTimer);
    this.bargeTimer = setTimeout(() => {
      if (this.bargePending) { this.bargePending = 0; this.link.emit('unduck'); }
    }, BARGE_CONFIRM_MS);
  }

  onPlaybackStarted(turn: number) {
    if (turn === this.turn && !this.speechStartAt) this.speechStartAt = Date.now();
    const m = this.metrics;
    if (!m || m.turn !== turn || !m.llmFirst) return;
    const now = performance.now();
    const text = `确定句→LLM首字 ${Math.round(m.llmFirst - m.t0)}ms · →TTS首包 ${Math.round(m.ttsFirst - m.t0)}ms · →出声 ${Math.round(now - m.t0)}ms`;
    this.link.emit('metrics', text);
    this.log('debug', `开始出声：${text}`);
    this.metrics = undefined; // 一轮只报第一次出声
  }

  onPlaybackState(playing: boolean) {
    this.audible = playing;
    this.lastAudibleAt = Date.now();
  }

  /** 正在出声（或刚停不久）：这段时间麦克风里的识别结果可能是回声 */
  private get echoWindow() {
    return this.state === 'speaking' && this.turn !== this.ackTurn && (this.audible || Date.now() - this.lastAudibleAt < 700);
  }

  onPlaybackDone(turn: number) {
    if (turn !== this.turn || this.ttsActive > 0 || this.ttsSession) return; // 后面还有话要说
    clearTimeout(this.playbackWatchdog);
    const waiters = this.playbackWaiters.filter((w) => w.turn === turn);
    this.playbackWaiters = this.playbackWaiters.filter((w) => w.turn !== turn);
    for (const w of waiters) w.resolve();
    if (this.state === 'speaking') { this.herLastSpokeAt = Date.now(); this.setState(this.running && !this.pending ? 'thinking' : this.restState()); }
    if (this.state === 'listening') this.refreshAsr();
  }

  /** 界面上点了“允许/拒绝” */
  confirmReply(id: string, ok: boolean) {
    if (this.pending?.id === id) this.pending.resolve(ok);
  }

  // ---------- ASR 事件 ----------
  private onPartial(text: string) {
    if (this.state === 'speaking') {
      if (this.bargePending && Date.now() - this.bargePending < BARGE_CONFIRM_MS && text.trim() && !isEchoOf(text, this.recentSaid())) this.interrupt(); // 识别出来的是她自己的声音（回声）不算打断
      return;
    }
    // 她还在想（没出声），用户接着说了：多半是刚才停顿了一下、话还没说完。收回这一轮，等这半句说完合在一起再答
    if (this.state === 'thinking' && text.trim() && !this.echoWindow && this.retractable()) this.retract('还在想的时候');
    if (this.state === 'listening') {
      this.armFollowup(); // 用户还在说，别回待命
      clearTimeout(this.greetTimer);
      // 用户接着说了：等这一句也确定后一起处理；万一这半句迟迟没有确定结果（识别丢了），过一会儿先把扣住的交出去
      if (this.held) this.scheduleHeld(HELD_FALLBACK_MS); else clearTimeout(this.holdTimer);
      if (this.uttStart === undefined) this.uttStart = Math.max(this.ring.pos - Math.round(1.2 * RATE), this.lastFinalPos); // 首个 partial 通常比开口晚 ~0.6 秒
      this.lastPartialAt = Date.now();
      const shown = this.held ? this.held.text + text : text;
      this.link.emit('caption', { role: 'user', text: shown, partial: true });
      this.upsert({ id: 'live', kind: 'user', text: shown, partial: true, at: Date.now() });
    }
  }

  private onUtterance(text: string) {
    const uttStart = this.uttStart, endPos = this.ring.pos;
    this.uttStart = undefined;
    this.lastFinalPos = endPos;
    if (!this.active) return;
    if (this.echoWindow) return; // 播放期间的识别结果多半是回声，未经打断确认不处理
    if (ACKS.includes(text.trim()) || (this.lastAck && sameWords(text, this.lastAck))) return; // 自己那句“我在”的回声
    if (this.lastAudibleAt && Date.now() - this.lastAudibleAt < ECHO_TAIL_MS && text.replace(/[\s，。！？、,.!?~～…]/g, '').length >= 4 && isEchoOf(text, this.recentSaid())) {
      this.log('debug', `丢掉一句回声（和她刚说的话一样）：${text}`);
      return;
    }
    const window = () => this.ring.slice(uttStart ?? endPos - 3 * RATE, endPos);
    if (process.env.E2E_TRACE) console.log(`  [utt] start=${uttStart === undefined ? '无' : ((endPos - uttStart) / RATE).toFixed(2) + 's前'} 文字=${text}`);
    if (this.voiceprint.onUtterance(text, undefined, window)) return; // 正在注册声纹：这句话是跟读

    // 谁在说话（只用来认人、按名字称呼；没开声纹、没人注册时不判）。who：owner=认出了注册过的某个人，other=明确不是任何注册过的人，unsure=拿不准
    let who: Who = 'owner';
    let speakerId: string | undefined;
    if (this.speakerOn && this.speaker) {
      const r = this.speaker.identify(window());
      const v = r.verdict, now = Date.now();
      who = withContext(v, this.lastWho, now);
      speakerId = v.who === 'owner' ? r.profile?.id : who === 'owner' ? this.lastWho?.id : undefined; // 拿不准时沿用上一位
      if (v.who === 'owner') {
        this.lastWho = { who: 'owner', at: now, id: r.profile?.id };
        if (this.speaker.adapt(r.emb, v, r.profile)) console.log(`[speaker] 补入一个新样本（${r.profile?.name}）`);
      } else if (v.who === 'other') this.lastWho = { who: 'other', at: now };
      console.log(`[speaker] ${who}${speakerId ? ` ${this.speaker.store.profiles.find((p) => p.id === speakerId)?.name}` : ''}（${v.who} ${v.score.toFixed(2)}${v.snr !== undefined ? ` · ${v.snr.toFixed(0)}dB` : ''}${v.reason ? ` · ${v.reason}` : ''}）`);
      this.link.emit('speaker', { who, score: v.score });
    }

    if (!this.pending && this.voiceprint.onUtterance(text, who, window, speakerId)) return; // 注册 / 删除声纹的口头指令
    if (!this.pending && !this.meeting && DISMISS.test(text.trim())) { this.removeEntry('live'); this.stop(); return; } // 见面中说“拜拜”交给她自己道别（end_meeting）
    if (!this.pending && isGreeting(text, this.character)) {
      // 只听到“你好，<名字>”：别当成一句话去回答（会自我介绍、抢在用户前面）；等一会儿，没有下文再应一声
      this.removeEntry('live');
      this.link.emit('caption', { role: 'user', text, partial: true });
      clearTimeout(this.greetTimer);
      this.greetTimer = setTimeout(() => { if (this.active && this.state === 'listening' && !this.busy) this.acknowledge(); }, GREET_GRACE_MS);
      this.armFollowup();
      return;
    }
    if (this.pending) {
      const v = classifyReply(text);
      this.link.emit('caption', { role: 'user', text });
      if (v === 'yes' && this.pending.risk === 'danger') { this.remind('这个改动有点大，麻烦在屏幕上点一下“允许”。'); return; } // 危险操作只认按钮（电视里的一句“好”不能批准执行命令）
      if (v) { this.removeEntry('live'); this.upsert({ id: `u${Date.now()}`, kind: 'user', text, at: Date.now() }); return this.pending.resolve(v === 'yes'); }
      // 听不出是同意还是拒绝：当作用户换了话题，取消待确认的操作
    }
    this.holdThenRun(text, who === 'other', this.nameOf(speakerId));
  }

  /** 把确定句先扣一会儿：用户说话常有停顿，ASR 会把一句话切成两半；停顿后接着说的，合并成一句再交给大脑 */
  private holdThenRun(text: string, unknown: boolean, name?: string) {
    const merged = this.held ? { text: this.held.text + text, unknown: this.held.unknown && unknown, name: name ?? this.held.name } : { text, unknown, name };
    this.held = merged;
    this.link.emit('caption', { role: 'user', text: merged.text, partial: true });
    this.upsert({ id: 'live', kind: 'user', text: merged.text, partial: true, at: Date.now() });
    this.scheduleHeld(holdMs(merged.text));
  }

  /** 过 ms 毫秒把扣住的话交给大脑（期间用户接着说就会被推迟） */
  private scheduleHeld(ms: number) {
    clearTimeout(this.holdTimer);
    this.holdTimer = setTimeout(() => {
      const h = this.held;
      this.held = undefined;
      if (!h || !this.active) return;
      this.lastInput = { ...h, turn: this.turn + 1 }; // runTurn 会把 turn 加一
      const who = this.claimSpeaker(h.text, h.name);
      void this.runTurn(h.text, true, false, { speaker: who?.name, claimed: who?.claimed, unknownVoice: h.unknown && !who });
    }, ms);
  }

  /** 声音没认出、但自己说了“我是肥肥”：这段对话接下来都算是他（隔 20 分钟没说话、或者认出了别人的声音就作废） */
  private claimed?: { name: string; at: number };

  private claimSpeaker(text: string, name?: string): { name: string; claimed?: boolean } | undefined {
    const now = Date.now();
    if (name) { if (this.claimed?.name !== name) this.claimed = undefined; return { name }; }
    const known = new Set([...(this.speaker?.store.profiles ?? []).map((p) => this.nameOf(p.id)), ...this.companion.people()].filter((n): n is string => !!n));
    const said = claimedName(text, known);
    if (said === null) this.claimed = undefined; // “我不是肥肥”
    else if (said) this.claimed = { name: said, at: now };
    if (this.claimed && now - this.claimed.at < 20 * 60_000) { this.claimed.at = now; return { name: this.claimed.name, claimed: true }; }
    this.claimed = undefined;
    return undefined;
  }

  // ---------- 一轮对话 ----------
  private interrupt() {
    this.bargePending = 0;
    clearTimeout(this.bargeTimer);
    // 刚开口不久就被打断、也还没动手：算用户刚才没说完，接下来说的和上一句合并
    if (this.retractable() && this.speechStartAt && Date.now() - this.speechStartAt < CONTINUE_AFTER_SPEECH_MS) { this.retract('刚开口时'); this.link.emit('unduck'); return; }
    this.cancelTurn();
    this.link.emit('unduck');
    this.setState(this.restState());
  }

  /** 这一轮还能收回：是用户上一句语音触发的、还没动手 */
  private retractable() { return !!this.lastInput && this.lastInput.turn === this.turn && !this.turnActed && !this.pending; }

  /** 收回这一轮：取消、从时间线上去掉这一轮的回答，把上一句放回“扣住”的位置，等用户把话说完 */
  private retract(when: string) {
    const li = this.lastInput!;
    this.lastInput = undefined;
    this.log('debug', `${when}用户接着说了，收回这一轮，和下一句合并：${li.text}`);
    const turn = this.turn;
    this.cancelTurn();
    for (const e of [...this.entries]) if (e.id === `u${turn}` || e.id.startsWith(`a${turn}.`)) this.removeEntry(e.id);
    this.held = { text: li.text, unknown: li.unknown, name: li.name };
    this.carryMark = this.turnMark;
    clearTimeout(this.holdTimer);
    this.setState('listening');
    this.armFollowup();
  }

  private cancelTurn() {
    this.tasks.interruptAll();
    // 立刻通知大脑取消这一轮：这一轮可能正卡在等工具结果，等它自己收尾再取消，就会误伤用户刚问的新一轮
    if (this.running) this.bridge?.cancel();
    this.pendingSwitch = undefined;
    for (const m of this.modules) m.onCancel?.();
    this.switchJob = undefined;
    this.farewellPending = false;
    this.farewellJob = undefined; // 道别时被打断：他还想说，见面接着来
    this.abort?.abort();
    this.abort = undefined;
    this.pending?.resolve(false);
    for (const s of this.ttsLive) s.cancel();
    this.ttsLive.clear();
    this.ttsSession?.cancel();
    this.ttsSession = undefined;
    this.ttsActive = 0;
    clearTimeout(this.playbackWatchdog);
    this.running = false;
    for (const e of this.entries) {
      if (e.kind === 'tool' && e.tool && (e.tool.status === 'running' || e.tool.status === 'waiting')) this.upsert({ ...e, tool: { ...e.tool, status: 'error', result: '已中止' } });
      if (e.kind === 'assistant' && e.partial) this.upsert({ ...e, partial: false });
    }
    this.link.emit('clear');
    if (this.pendingRestart) { this.pendingRestart = false; this.restartBrain(); }
  }

  /** 说一段话：第一次调用时开一个 TTS 会话，之后的文字都送进同一个会话 */
  private speak(turn: number, text: string, m?: TurnMetrics) {
    if (!text.trim() || !this.speakTurn) return;
    const now = Date.now();
    this.said = [...this.said.filter((x) => now - x.at < 30_000), { text, at: now }];
    if (!this.ttsSession) {
      if (this.ttsBytesTurn !== turn) { this.ttsBytesTurn = turn; this.ttsBytes = 0; }
      // 角色说话的底色（小雯：温柔、带笑意、有起伏）+ 这一段的语气；语气开关关着就都不带
      const style = this.character.voiceStyle;
      const instruction = !this.switches.get('tone') ? undefined : style && this.nextTone ? `${style}；${this.nextTone}` : style ?? this.nextTone;
      const tts = this.tts.newSession({ instruction, voice: this.nextVoice });
      this.curTone = this.nextTone;
      this.curVoice = this.nextVoice;
      let pause = this.nextPauseMs;
      this.nextPauseMs = 0;
      this.ttsSession = tts;
      this.ttsLive.add(tts);
      this.ttsActive++;
      tts.onAudio = (pcm) => {
        if (turn !== this.turn) return;
        // 段与段之间停一下：在这一段的第一包语音前垫一段静音（同一连接上的会话是一个接一个合成的，前一段的语音已经都到了）
        if (pause > 0) { const gap = new Uint8Array(Math.round(pause * 48) & ~1); pause = 0; this.ttsBytes += gap.byteLength; this.link.emit('tts-audio', { turn, pcm: gap }); }
        this.ttsBytes += pcm.byteLength;
        if (m && !m.ttsFirst) m.ttsFirst = performance.now();
        if (this.state === 'thinking' || this.state === 'acting' || this.state === 'listening') this.setState('speaking');
        this.link.emit('tts-audio', { turn, pcm });
      };
      tts.onEnd = () => {
        this.ttsLive.delete(tts);
        if (this.ttsSession === tts) this.ttsSession = undefined;
        if (turn !== this.turn) return;
        this.ttsActive = Math.max(0, this.ttsActive - 1);
        this.link.emit('tts-end', { turn });
        if (this.ttsActive === 0 && !this.ttsSession) this.watchPlayback(turn);
      };
      tts.onError = (e) => {
        this.ttsLive.delete(tts);
        if (this.ttsSession === tts) this.ttsSession = undefined;
        if (turn !== this.turn) return;
        this.ttsActive = Math.max(0, this.ttsActive - 1);
        this.reportError(e);
      };
    }
    this.ttsSession.sendText(text);
  }

  /**
   * 语音都送出去了：按时长等界面报“播完”，再多给几秒；还没报就当界面的播放器卡住了（比如输出设备变了、睡了），
   * 记进日志、让界面重建播放器，并结束这一句，免得一直显示“说话中”、后面的话也听不到
   */
  private watchPlayback(turn: number) {
    clearTimeout(this.playbackWatchdog);
    const secs = this.ttsBytes / 48000;
    this.playbackWatchdog = setTimeout(() => {
      if (turn !== this.turn || this.state !== 'speaking' || this.ttsActive > 0 || this.ttsSession) return;
      this.log('warn', `这一句约 ${secs.toFixed(1)} 秒的语音，界面一直没报播完（${this.audible ? '还在出声' : '没有在出声'}），可能是播放器卡住或输出设备变了；已结束这一句并重建播放器`);
      this.link.emit('audio-reset');
      this.onPlaybackDone(turn);
    }, secs * 1000 + 5000);
  }

  /** 她最近 30 秒里说出口的话 */
  private recentSaid() { const now = Date.now(); return this.said.filter((x) => now - x.at < 30_000).map((x) => x.text).join(''); }

  /** 这一段话说完了（会话收尾，剩余音频照常播放） */
  private endSpeech() {
    this.ttsSession?.finish();
    this.ttsSession = undefined;
  }

  /** 新的一轮 / 一段旁白：语气回到音色本来的样子 */
  private resetTone() { this.nextTone = undefined; this.curTone = undefined; this.nextVoice = undefined; this.curVoice = undefined; this.nextPauseMs = 0; }

  /**
   * 回复里来了一个〔表情｜语气〕或〔停顿〕标签：语气变了或要停一下，就把这一段收尾，下一段用新的语气开一个 TTS 会话（语音指令只在开会话时生效）。
   * flush：把标签前面还没送去合成的文字先送出去。返回是否分了段
   */
  private applyTag(tag: SpeechTag, flush: () => void): boolean {
    if (tag.voice !== undefined) return this.applyVoice(tag.voice, flush);
    const tone = toneOf(tag) ?? (tag.pauseMs && !tag.id ? this.curTone ?? this.nextTone : undefined);
    if (!this.ttsSession) { this.nextTone = tone; if (tag.pauseMs) this.nextPauseMs = Math.max(this.nextPauseMs, tag.pauseMs); return false; } // 还没开口：直接定下第一段的语气
    const toneChanged = this.switches.get('tone') && tone !== this.curTone;
    if (!toneChanged && !tag.pauseMs) return false;
    flush();
    this.endSpeech();
    this.log('debug', `换一段说：${tag.pauseMs ? `停 ${tag.pauseMs}ms，` : ''}语气「${tone ?? '本来的'}」`);
    this.nextTone = tone;
    this.nextPauseMs = tag.pauseMs ?? SEGMENT_GAP_MS;
    return true;
  }

  /** 〔声音:名字〕：换声音就把这一段收尾，下一段用新的声音开一个 TTS 会话。换回角色自己（名字是角色名或认不出）就是本来的声音 */
  private applyVoice(name: string, flush: () => void): boolean {
    const names = this.tts.voiceNames?.() ?? [];
    if (!names.length) return false;
    const voice = name === this.name || name === this.character.name ? undefined : name;
    if (!this.ttsSession && voice !== this.nextVoice) flush(); // 标签前还没送去合成的半句要用原来的声音说
    if (!this.ttsSession) { this.nextVoice = voice; return false; }
    if (voice === this.curVoice) return false;
    flush();
    this.endSpeech();
    this.log('debug', `换一段说：声音「${voice ?? '本来的'}」`);
    this.nextVoice = voice;
    this.nextPauseMs = SEGMENT_GAP_MS;
    return true;
  }

  /** 说一段话（不是对用户问题的回答）：用于注册引导、提示、到点提醒 */
  private narrate(text: string) {
    const turn = ++this.turn;
    this.speakTurn = true;
    this.resetTone();
    this.link.emit('caption', { role: 'assistant', text });
    this.upsert({ id: `n${turn}`, kind: 'assistant', text, at: Date.now() });
    this.speak(turn, text);
    this.endSpeech();
  }

  /** 等确认时插一句提醒：算在正在等确认的这一轮里（narrate 会开新一轮，这一轮之后的回答就被当成过期的丢掉） */
  private remind(text: string) {
    this.upsert({ id: `n${this.turn}.${Date.now()}`, kind: 'assistant', text, at: Date.now() });
    this.speak(this.turn, text);
    this.endSpeech();
  }

  /** 读一大段（朗读）：按句子送去合成；字幕和时间线只记一笔 */
  private speakLong(text: string, caption: string, entry: string): number {
    const turn = ++this.turn;
    this.speakTurn = true;
    this.resetTone();
    this.link.emit('caption', { role: 'assistant', text: caption });
    this.upsert({ id: `r${turn}`, kind: 'assistant', text: entry, at: Date.now() });
    for (const c of speechChunks(text)) this.speak(turn, c);
    this.endSpeech();
    return turn;
  }

  /**
   * 一轮对话。internal：内部触发（主动开口、每日简报），不是用户说的话。
   * extra.context 追加到本轮背景；extra.hold=false 不等“[沉默]”判断，直接说；extra.countProactive=false 不计入主动开口次数
   */
  private async runTurn(userText: string, speak = true, internal = false, extra: { context?: string; hold?: boolean; countProactive?: boolean; speaker?: string; claimed?: boolean; unknownVoice?: boolean; via?: 'phone' } = {}) {
    this.cancelTurn();
    clearTimeout(this.greetTimer);
    if (!internal) this.followupOverride = undefined;
    this.speakTurn = speak;
    const turn = ++this.turn;
    this.resetTone();
    this.turnActed = false;
    this.speechStartAt = 0;
    const ac = new AbortController();
    this.abort = ac;
    this.running = true;
    this.setState('thinking');
    const m: TurnMetrics = { turn, t0: performance.now(), llmFirst: 0, ttsFirst: 0 };
    this.metrics = m;

    if (!internal && this.meeting) { this.meeting.userTurns++; this.meeting.lastUserAt = Date.now(); this.meeting.lastUserText = userText; }
    if (!internal) {
      this.link.emit('caption', { role: 'user', text: userText });
      this.removeEntry('live');
      this.upsert({ id: `u${turn}`, kind: 'user', text: userText, at: Date.now(), ...(extra.speaker ? { who: extra.speaker } : {}), ...(extra.via ? { via: extra.via } : {}) });
    }
    this.link.emit('activity', '');
    this.turnText = internal ? '' : userText;
    this.turnBrowser = false;
    const mark = internal ? '' : this.carryMark || this.companion.gapNote();
    this.turnMark = mark;
    this.carryMark = '';
    const context = `${internal ? this.companion.proactiveContext() : this.companion.context(userText, extra.speaker)}\n${this.selfContext()}${extra.context ? `\n${extra.context}` : ''}${this.whoLine(extra)}`;

    let caption = '';
    let spoken = false;
    let text = ''; // 当前这一段（两次工具调用之间）的文字
    let buf = ''; // 还没送去合成的部分
    let round = 0;
    let toolCalls = 0;
    const closeRound = () => {
      if (text) this.upsert({ id: `a${turn}.${round}`, kind: 'assistant', text, at: Date.now() });
      if (buf.trim()) { this.speak(turn, forSpeech(buf), m); spoken = true; }
      text = ''; buf = ''; round++;
    };
    // 主动开口：先扣住开头几个字，判断是不是“[沉默]”，不是才出声（并打开对话让用户能回应）
    let hold = internal && extra.hold !== false, pre = '';
    const voiceNames = this.tts.voiceNames?.() ?? [];
    const exprTags = new ExpressionTags(voiceNames.length ? [...voiceNames, this.name] : []);
    if (internal && !hold) { this.followupOverride = PROACTIVE_FOLLOWUP_MS; void this.start(); } // 直接开口：同时打开对话，用户能接着回应
    const onDelta = (d: string) => {
      if (!m.llmFirst) m.llmFirst = performance.now();
      text += d;
      buf += d;
      caption += d;
      this.link.emit('caption', { role: 'assistant', text: caption });
      this.upsert({ id: `a${turn}.${round}`, kind: 'assistant', text, partial: true, at: Date.now() });
      const n = takeFlushable(buf);
      if (n > 0) { this.speak(turn, forSpeech(buf.slice(0, n)), m); spoken = true; buf = buf.slice(n); }
    };
    const release = () => {
      hold = false;
      if (SILENT.test(pre)) return false;
      this.followupOverride = PROACTIVE_FOLLOWUP_MS;
      void this.start();
      if (extra.countProactive !== false) this.companion.noteProactive();
      if (pre) onDelta(pre);
      return true;
    };
    /** 动手前：把已经说了的话收成一段。不替她垫“稍等，我来处理”这类固定话（生硬），要不要先说一句交给大模型 */
    const beforeTool = () => {
      if (!m.llmFirst) m.llmFirst = performance.now();
      closeRound();
    };
    try {
      for await (const ev of this.think(mark + userText, ac.signal, context, turn)) {
        if (ac.signal.aborted) return;
        if ('delta' in ev) {
          // 〔表情〕〔表情｜语气〕〔停顿〕标签：表情交给形象，语气和停顿交给语音；都不念、不进字幕
          let stop = false;
          for (const part of exprTags.pushParts(ev.delta)) {
            if ('tag' in part) {
              if (part.tag.id && this.switches.get('expressions')) this.link.emit('expression', { id: part.tag.id });
              if (hold) { if (!pre) this.applyTag(part.tag, () => {}); continue; } // 主动开口还在扣着：只定第一段的语气
              this.applyTag(part.tag, () => { if (buf.trim()) { this.speak(turn, forSpeech(buf), m); spoken = true; } buf = ''; });
              continue;
            }
            const d = stripMarkup(part.text); // Markdown 符号、emoji：不念，字幕里也不要
            if (!d) continue;
            if (hold) { pre += d; if (pre.length < 4) continue; if (!release()) { stop = true; break; } }
            else onDelta(d);
          }
          if (stop) return;
        } else if ('toolCall' in ev) {
          if (hold && !release()) return;
          beforeTool();
          const { id, name, args } = ev.toolCall;
          if (++toolCalls > MAX_TOOL_CALLS) { this.toolResult(id, true, '错误：这一轮工具调用次数已达上限。请停止调用工具，如实告诉用户目前的进展和卡在哪里。'); continue; }
          const result = await this.execTool({ id, type: 'function', function: { name, arguments: JSON.stringify(args ?? {}) } }, turn, ac, m);
          if (ac.signal.aborted) return;
          this.toolResult(id, true, result);
          if (!this.echoWindow) this.setState('thinking');
        } else if ('approval' in ev) {
          if (hold && !release()) return;
          beforeTool();
          const { id, name, args } = ev.approval;
          const r = await this.approveExternal(name, args, turn, ac, m);
          if (ac.signal.aborted) return; // 这一轮被取消了，DSH 那边也已放弃这次调用
          this.bridge?.approvalResult(id, r.allow, r.reason);
        } else {
          this.reportError(new Error(ev.error));
        }
      }
      if (ac.signal.aborted) return;
      const rest = exprTags.flush();
      if (rest) { if (hold) pre += rest; else onDelta(rest); }
      if (hold && !release()) return;
      closeRound();
      this.endSpeech();
      if (!internal && caption.trim()) void this.companion.afterTurn(extra.speaker ? `（${extra.speaker}说${extra.claimed ? '，自己报的名字' : ''}）${userText}` : userText, caption).then(() => this.emitMood()); // 异步整理记忆与心情，不挡对话
      // 浏览器里的视频开始放了：说完这句就回待命，免得把视频里的说话声当成用户在说话
      if (this.turnBrowser && this.opts.browser?.status().videoPlaying && this.active) {
        void this.afterPlayback(turn).then(() => { if (this.turn === turn && this.active && !this.busy) { console.log('[browser] 视频在播放，回到待命'); this.stop(); } });
      }
      for (const mod of this.modules) mod.afterTurn?.(turn);
      if (this.pendingSwitch) {
        const id = this.pendingSwitch, job = {};
        this.pendingSwitch = undefined;
        this.switchJob = job;
        void this.afterPlayback(turn).then(() => { if (this.switchJob === job && this.turn === turn) { this.switchJob = undefined; this.switchCharacter(id); } });
      }
      // 他说要走、她也道了别，但没调 end_meeting（模型说完话常常就不再调工具了）：照样结束这次见面
      if (this.meeting && !internal && !this.farewellPending && isLeaving(userText) && isFarewell(caption)) {
        this.log('debug', `他要走了、她也道别了，说完就结束见面：${caption}`);
        this.farewellPending = true;
      }
      if (this.farewellPending) {
        const job = {};
        this.farewellPending = false;
        this.farewellJob = job;
        void this.afterPlayback(turn, 30_000).then(() => { if (this.farewellJob === job && this.turn === turn) this.endMeeting('farewell'); });
      }
      if (this.pendingRestart) {
        this.pendingRestart = false;
        void this.afterPlayback(turn).then(() => this.restartBrain());
      }
    } catch (e) {
      if (!ac.signal.aborted) {
        this.reportError(e as Error);
        this.ttsSession?.cancel();
        this.ttsSession = undefined;
      }
    } finally {
      if (turn === this.turn && !ac.signal.aborted) {
        this.running = false;
        this.link.emit('activity', '');
        // 没有任何音频在播或待播时，直接回到聆听
        if (this.ttsActive === 0 && !this.ttsSession && this.state !== 'speaking') this.setState(this.restState());
      }
    }
  }

  // ---------- 大脑（模型） ----------
  /** 可选的大脑与当前选择 */
  private balanceCache?: { balance?: NonNullable<ProviderInfo['balance']>; error?: string; checkedAt: number };

  /** 各家供应商的计费方式和余额。DeepSeek 的余额真去查（缓存 1 分钟，force 跳过）；别家没有这样的接口，只给说明和控制台入口 */
  async providers(force = false): Promise<ProviderInfo[]> {
    const c = this.balanceCache, t = Date.now();
    if (force || !c || t - c.checkedAt > 60_000) {
      if (!this.cfg.dsh?.apiKey) this.balanceCache = { checkedAt: t };
      else try { this.balanceCache = { balance: await fetchDeepseekBalance(this.cfg.dsh.apiKey), checkedAt: t }; }
      catch (e) { this.balanceCache = { error: (e as Error).message, checkedAt: t, balance: c?.balance }; this.log('warn', (e as Error).message, '艾薇'); }
    }
    return buildProviders(this.cfg, this.brain.provider, this.balanceCache!);
  }

  brains(): Brain[] { return brainOptions(this.cfg); }
  get brain(): Brain { return this.brains().find((b) => b.id === this.brainId) ?? this.brains()[0]; }
  /** DSH 用的模型：选了 DeepSeek 就是它，选了 llm 时 DSH 当备用，用配置里的默认模型 */
  private dshModel() { return this.brain.provider === 'deepseek' ? this.brain.model : this.cfg.dsh?.model; }

  /** 换大脑：DSH 的模型变了要重启它（正在说话就等这一轮说完） */
  setBrain(id: string) {
    const next = this.brains().find((b) => b.id === id);
    if (!next || id === this.brainId) return;
    const before = this.dshModel();
    this.brainId = id;
    this.link.emit('brain', id);
    this.log('info', `模型切换为 ${next.label}`);
    if (this.dshModel() !== before) { if (this.running) this.pendingRestart = true; else this.restartBrain(); }
  }

  /** 工具结果交回发起调用的那个大脑 */
  private toolResult(id: string, ok: boolean, text: string) {
    if (!this.llm?.toolResult(id, ok, text)) this.bridge?.toolResult(id, ok, text);
  }

  /**
   * 这一轮的大脑：选中的那个先答；还没说出任何东西就出错（服务繁忙、断网、DSH 起不来）时，这一句改由另一个回答。
   * 换线路记进日志；两个都失败才报错。
   */
  private async *think(userText: string, signal: AbortSignal, context: string, turn: number): AsyncGenerator<TurnEvent> {
    const have: Provider[] = [...(this.bridge ? ['deepseek' as const] : []), ...(this.llm ? ['llm' as const] : [])];
    const order = [this.brain.provider, ...have.filter((p) => p !== this.brain.provider)].filter((p) => have.includes(p));
    let first: string | undefined;
    for (const [i, who] of order.entries()) {
      const last = i === order.length - 1;
      const both = (msg: string) => (first ? `${first}；备用的${providerName(this.cfg, who)}也失败了：${msg}` : msg);
      const src = who === 'deepseek' ? this.dshTurn(userText, signal, context) : this.llmTurn(userText, signal, context, turn);
      let produced = false;
      let failure: string | undefined;
      try {
        for await (const ev of src) {
          if ('error' in ev && !produced) {
            if (!last) { failure = ev.error; break; }
            yield { error: both(ev.error) };
            continue;
          }
          if (!('error' in ev)) produced = true;
          yield ev;
        }
      } catch (e) {
        if (signal.aborted) return;
        if (produced) throw e;
        if (last) throw new Error(both((e as Error).message));
        failure = (e as Error).message;
      }
      if (failure === undefined || signal.aborted) return;
      first = `${providerName(this.cfg, who)} 不可用（${failure.slice(0, 200)}）`;
      this.log('warn', `${first}，这一句改用${providerName(this.cfg, order[i + 1])}回答`);
    }
  }

  /** DSH 答这一句：先补上它没看到的（豆包答过的话）；顺利答完就清掉 */
  private async *dshTurn(userText: string, signal: AbortSignal, context: string): AsyncGenerator<TurnEvent> {
    const note = this.dshMissed.length ? `\n这几句是你用另一条线路聊的（接着聊，别重复）：\n${this.dshMissed.join('\n')}` : '';
    let failed = false;
    for await (const ev of this.bridge!.turn(userText, signal, context + note)) {
      if ('error' in ev) failed = true;
      yield ev;
    }
    if (note && !failed && !signal.aborted) this.dshMissed = [];
  }

  /** llm 答这一句：人设、背景、最近几句对话，可以用艾薇自己的工具 */
  private async *llmTurn(userText: string, signal: AbortSignal, context: string, turn: number): AsyncGenerator<TurnEvent> {
    // 历史带上往轮的工具调用：只给文字的话，豆包会学着“光说不做”（见 llm/history.ts）
    const history: ChatMessage[] = chatHistory(this.entries, `u${turn}`, 6, (n) => this.log('debug', `历史里有 ${n} 轮“说做好了但没调用工具”的回答，没给${providerName(this.cfg, 'llm')}看（留着它会带坏后面的回答）`, providerName(this.cfg, 'llm')));
    const persona = personaFor(this.cfg, this.character, { web: false, expressions: this.switches.get('expressions'), tone: this.switches.get('tone'), voices: this.tts.voiceNames?.(), override: this.personaOverride(), relation: this.relation() });
    const messages: ChatMessage[] = [
      { role: 'system', content: `${persona}\n\n${context}` },
      ...history,
      { role: 'user', content: userText },
    ];
    let reply = '';
    for await (const ev of this.llm!.turn(messages, signal)) {
      if ('delta' in ev) reply += ev.delta;
      yield ev;
    }
    if (reply.trim() && !signal.aborted) this.dshMissed = [...this.dshMissed, `用户：${userText}`, `你：${reply.replace(/〔[^〕]*〕/g, '').trim()}`].slice(-12);
  }

  /**
   * DSH 自己执行的工具（自带工具、MCP）执行前的关卡：和艾薇自己的工具同一套规矩——按规则放行 / 口头确认 / 拒绝，
   * 记进工具记录让用户看得到她做过什么。真正的执行和结果在 DSH 里。
   */
  private async approveExternal(name: string, args: unknown, turn: number, ac: AbortController, m: TurnMetrics): Promise<{ allow: boolean; reason?: string }> {
    // 陪伴型角色（小雯）只能联网查东西，DSH 自带的其他工具和 MCP 都不给
    const d = this.character.tools && name !== 'web_search' && name !== 'web_fetch'
      ? { rule: 'deny' as const, reason: `${this.name}没有这个能力` }
      : this.tools.external(name, args);
    const mcp = parseMcpName(name);
    const eid = `t${turn}.x${randomUUID().slice(0, 8)}`, t0 = Date.now();
    const show = (patch: Partial<NonNullable<Entry['tool']>>) => {
      const cur = this.entries.find((x) => x.id === eid);
      this.upsert({ id: eid, kind: 'tool', at: t0, tool: { name, title: mcp ? `${mcp.server} · ${mcp.tool}` : name, risk: d.rule === 'safe' ? 'safe' : 'confirm', args: JSON.stringify(args ?? {}, null, 1).slice(0, 800), status: 'running', ...cur?.tool, ...patch } });
    };
    console.log(`[tool] ${name}（由 DSH 执行，${d.rule}）${JSON.stringify(args ?? {}).slice(0, 200)}`);
    if (d.rule === 'deny') { show({ status: 'denied', result: d.reason }); return { allow: false, reason: d.reason }; }
    this.turnActed = true;
    if (d.rule === 'confirm') {
      this.link.emit('activity', `等待确认：${name}`);
      const ok = await this.confirm(turn, d.speech!, d.detail!, 'confirm', m, (id) => show({ status: 'waiting', confirmId: id, confirmText: d.detail, confirmQ: d.speech }));
      if (ac.signal.aborted) return { allow: false, reason: '已取消' };
      if (!ok) {
        show({ status: 'denied', result: '用户拒绝了这次操作', confirmId: undefined });
        return { allow: false, reason: '用户拒绝了这次操作，没有执行。请告诉用户已取消，并询问是否要调整方案。' };
      }
    }
    if (!this.echoWindow) this.setState('acting');
    this.link.emit('activity', name);
    show({ status: 'done', result: '已允许，由 DSH 执行', confirmId: undefined, ms: Date.now() - t0 });
    return { allow: true };
  }

  private async execTool(call: ToolCall, turn: number, ac: AbortController, m: TurnMetrics): Promise<string> {
    const tool = this.tools.get(call.function.name);
    const eid = `t${turn}.${call.id}`;
    const t0 = Date.now();
    const show = (patch: Partial<NonNullable<Entry['tool']>>) => {
      const cur = this.entries.find((x) => x.id === eid);
      this.upsert({ id: eid, kind: 'tool', at: cur?.at ?? t0, tool: { name: call.function.name, title: call.function.name, risk: 'safe', status: 'running', ...cur?.tool, ...patch } });
    };
    if (!tool) { show({ status: 'error', result: '没有这个工具' }); return `错误：没有名为 ${call.function.name} 的工具`; }
    if (!this.tools.inScope(tool.name)) {
      show({ name: tool.name, title: tool.name, risk: tool.risk, status: 'denied', result: `${this.name}不会这个` });
      return `${this.name}没有这个能力，没有执行。跟用户说你不会这个，需要的话可以换艾薇来帮忙。`;
    }
    if (!this.tools.enabled(tool.name)) {
      show({ name: tool.name, title: tool.name, risk: tool.risk, status: 'denied', result: '这个能力已在设置里关闭' });
      return '用户在设置里关掉了这个能力，没有执行。请告诉用户可以在工作台的“能力”里打开。';
    }
    let args: any;
    try { args = JSON.parse(call.function.arguments || '{}'); } catch { show({ status: 'error', result: '参数不是合法的 JSON' }); return '错误：工具参数不是合法的 JSON'; }
    // 会改电脑状态的操作：用户这句话（和上一句）里没提到相关的事，多半是模型手滑，拦下（内部触发的轮次没有用户的话，不查）
    if (this.turnText && !this.modules.some((m) => m.allowTool?.(tool.name))) {
      const prev = this.entries.filter((e) => e.kind === 'user' && !e.partial && e.id !== `u${turn}`).at(-1)?.text ?? '';
      const stray = unrequested(tool.name, args, `${this.turnText} ${prev}`);
      if (stray) {
        show({ name: tool.name, title: tool.name, risk: tool.risk, status: 'denied', result: '用户没有要求这个操作，已拦下', args: JSON.stringify(args, null, 1).slice(0, 800) });
        this.log('warn', `拦下了一次没被要求的操作：${tool.name}`, '艾薇', `用户说：${this.turnText}\n工具：${tool.name} ${JSON.stringify(args)}`);
        return stray;
      }
    }
    // 用户插话时还在做的同类操作（比如放歌）没做完：先等它出结果，别重复操作（重复打开同一个歌单反而会把它停掉）
    const prior = this.tasks.priorFor(tool.name);
    if (prior) {
      show({ name: tool.name, title: `等“${prior.title}”的结果`, risk: tool.risk, status: 'running' });
      const r = await Promise.race([prior.done, new Promise<string>((res) => setTimeout(() => res(''), 15_000))]);
      if (ac.signal.aborted) return '已取消';
      if (prior.name === tool.name) {
        const out = r ? `刚才被打断的“${prior.title}”已经做完了，结果：${r}。不要重复操作，直接把这个结果告诉用户。` : `刚才的“${prior.title}”还没做完，先别重复操作，告诉用户还在弄。`;
        show({ status: 'done', result: out.slice(0, 1500), ms: Date.now() - t0 });
        return out;
      }
    }
    const ctx = this.tools.context(ac.signal);
    console.log(`[tool] ${tool.name} ${call.function.arguments.slice(0, 200)}`);
    if (tool.name.startsWith('browser_')) this.turnBrowser = true;
    const argText = JSON.stringify(args, null, 1).slice(0, 800);
    let title = tool.name;
    try { title = tool.title(args); } catch { /* 参数不完整时用工具名 */ }
    show({ name: tool.name, title, risk: tool.risk, args: argText, status: 'running' });
    const fin = (status: 'done' | 'error' | 'denied', result: string) => show({ status, result: result.slice(0, 1500), ms: Date.now() - t0, confirmId: undefined });
    this.turnActed = true; // 动手了：这一轮不能再被收回重来（重来会重复操作）
    try {
      if (tool.risk !== 'safe') {
        const c = tool.confirmation!(args, ctx);
        this.link.emit('activity', `等待确认：${title}`);
        const ok = await this.confirm(turn, c.speech, c.detail, tool.risk, m, (id) => show({ status: 'waiting', confirmId: id, confirmText: c.detail, confirmQ: c.speech }));
        if (ac.signal.aborted) return '已取消';
        if (!ok) { fin('denied', '用户拒绝了这次操作'); return '用户拒绝了这次操作，没有执行任何改动。请告诉用户已取消，并询问是否要调整方案。'; }
        show({ status: 'running', confirmId: undefined });
      }
      if (!this.echoWindow) this.setState('acting');
      this.link.emit('activity', title);
      const task = this.tasks.start(tool.name, title, turn);
      const settle = (result: string) => { this.tasks.finish(task, result); };
      try {
        const out = await tool.run(args, ctx);
        settle(out);
        for (const mod of this.modules) mod.afterTool?.(tool.name);
        this.link.emit('activity', '');
        fin('done', out);
        return out;
      } catch (e) {
        settle(`出错了：${(e as Error).message}`);
        throw e;
      }
    } catch (e) {
      this.link.emit('activity', '');
      fin('error', (e as Error).message);
      return `错误：${(e as Error).message}`;
    }
  }

  /** 先把问题说出来并在界面上显示，然后等用户说“可以/不要”或点按钮 */
  private confirm(turn: number, speech: string, detail: string, risk: string, m: TurnMetrics, onAsk: (id: string) => void): Promise<boolean> {
    return new Promise((resolve) => {
      const id = randomUUID();
      const finish = (ok: boolean) => {
        clearTimeout(timer);
        if (this.pending?.id === id) this.pending = undefined;
        this.link.emit('confirm-close', id);
        resolve(ok);
      };
      const timer = setTimeout(() => finish(false), CONFIRM_TIMEOUT_MS);
      this.pending = { id, risk, resolve: finish };
      onAsk(id);
      this.link.emit('confirm', { id, text: detail, risk });
      this.speak(turn, risk === 'danger' ? `${speech}这个要在屏幕上点一下“允许”。` : speech, m);
      this.endSpeech();
      // 问题播完后回到聆听，才能接收用户的回答
      if (!this.echoWindow) this.setState(this.restState());
    });
  }

  /** 心情底色：陪伴层的情绪变了，形象平时的表情跟着变（安静的表情，不带动作） */
  private emitMood() {
    const e = this.companion.emotion;
    e.decay();
    this.link.emit('expression', { id: moodExpression(e.state.dims, e.state.mood), baseline: true });
  }

  // ---------- 能力模块的对外入口（主进程快捷键、测试） ----------
  get speakerStatus() { return { available: !!this.speaker, enrolled: !!this.speaker?.enrolled, enrolling: this.voiceprint.enrolling, name: this.speaker?.store.owner?.name }; }

  /** 开始声纹注册（⌥⇧V 或说“注册声纹”） */
  beginEnrollment(name = `成员${(this.speaker?.store.profiles.length ?? 0) + 1}`) {
    if (this.micMode === 'off') { this.micMode = 'standby'; this.emitMic(); } // 话筒关着就收不到声音，注册等于白说
    return this.voiceprint.begin(name, () => this.cancelTurn());
  }

  cancelEnrollment() { this.voiceprint.cancel(); }

  removeVoiceprint(id: string) { this.voiceprint.clear(id); if (this.lastWho?.id === id) this.lastWho = undefined; }

  renameVoiceprint(id: string, name: string) { this.voiceprint.rename(id, name); }

  /** 认出的人的名字；没起名字（旧版默认的“主人”、自动编号的“成员N”）当作没名字，不放进背景 */
  private nameOf(id?: string): string | undefined {
    const n = id ? this.speaker?.store.profiles.find((p) => p.id === id)?.name : undefined;
    return n && n !== '主人' && !/^成员\d+$/.test(n) ? n : undefined;
  }

  /** 这句话是谁说的（给模型的一句背景）。大家都是她的伙伴，没有主次；认不出的人也照常聊、照常帮忙 */
  private whoLine(extra: { speaker?: string; claimed?: boolean; unknownVoice?: boolean }): string {
    const several = (this.speaker?.store.profiles.length ?? 0) > 1;
    if (extra.speaker && extra.claimed) return `\n现在跟你说话的是${extra.speaker}（他刚才自己说的；你还没记住他的声音，按他说的来，别再认成别人）。称呼和回应对着他本人，别人的事别安到他身上。`;
    if (extra.speaker) return `\n现在跟你说话的是${extra.speaker}（你认得他的声音）。${several ? '常跟你聊的不止一个人，称呼和回应要对着他本人，别把别人的事当成他的。' : ''}`;
    if (extra.unknownVoice) return '\n这句话的声音你没认出是谁（可能是常跟你聊的人里还没让你记住声音的那位，也可能是新朋友）。照常亲近地聊、照常帮忙，记得的事照常用；只是别叫错名字，也别说对方是陌生人、访客或者问对方“是谁”。';
    return '';
  }

  voiceprintView() { return this.voiceprint.view(); }

  /** 今日简报（⌥⇧B） */
  async briefingNow() {
    if (this.agenda) return this.agenda.briefingNow();
    if (this.busy) return;
    if (!this.active) await this.start();
    this.narrate('我还没连上你的日历和提醒事项，需要先安装日程助手。');
  }

  /** 到点提醒与简报的一次检查（测试里直接调用） */
  private async agendaTick() { await this.agenda?.tick(); }

  /** 立刻尝试主动开口（⌥⇧Space） */
  proactiveNow() { return this.proactive.now(); }

  // ---------- 辅助 ----------
  private setState(s: AssistantState) {
    if (this.state === s) return;
    this.state = s;
    this.link.emit('state', s);
    if (s === 'listening') this.armFollowup(); else clearTimeout(this.followupTimer);
  }

  /** 运行日志：主进程存下来，工作台“日志”里能看到 */
  private log(level: LogEntry['level'], text: string, source = '艾薇', detail?: string) {
    if (level !== 'debug') (level === 'error' ? console.error : level === 'warn' ? console.warn : console.log)(`[${source}]`, text);
    this.link.emit('log', { at: Date.now(), level, text, source, ...(detail ? { detail } : {}) } satisfies LogEntry);
  }

  /** 界面那边的事（播放器卡住等），记成“界面”来源 */
  uiLog(level: LogEntry['level'], text: string) {
    if (['error', 'warn', 'info', 'debug'].includes(level)) this.log(level, text, '界面');
  }

  private reportError(e: Error) {
    this.log('error', e.message);
    this.link.emit('error', e.message);
    this.upsert({ id: `e${Date.now()}`, kind: 'error', text: e.message, at: Date.now() });
  }

  dispose() {
    this.endMeeting('closed');
    this.stop();
    this.volcTts?.close();
    this.breezeTts?.close();
    for (const m of this.modules) m.dispose?.();
    clearTimeout(this.greetTimer);
    clearTimeout(this.holdTimer);
    this.bridge?.close();
  }
}
