import { ENROLL_PROMPTS } from './prompts';

/** 真人校准要录的内容：每一组对应一种真实使用条件 */
export interface Stage {
  id: string;
  /** 条件名，分析时按它分组 */
  condition: string;
  /** owner = 用户本人；other = 另一个人（冒认者）；tv = 只有电视/背景人声，没有本人 */
  role: 'owner' | 'other' | 'tv';
  /** enroll = 注册句子；sentence = 普通语句；wake = 唤醒词；tvonly = 固定时长背景录音 */
  kind: 'enroll' | 'sentence' | 'wake' | 'tvonly';
  title: string;
  instruction: string;
  prompts: string[];
  /** 背景一直有声音，没法靠静音判断说完，需要手动按空格结束 */
  manualStop?: boolean;
  /** 可以跳过 */
  optional?: boolean;
  /** 固定时长（秒），不用说话 */
  fixedSec?: number;
}

const MID = [
  '明天上午十点提醒我去开会。', '帮我把桌面上的文件整理一下，按类型分一分。', '我今天有点累，晚上想早点休息。', '你知道附近有什么好吃的餐厅吗。',
  '帮我查一下后天杭州的天气怎么样。', '这首歌挺好听的，再放一遍吧。', '周末我打算去爬山，你觉得怎么样。', '我昨天看了一部电影，讲的是一个机器人的故事。',
  '把音量调小一点，我在打电话。', '艾薇，你今天心情怎么样。', '我想学做红烧排骨，你有什么建议吗。', '下午三点之前，帮我把这份报告发出去。',
];
const SHORT = ['现在几点了。', '帮我打开浏览器。', '明天提醒我开会。', '播放一首音乐。', '今天星期几。', '把灯关了吧。', '好的，可以。', '我回来了。'];
/** 从池子里按偏移取 n 句，保证不同组之间句子不完全重复 */
const pick = (pool: string[], from: number, n: number) => Array.from({ length: n }, (_, i) => pool[(from + i) % pool.length]);
const mix = (from: number, n: number) => Array.from({ length: n }, (_, i) => (i % 2 ? pick(SHORT, from + i, 1)[0] : pick(MID, from + i, 1)[0]));
const WAKE = '你好，艾薇。';

export const STAGES: Stage[] = [
  { id: 'enroll', condition: 'enroll', role: 'owner', kind: 'enroll', title: '注册（跟读 5 句）', instruction: '安静的环境，离电脑像平时一样近（约 30–50 厘米），用平常说话的语气，一句一句跟着念。这 5 句会当作你的声纹。', prompts: ENROLL_PROMPTS },
  { id: 'quiet', condition: '安静·正常', role: 'owner', kind: 'sentence', title: '安静 · 正常距离', instruction: '环境保持安静，距离和语气和平时一样。长短句交替。', prompts: mix(0, 8) },
  { id: 'wake', condition: '唤醒词·正常', role: 'owner', kind: 'wake', title: '唤醒词 · 正常距离', instruction: '只说唤醒词“你好，艾薇”，像平时叫她那样，每次说完停一下。', prompts: Array(8).fill(WAKE) },
  { id: 'far', condition: '较远', role: 'owner', kind: 'sentence', title: '离得远一点', instruction: '站起来或往后靠，离电脑约 1.5–2 米，用能让她听见的音量说。', prompts: mix(3, 6) },
  { id: 'far-wake', condition: '唤醒词·较远', role: 'owner', kind: 'wake', title: '唤醒词 · 离得远', instruction: '保持刚才的距离，说唤醒词“你好，艾薇”。', prompts: Array(4).fill(WAKE) },
  { id: 'soft', condition: '轻声', role: 'owner', kind: 'sentence', title: '轻声 / 放松', instruction: '回到正常距离，但是小声、放松地说，像晚上不想吵到别人，或者靠在椅子上随口说。', prompts: mix(6, 6) },
  { id: 'tv-bg', condition: '电视背景', role: 'owner', kind: 'sentence', title: '开着电视 / 视频', instruction: '打开电视或视频，要有人在说话，音量像平时看节目那样。保持这个背景，正常说下面的句子。每句说完请手动按空格结束。', prompts: mix(1, 8), manualStop: true },
  { id: 'noise', condition: '其他噪声', role: 'owner', kind: 'sentence', title: '风扇 / 音乐 / 键盘声', instruction: '关掉电视。开风扇或空调，或者放点音乐，或者边敲键盘边说。选你家里常有的那种噪声。每句说完请手动按空格结束。', prompts: mix(5, 6), manualStop: true },
  { id: 'tv-only', condition: '只有电视', role: 'tv', kind: 'tvonly', title: '只有电视（你不要说话）', instruction: '打开电视或视频（有人说话的节目），你自己保持安静。每段会自动录 6 秒，共 5 段。这是测“电视人声会不会被当成你”。', prompts: Array(5).fill('（保持安静，只让电视出声）'), fixedSec: 6 },
  { id: 'other-quiet', condition: '他人·安静', role: 'other', kind: 'sentence', title: '请另一个人念（可选）', instruction: '请家人、同事或朋友在同一台电脑前，安静环境、正常距离，念下面的句子。这是测“别人冒充你”。没有人帮忙可以按 S 跳过——会改用合成音色和公开的真人录音做对照，但可信度低一些。', prompts: mix(2, 8), optional: true },
  { id: 'other-tv', condition: '他人·电视背景', role: 'other', kind: 'sentence', title: '另一个人 · 开着电视（可选）', instruction: '同一个人，再打开电视或视频，念下面的句子，每句说完手动按空格结束。', prompts: mix(7, 4), manualStop: true, optional: true },
];

export const CLIP_PRE_SEC = 0.6; // 录音前保留的“按键前”音频，用来估计底噪
export const CLIP_POST_SEC = 0.5;
