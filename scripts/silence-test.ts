// 见面中的冷场（离线）：规则 + 模块（假的会话主干）。npm run e2e silence-test
import { decideSilence, looksThinking, SILENCE_PROMPTS } from '../src/core/companion/silence';
import { SilenceModule } from '../src/core/pipeline/modules/silence';
import type { MeetingTimes, SessionHost } from '../src/core/pipeline/host';

let fails = 0;
const check = (name: string, ok: boolean, detail = '') => { if (!ok) fails++; console.log(`${ok ? '✓' : '✗'} ${name}${detail ? '：' + detail : ''}`); };
const S = 1000;

// ---- 规则 ----
const d = (quietMs: number, extra: Partial<Parameters<typeof decideSilence>[0]> = {}, cfg = {}) => decideSilence({ quietMs, unanswered: 0, thinking: false, ...extra }, cfg).tier;
check('不到 8 秒：正常停顿', d(7 * S) === undefined);
check('8 秒：接一句', d(8 * S) === 'followup');
check('20 秒：换话题', d(20 * S) === 'topic');
check('一分钟：问在不在忙', d(61 * S) === 'checkin');
check('接过一句后，没到 20 秒不再说', d(15 * S, { lastTier: 'followup' }) === undefined);
check('接过一句后，到 20 秒换话题', d(20 * S, { lastTier: 'followup' }) === 'topic');
check('错过了低的一档：直接做高的', d(30 * S) === 'topic');
check('问过在不在忙：之后安静陪着', d(600 * S, { lastTier: 'checkin' }) === undefined);
check('连续两次没接：不再说', d(61 * S, { lastTier: 'topic', unanswered: 2 }) === undefined);
check('他在想事情：时间放宽（12 秒不接）', d(12 * S, { thinking: true }) === undefined && d(16 * S, { thinking: true }) === 'followup');
check('配置能改时间', d(4 * S, {}, { followupSec: 3 }) === 'followup');
check('配置能关掉', d(100 * S, {}, { enabled: false }) === undefined);
check('像在想事情的话', ['让我想想', '嗯……', '呃', '等一下我想想怎么说'].every(looksThinking));
check('普通的话不算', !['好呀', '今天挺累的', '你呢？'].some(looksThinking));
check('一大段话也放宽', looksThinking('今天上午开了三个会然后下午又被拉去改方案改到晚上八点多才吃上饭真的累死了感觉整个人都空了'));

// ---- 模块 ----
let now = 1_000_000;
const t: MeetingTimes = { since: now, lastUserAt: 0, lastUserText: '', herLastSpokeAt: now, hearing: false };
let meeting = true;
const prompts: string[] = [];
let silent = false; // 大模型回 [沉默]
const host = {
  cfg: {}, opts: { silenceTickMs: 0 },
  state: 'listening', busy: false, micMode: 'standby', currentTurn: 1,
  meetingTimes: () => (meeting ? { ...t } : undefined),
  runInternalTurn: async (p: string, extra?: { hold?: boolean }) => {
    prompts.push(p + (extra?.hold === false ? '｜一定说' : ''));
    if (!silent || extra?.hold === false) t.herLastSpokeAt = now + 2 * S; // 说了两秒
  },
  afterPlayback: async () => {},
  reportError: (e: Error) => { throw e; },
} as unknown as SessionHost & { state: string; busy: boolean; micMode: string };
const m = new SilenceModule(host);
const at = async (sec: number) => { now = t.since + sec * S; await m.tick(now); };
const last = () => prompts.at(-1) ?? '';

// 她打招呼说完（since），他没出声
await at(5);
check('刚见面 5 秒：不说', prompts.length === 0);
await at(9);
check('9 秒：接一句', prompts.length === 1 && last() === SILENCE_PROMPTS.followup);
// 她说完在 now+2s = 11s，安静从那时算
await at(25);
check('她说完 14 秒：还不到换话题', prompts.length === 1);
await at(32);
check('她说完 21 秒：换话题', prompts.length === 2 && last() === SILENCE_PROMPTS.topic);
await at(200);
check('连着两次他都没接：之后不再说', prompts.length === 2);

// 他开口了：新的一次冷场
t.lastUserAt = t.since + 210 * S; t.lastUserText = '在呢在呢，刚才去倒水了'; t.herLastSpokeAt = t.since + 214 * S;
await at(220);
check('他说完、她回完 6 秒：不说', prompts.length === 2);
await at(223);
check('新的一次冷场重新计：接一句', prompts.length === 3 && last() === SILENCE_PROMPTS.followup);

// 大模型回了 [沉默]：不算一次没回应，安静从原来算
t.lastUserAt = t.since + 300 * S; t.lastUserText = '还行吧'; t.herLastSpokeAt = t.since + 303 * S;
silent = true;
await at(312);
check('[沉默] 那次也问过大模型', prompts.length === 4 && last() === SILENCE_PROMPTS.followup);
await at(324);
check('[沉默] 之后 20 秒照样换话题', prompts.length === 5 && last() === SILENCE_PROMPTS.topic);
await at(364);
check('两次都[沉默]：一分钟时还会问在不在忙，而且一定说', prompts.length === 6 && last() === SILENCE_PROMPTS.checkin + '｜一定说', last().slice(-10));
await at(900);
check('问过之后安静陪着', prompts.length === 6);
silent = false;

// 不算冷场的时候
t.lastUserAt = t.since + 1000 * S; t.lastUserText = '我回来了'; t.herLastSpokeAt = t.since + 1002 * S;
host.state = 'thinking';
await at(1030);
check('她在想 / 说的时候不插话', prompts.length === 6);
host.state = 'listening'; t.hearing = true;
await at(1031);
check('正听到他在说：不插话', prompts.length === 6);
t.hearing = false; host.micMode = 'off';
await at(1032);
check('静音了：不说', prompts.length === 6);
host.micMode = 'standby'; meeting = false;
await at(1033);
check('没在见面：不说', prompts.length === 6);
meeting = true;
await at(1034);
check('都恢复了：照常换话题（跳过了接一句那档）', prompts.length === 7 && last() === SILENCE_PROMPTS.topic);

m.dispose();
console.log(fails ? `\n${fails} 项没通过` : '\n全部通过');
process.exit(fails ? 1 : 0);
