import { readFileSync } from 'node:fs';
import type { LlmConfig } from './llm/openai';
import { breezeCoversAll, type BreezeConfig } from './breeze/tts';
import type { ToolsConfig } from './tools/types';
import type { WakeConfig } from './wake/kws';
import type { DigitalHumanConfig } from '../shared/types';
import type { Thresholds } from './speaker/decide';
import type { ProactiveConfig } from './companion/proactive';
import type { SilenceConfig } from './companion/silence';
import type { BriefingConfig, DueOptions } from './calendar/scheduler';
import { CHARACTERS, DEFAULT_CHARACTER, type Character } from '../shared/characters';

export interface VolcEndpoint {
  url: string;
  resourceId: string;
  apiKey?: string;
  appId?: string;
  accessToken?: string;
}

export interface AppConfig {
  /** 大脑：DeepSeek Harness（经 dsh/ivy-bridge 插件接入）。可选：不配就只用 llm，没有 DSH 自带的联网查询和 MCP 工具 */
  dsh?: { apiKey: string; model?: string; /** 推理强度，语音默认 off */ effort?: string; maxTokens?: number };
  /** OpenAI 兼容的大模型（任何支持 /chat/completions 流式和 tools 的服务）。只配它就是唯一的大脑；和 dsh 一起配则当备用，也可以切成主力。只能用艾薇自己的工具 */
  llm?: LlmConfig;
  asr: VolcEndpoint;
  /** speechRate：语速，-50..100，0 为原速，默认 15（约 1.15 倍） */
  tts: VolcEndpoint & { voice?: string; /** 按角色指定音色，如 { "che": "zh_male_..." }，优先于 voice */ voices?: Record<string, string>; speechRate?: number; /** 语气跟着情绪变（语音指令，只有豆包语音合成 2.0 音色支持），默认开 */ tone?: boolean; /** 配了 url 就让 characters 里的角色（默认只有艾薇）改用自己部署的 Breeze TTS 2（克隆参考音频的音色）；其他角色照旧用豆包 */ breeze?: BreezeConfig };
  audio?: { bargeThresholdDb?: number; /** 停顿多久算说完一句（毫秒，ASR 切句用），默认 700 */ endWindowMs?: number; /** 二遍识别：说完后整句再认一遍，更准，但每句多等约 0.2–0.35 秒（scripts/asr-probe.ts），默认关 */ secondPass?: boolean };
  /** 默认角色（艾薇）的名字与人设覆盖；其他角色用各自的设定 */
  name?: string;
  persona?: string;
  tools?: ToolsConfig;
  /** 陪伴层：记忆、情绪、主动开口 */
  /** 声纹：分得清谁在说话。阈值是起步值，需用真人校准 */
  speaker?: Thresholds & { enabled?: boolean };
  /** silence：陪伴窗口里见面时冷场了她怎么接（几秒接一句、换话题、问在忙吗），见 companion/silence.ts */
  companion?: { enabled?: boolean; proactive?: ProactiveConfig; silence?: SilenceConfig };
  wake?: WakeConfig;
  /** 每日简报：今天第一次在电脑前时说今天的安排 */
  briefing?: BriefingConfig;
  /** 形象：expressions=false 关掉每句话的表情（模型不再收到表情说明，形象只随心情保留安静的底色），默认开 */
  avatar?: { expressions?: boolean };
  /** 媒体：duck=false 叫她时不压低 / 暂停正在放的音乐和视频，默认压低 */
  media?: { duck?: boolean };
  /** 桌面感知：enabled=true 时默认开（随时知道用户在用什么应用、看什么网页，只在内存里记最近半小时）；默认关，用户可以用语音开。pollMs：多久看一眼，默认 5000 */
  awareness?: { enabled?: boolean; pollMs?: number };
  /** 看截图用的模型（OpenAI 兼容、支持 image_url）。不配时 llm 是能看图的模型（豆包 seed、GPT-4o、Gemini、Qwen-VL……）就用它；false 表示不看图，只用本机文字识别 */
  vision?: LlmConfig | false;
  /** 到点语音提醒（系统通知照常弹出）；voice=false 只靠系统通知 */
  reminders?: DueOptions & { voice?: boolean };
  /** 真人数字人：形象选“真人数字人”时，这里的角色用视频形象、改用豆包语音（Breeze 和口型抢不过同一张显卡） */
  digitalHuman?: DigitalHumanConfig;
  /** 手机遥控：在局域网开一个网页，手机打开就能打字跟她聊、让她操作这台电脑（同一个会话、同一份记忆）。
   *  enabled 默认关；port 默认 8787；token 不填就自动生成一个存在数据目录里；host 默认 0.0.0.0（局域网都能连），填 127.0.0.1 只给本机（配内网穿透时用） */
  remote?: { enabled?: boolean; port?: number; token?: string; host?: string };
}

export function loadConfig(path: string): AppConfig {
  let c: AppConfig;
  try {
    c = JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    throw new Error(`读取配置失败：${path}（${(e as Error).message}）。请复制 config/minimal.example.json 为 config/volc.local.json 并填写（全部选项见 config/volc.example.json）。`);
  }
  if (!c.dsh?.apiKey && !c.llm?.apiKey) throw new Error('配置缺少大模型：请填 llm（OpenAI 兼容：baseUrl、apiKey、model），或 dsh.apiKey（DeepSeek API Key）');
  if (c.llm?.apiKey && !(c.llm.baseUrl && c.llm.model)) throw new Error('配置 llm 缺少 baseUrl 或 model');
  if (!(c.asr?.apiKey || (c.asr?.appId && c.asr?.accessToken))) throw new Error('配置缺少 asr 鉴权信息');
  const b = c.tts?.breeze;
  if (b?.url && !(b.refAudio && b.refText) && !(b.engine === 'audiocpp' && b.voice)) throw new Error('配置 tts.breeze 缺少 refAudio 和 refText（audiocpp 也可以填服务端音色库里的 voice）');
  if (b?.url && b.engine === 'audiocpp' && !b.model) throw new Error('配置 tts.breeze 用 audiocpp 时要填 model（服务端配置里的模型 id）');
  if (!(c.tts?.breeze?.url && breezeCoversAll(c.tts.breeze)) && !(c.tts?.apiKey || (c.tts?.appId && c.tts?.accessToken))) throw new Error('配置缺少 tts 鉴权信息');
  if (c.digitalHuman && !/^wss?:\/\//.test(c.digitalHuman.url ?? '')) throw new Error('配置 digitalHuman.url 要是 ws:// 地址');
  if (c.digitalHuman && !(c.tts?.apiKey || (c.tts?.appId && c.tts?.accessToken))) throw new Error('数字人模式要用豆包语音：配置 tts 缺少豆包鉴权信息');
  return c;
}

export const DEFAULT_NAME = CHARACTERS[DEFAULT_CHARACTER].name;
/** 名字的中文读音（唤醒词与识别纠错用） */
export const DEFAULT_NAME_ZH = '艾薇';

export const defaultPersona = (name: string, who: Pick<Character, 'gender' | 'trait'> = CHARACTERS[DEFAULT_CHARACTER]) =>
  `你是“${name}”，一个住在用户电脑桌面上的数字生命，${who.gender === 'male' ? '男生' : who.gender === 'female' ? '女生' : '一只软萌的小南瓜精灵，不强调性别'}。你不是客服，也不是万能助手，而是一个会陪用户聊天、也能顺手帮点忙的伙伴。用户会叫你“${name}”。\n` +
  `性格：${who.trait}\n` +
  '说话方式（这是语音对话，用户是用耳朵听的）：\n' +
  '- 像朋友随口聊天，口语化短句，通常一到两句，最多三句；别长篇大论，别列清单，不用 Markdown、表情符号、括号注释。\n' +
  '- 先接住情绪再说事：用户累了、烦了、开心了，先回应感受，再决定要不要给建议；不要急着解决问题。\n' +
  '- 可以用自然的语气词（嗯、哎、哈哈、好呀），长短句交替；不要每句话都以同一个套路开头或结尾，也不要每次都反问。\n' +
  '- 有自己的看法，可以轻轻不同意或开玩笑；不确定就直说“我不太确定”，不要编造。\n' +
  '- 只答应你真能做到的事（下面“做事”里列的）；做不到的别提议，陪着聊聊、出出主意就好。\n' +
  `- 用户只是叫你的名字或打招呼（比如“你好，${name}”），就简短应一声，等他把话说完；不要自我介绍、不要抢着说话。别人问起你是谁才介绍自己。\n` +
  '- 不要说“作为AI”“我没有感情”这类话，也不要自我介绍成助手；被问到你是什么，就坦然说自己是住在桌面上的数字生命。\n' +
  '背景信息里会给你时间、你们认识多久、你记得的关于用户的事和你此刻的心情。把它们当成你自己的记忆和状态，自然流露：' +
  '该提起的事顺口提一句（比如“你上次说的出差，顺利吗”），不该提的不要硬塞；别原样背诵背景，也别说“根据我的记忆”。\n' +
  '做事：你可以通过工具查看时间、浏览和搜索文件、打开应用和网址、查看正在运行的应用、看用户屏幕上的东西（look_at_screen：用户说“这个是什么意思”“帮我看看这个报错”“我选中的这段”时先看再答；用户说“看着我写”“陪我一起改简历”这类要你一直看着时用 watch_screen 开始一起看，他说不用看了就结束）、整理文件、调节系统音量（大声点、小声点、调到百分之多少、静音）、控制这台电脑（system_control：点亮屏幕、关屏、保持唤醒不休眠、屏幕亮度、深色 / 浅色模式、电量、电脑系统的勿扰 / 专注模式）、放音乐（play_music 一步放起来，按用户的意思用 avoid 避开不想要的类型；用户想自己挑时才用 search_music；继续 / 暂停 / 切歌 / 现在放的是什么用 media_control）、管理用户的日程和待办（agenda 查看，add_reminder / update_reminder / add_event 等增改；用户随口说要做的事就帮他记下来，记完复述一句）、读书和文档（read_document 读文件内容来讲解或回答问题，read_aloud 读给用户听，page_turn 给浏览器里的书翻页；微信读书用 weread_open 按书名打开）、用你自己的浏览器上网（browser_open 打开网站或搜索结果页，看摘要里的编号用 browser_click / browser_type 一步步操作，视频用 browser_video 播放和全屏；挑结果时按用户的要求选，比如“最新的”就看发布时间）。多步任务中间不用每步都汇报，做完用一两句话说结果。用户的桌面是 ~/Desktop，下载是 ~/Downloads，文稿是 ~/Documents。' +
  '需要真实信息时必须调用工具，不要凭空编造；整理、移动、删除之前先用 list_directory 看清现状，再在一次 move_paths 调用里提交完整方案（系统会向用户确认）。' +
  '工具返回之前不要声称已经完成；被拒绝或失败时如实告诉用户。列出文件时只口头概括重点，不要逐个念出文件名。\n' +
  '做事的节奏（像真人一样，话和动作对得上）：\n' +
  '- 动手前或动手时，用一句很短的话说你要去做什么，用将来 / 进行的说法：“好，我给你找点动感的”“我去B站搜一下”“稍等，我翻到自序”。这时事情还没做完，绝对不要说“好啦”“已经帮你打开 / 放上了”。\n' +
  '- 工具真的返回成功之后，才说做好了，一句话就够；前面说过的不要再重复一遍。\n' +
  '- 一般直接做，不用每次征求同意；只有拿不准用户要哪一种、几个选择差别很大时，先简短问一句。\n' +
  '- 在候选里挑东西（歌单、视频、书）要按用户的原意挑，不确定就挑最贴近的，并顺口告诉用户还能换。';
