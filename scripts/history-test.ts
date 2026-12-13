// 大模型的对话历史（离线）：往轮的工具调用要带上，且格式要合接口的要求。npm run e2e history-test
import { chatHistory } from '../src/core/llm/history';
import type { Entry } from '../src/shared/types';
import type { ChatMessage } from '../src/core/llm/openai';

let fails = 0;
const check = (name: string, ok: boolean, detail = '') => { if (!ok) fails++; console.log(`${ok ? '✓' : '✗'} ${name}${detail ? '：' + detail : ''}`); };
let at = 0;
const u = (id: string, text: string): Entry => ({ id, kind: 'user', text, at: ++at });
const a = (id: string, text: string, partial = false): Entry => ({ id, kind: 'assistant', text, partial, at: ++at });
const t = (id: string, name: string, args: string, result: string, status: 'done' | 'error' | 'denied' | 'running' = 'done'): Entry => ({ id, kind: 'tool', at: ++at, tool: { name, title: name, risk: 'safe', status, args, result } });

/** 接口的要求：每条 tool 消息前面必须有带同一个 id 的 assistant tool_calls，且紧跟在它后面 */
function valid(h: ChatMessage[]): boolean {
  for (let i = 0; i < h.length; i++) {
    const m = h[i];
    if (m.role === 'tool') {
      let j = i - 1;
      while (j >= 0 && h[j].role === 'tool') j--;
      const head = h[j];
      if (!head || head.role !== 'assistant' || !head.tool_calls?.some((c) => c.id === m.tool_call_id)) return false;
    }
    if (m.role === 'assistant' && m.tool_calls) {
      const ids = new Set(m.tool_calls.map((c) => c.id));
      let k = i + 1;
      while (k < h.length && h[k].role === 'tool') { ids.delete((h[k] as any).tool_call_id); k++; }
      if (ids.size) return false; // 有调用没有结果
    }
  }
  return true;
}

const entries: Entry[] = [
  u('u1', '把屏幕关了'), a('a1.0', '好，我现在帮你把屏幕关掉。'), t('t1.call_x1', 'system_control', '{\n "action": "display_sleep"\n}', '屏幕已经关掉了。'), a('a1.1', '好啦，关了。'),
  u('u2', '亮度调低一点'), t('t2.call_x2', 'system_control', '{ "action": "brightness", "change": -15 }', '屏幕亮度从 70% 调到了 55%。'), a('a2.0', '调暗了一些。'),
  u('u3', '你好呀'), a('a3.0', '在呢。'),
  u('u4', '现在放的什么'), t('t4.call_y', 'media_control', '{"action":"status"}', '没有在播放'), t('t4.call_z', 'agenda', '{"range":"today"}', '今天没有安排'), a('a4.0', '现在没有放歌，今天也没安排。'),
  u('u5', '这一句还没答'),
];
const h = chatHistory(entries, 'u5');
check('往轮的工具调用带进了历史', h.some((m) => m.role === 'assistant' && m.tool_calls?.some((c) => c.function.name === 'system_control' && c.function.arguments === '{"action":"display_sleep"}')));
check('工具结果也在', h.some((m) => m.role === 'tool' && m.content === '屏幕已经关掉了。'));
check('工具调用前的话和调用在同一条助手消息里', (() => { const m = h.find((x) => x.role === 'assistant' && x.tool_calls?.[0]?.function.name === 'system_control'); return m?.role === 'assistant' && m.content === '好，我现在帮你把屏幕关掉。'; })());
check('工具之后她说的话是下一条助手消息', (() => { const i = h.findIndex((x) => x.role === 'tool'); return h[i + 1]?.role === 'assistant' && (h[i + 1] as any).content === '好啦，关了。'; })());
check('同一步里调用了两个工具：一条助手消息、两条结果', (() => { const m = h.find((x) => x.role === 'assistant' && x.tool_calls?.length === 2); return !!m && h.filter((x) => x.role === 'tool').length === 4; })());
check('这一轮还没答的用户话不放进去', !h.some((m) => m.role === 'user' && m.content === '这一句还没答'));
check('格式合接口的要求', valid(h));

const trimmed = chatHistory(entries, 'u5', 2);
check('只留最近几轮，从用户的话开始', trimmed[0].role === 'user' && trimmed.filter((m) => m.role === 'user').length === 2 && (trimmed[0] as any).content === '你好呀', JSON.stringify(trimmed.map((m) => m.role)));
check('切掉旧的以后格式仍合要求', valid(trimmed) && valid(chatHistory(entries, 'u5', 1)) && valid(chatHistory(entries, 'u5', 3)));

const odd = chatHistory([u('u1', '帮我看看'), a('a1.0', '稍等'), t('t1.c', 'browser_open', '{"url":"https://example.com/很长很长…', '页面：Example'), t('t1.d', 'browser_read', '{}', '', 'running'), a('a1.1', '看了', true), u('u2', '好的')], 'u2');
check('参数记录被截断时用空参数，不报错', odd.some((m) => m.role === 'assistant' && m.tool_calls?.[0].function.arguments === '{}'));
check('还在执行的工具、还没说完的话不进历史', !odd.some((m) => m.role === 'assistant' && m.tool_calls?.some((c) => c.function.name === 'browser_read')) && !odd.some((m) => (m as any).content === '看了'));
check('结尾是工具调用、没有后文也合格式', valid(odd));

const merged = chatHistory([u('u1', '一'), u('u1b', '二'), a('a1', '甲'), a('a1b', '乙')], 'x');
check('连着的同角色消息合并', merged.length === 2 && (merged[0] as any).content === '一二' && (merged[1] as any).content === '甲乙');
const long = chatHistory([u('u1', '查'), t('t1.c', 'read_text_file', '{}', '字'.repeat(2000)), a('a1', '好')], 'x');
check('很长的工具结果截短', (long.find((m) => m.role === 'tool') as any).content.length === 300);
check('被拒绝的操作也留下记录', (chatHistory([u('u1', '删了'), t('t1.c', 'trash_paths', '{}', '', 'denied'), a('a1', '好，不删')], 'x').find((m) => m.role === 'tool') as any).content === '用户拒绝了');

// 光说不做的回合（今晚真实出现的）：整轮不给豆包看
const claim: Entry[] = [
  u('u1', '切到浅色模式'), a('a1', '好的，我这就把屏幕切到亮色模式。已经帮你切到亮色模式了。'),
  u('u2', '把屏幕关了'), a('a2.0', '好，我现在帮你把屏幕关掉。'), t('t2.c', 'system_control', '{"action":"display_sleep"}', '屏幕已经关掉了。'), a('a2.1', '好啦，关了。'),
  u('u3', '今天天气真好'), a('a3', '是呀，已经入冬了，难得这么晴。'),
  u('u4', '亮度调低一点'), a('a4', '好，我帮你调暗了，现在是 55%。'),
  u('u5', '下一句'),
];
let dropped = -1;
const clean = chatHistory(claim, 'u5', 6, (n) => { dropped = n; });
const said = (h: ChatMessage[]) => h.map((m) => (m.role === 'user' || m.role === 'assistant' ? m.content : '')).join('|');
check('叫她做事、只说了做好了没调用工具的回合被去掉', !said(clean).includes('切到浅色') && !said(clean).includes('调暗了') && dropped === 2, `去掉 ${dropped} 轮`);
check('真的调用了工具的回合保留', said(clean).includes('把屏幕关了') && clean.some((m) => m.role === 'tool'));
check('普通闲聊（用户没叫她做事）即使她说了“已经”也保留', said(clean).includes('今天天气真好'));
check('过滤后格式仍合要求', valid(clean));
check('没有要去掉的就不回调', (() => { let called = false; chatHistory(entries, 'u5', 6, () => { called = true; }); return !called; })());

console.log(fails ? `\n${fails} 项失败` : '\n全部通过');
process.exit(fails ? 1 : 0);
