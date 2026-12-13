import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { AppConfig } from '../config';

/**
 * 能力开关：属于用户、跨角色共享，可以用语音开关并记住（存在数据目录的 switches.json）。
 * 配置文件里的值是默认值；用户说过的话优先。
 */
export const SWITCHES = {
  dnd: { label: '免打扰（她不主动开口）', hint: '开启后她不主动开口（被叫到照常回应，到点提醒只弹系统通知）；不是电脑的勿扰 / 专注模式' },
  proactive: { label: '主动搭话', hint: '隔一阵子主动找用户聊两句' },
  briefing: { label: '每日简报', hint: '每天第一次坐到电脑前时说今天的安排' },
  reminderVoice: { label: '到点出声提醒', hint: '提醒和日程到点时出声说（关掉只弹系统通知）' },
  expressions: { label: '表情', hint: '每句话带表情、能做鬼脸（关掉后形象只随心情保留安静的底色）' },
  tone: { label: '语气跟着情绪变', hint: '说话的语气跟着情绪和内容变（开心时轻快、担心时放软），会分成一小段一小段、该停的地方停一下；关掉后用音色本来的语气一口气说' },
  web: { label: '联网查询', hint: '查天气、新闻、不确定的知识（关掉后只能用自己的浏览器上网）' },
  duckMedia: { label: '对话时压低音乐和视频', hint: '叫她时把正在放的音乐、视频压低或暂停，说完恢复' },
  awareness: { label: '桌面感知', hint: '知道用户在电脑上用什么应用、看什么网页（只记应用、窗口标题和网站，只在内存里留最近半小时，不截屏、不存盘），用户提到电脑上的事时用上；关掉后只在用户叫你看屏幕时才看' },
  voiceprint: { label: '声纹识别', hint: '按声音认出是谁在说话，按名字称呼、把各人的事分清；认不出的人照常聊、照常帮忙。关掉后不再认人，已记住的声音保留' },
} as const;

export type SwitchKey = keyof typeof SWITCHES;
export const SWITCH_KEYS = Object.keys(SWITCHES) as SwitchKey[];
/** 改了要重启大脑才生效的（人设或工具变了）；会话会接着上次的记录 */
export const NEEDS_RESTART: ReadonlySet<SwitchKey> = new Set(['expressions', 'tone', 'web']);

/** 配置文件里的默认值 */
export function switchDefaults(cfg: AppConfig, dnd = false): Record<SwitchKey, boolean> {
  return {
    dnd,
    proactive: cfg.companion?.enabled !== false,
    briefing: cfg.briefing?.enabled !== false,
    reminderVoice: cfg.reminders?.voice !== false,
    expressions: cfg.avatar?.expressions !== false,
    tone: cfg.tts?.tone !== false,
    web: cfg.tools?.web !== false,
    duckMedia: cfg.media?.duck !== false,
    voiceprint: cfg.speaker?.enabled !== false,
    awareness: cfg.awareness?.enabled === true,
  };
}

export class Switches {
  private values: Record<SwitchKey, boolean>;
  /** 用户亲口改过的（只有这些存盘；其余跟着配置文件走） */
  private overrides: Partial<Record<SwitchKey, boolean>> = {};
  private listeners: ((key: SwitchKey, on: boolean) => void)[] = [];

  constructor(private defaults: Record<SwitchKey, boolean>, private file?: string) {
    try { if (file && existsSync(file)) this.overrides = JSON.parse(readFileSync(file, 'utf8')); } catch { /* 坏了就用默认 */ }
    for (const k of Object.keys(this.overrides)) if (!(k in SWITCHES)) delete (this.overrides as any)[k];
    this.values = { ...defaults, ...this.overrides };
  }

  get(key: SwitchKey) { return this.values[key]; }
  all() { return { ...this.values }; }

  /** 改一个开关；返回是否真的变了 */
  set(key: SwitchKey, on: boolean): boolean {
    if (!(key in SWITCHES)) return false;
    const changed = this.values[key] !== on;
    this.values[key] = on;
    this.overrides[key] = on;
    this.save();
    if (changed) for (const l of this.listeners) l(key, on);
    return changed;
  }

  onChange(fn: (key: SwitchKey, on: boolean) => void) { this.listeners.push(fn); }

  /** 给模型看的一句话 */
  describe() { return SWITCH_KEYS.map((k) => `${SWITCHES[k].label}${this.values[k] ? '开' : '关'}`).join('、'); }

  private save() {
    if (!this.file) return;
    try { mkdirSync(path.dirname(this.file), { recursive: true }); writeFileSync(this.file, JSON.stringify(this.overrides)); } catch (e) { console.error('[switches]', (e as Error).message); }
  }
}

/** 从用户的说法里认出是哪个开关（模型传来的可能是中文名） */
export function switchKeyOf(s: string): SwitchKey | undefined {
  const t = s.trim();
  if (t in SWITCHES) return t as SwitchKey;
  const hit = SWITCH_KEYS.find((k) => t.includes(SWITCHES[k].label) || SWITCHES[k].label.includes(t));
  if (hit) return hit;
  const aliases: Record<string, SwitchKey> = { 主动: 'proactive', 搭话: 'proactive', 简报: 'briefing', 提醒: 'reminderVoice', 鬼脸: 'expressions', 语气: 'tone', 情绪语气: 'tone', 联网: 'web', 上网: 'web', 搜索: 'web', 压低: 'duckMedia', 让路: 'duckMedia', 避让: 'duckMedia', 声纹: 'voiceprint', 认声音: 'voiceprint', 听声音: 'voiceprint', 感知: 'awareness', 在干嘛: 'awareness', 在做什么: 'awareness', 看着我: 'awareness' };
  return Object.entries(aliases).find(([w]) => t.includes(w))?.[1];
}
