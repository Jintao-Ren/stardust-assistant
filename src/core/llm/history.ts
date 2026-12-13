import type { Entry } from '../../shared/types';
import type { ChatMessage } from './openai';

/** 用户这句话是在叫她做一件事（不是闲聊、提问） */
const ACTION_REQUEST = /(调|切换|切到|切成|关|开|点亮|亮屏|放|播放|暂停|继续|下一首|上一首|换|设置|设成|静音|音量|亮度|模式|休眠|提醒|记一下|记下|加个|删|取消|打开|退出|全屏)/;
/** 她的回答在说“做好了” */
const CLAIMS_DONE = /(已经|好啦|好了|搞定|弄好|调好|调到|切到|切换到|关掉了|关了|关上了|点亮了|亮起来了|打开了|放上了|帮你.{0,8}了|成功了|完成了)/;

/**
 * 去掉“叫她做事 → 她只说了做好了、却没有任何工具调用”的回合（用户的话和她的回答一起去掉）。
 * 判断得宽一点没关系：误删一轮普通对话，只是少看一点上文；留一轮说了不做的，会把后面带坏。
 */
export function withoutFalseClaims(entries: Entry[]): Entry[] {
  const drop = new Set<Entry>();
  let turn: Entry[] = [];
  const close = () => {
    const user = turn.find((e) => e.kind === 'user'), say = turn.filter((e) => e.kind === 'assistant' && !e.partial).map((e) => e.text ?? '').join('');
    if (user && !turn.some((e) => e.kind === 'tool') && ACTION_REQUEST.test(user.text ?? '') && CLAIMS_DONE.test(say)) for (const e of turn) drop.add(e);
    turn = [];
  };
  for (const e of entries) { if (e.kind === 'user') close(); turn.push(e); }
  close();
  return entries.filter((e) => !drop.has(e));
}

/** 工具结果在历史里留多长（往轮的细节，够模型知道“做过、结果怎样”就行） */
const RESULT_KEEP = 300;

/**
 * 把时间线（对话记录 + 工具调用记录）整理成给豆包看的历史：用户的话、她说的话，**以及她用过的工具和结果**，按标准的 tool_calls / tool 消息写。
 *
 * 为什么必须带工具调用：只给文字的话，历史里全是“好的，我帮你关掉了”，没有任何工具调用，豆包会照着学，
 * 之后只说“已经帮你调好了”却什么都没做（实测同样的话，没有历史时调用成功率 100%，只带文字历史时只有 30%）。
 *
 * 还要把“说做好了其实没调用工具”的回合过滤掉（falseClaims）：这类回答留在历史里，豆包会更爱光说不做，一错就越错越多
 * （实测：历史里留着 4 轮这样的回答，调对工具的比例只有 34%；去掉就是 100%）。
 *
 * excludeId：这一轮用户的话（还没答），不放进去。maxTurns：只留最近几轮（以用户的话为界切，不会把一次工具调用和它的结果拆开）。
 * onDrop：过滤掉了几轮（日志用）。
 */
export function chatHistory(entries: Entry[], excludeId: string, maxTurns = 6, onDrop?: (n: number) => void): ChatMessage[] {
  const kept = withoutFalseClaims(entries);
  if (onDrop && kept.length < entries.length) onDrop(entries.filter((e) => e.kind === 'user' && !kept.includes(e)).length);
  entries = kept;
  const out: ChatMessage[] = [];
  let text = '';
  let calls: { id: string; name: string; args: string; result: string }[] = [];
  const flush = () => {
    if (calls.length) {
      out.push({ role: 'assistant', content: text, tool_calls: calls.map((c) => ({ id: c.id, type: 'function' as const, function: { name: c.name, arguments: c.args } })) });
      for (const c of calls) out.push({ role: 'tool', tool_call_id: c.id, content: c.result });
    } else if (text.trim()) out.push({ role: 'assistant', content: text });
    text = ''; calls = [];
  };
  for (const e of entries) {
    if (e.partial || e.id === excludeId) continue;
    if (e.kind === 'user') {
      if (!e.text) continue;
      flush();
      const last = out.at(-1);
      if (last?.role === 'user') last.content += e.text; else out.push({ role: 'user', content: e.text });
    } else if (e.kind === 'assistant') {
      if (!e.text) continue;
      if (calls.length) flush(); // 工具调用之后她又说话了：这是下一条助手消息
      text += e.text;
    } else if (e.kind === 'tool' && e.tool && e.tool.status !== 'running' && e.tool.status !== 'waiting') {
      let args = '{}';
      try { args = JSON.stringify(JSON.parse(e.tool.args || '{}')); } catch { /* 参数记录被截断了：不影响历史，调用本身记着就行 */ }
      const result = (e.tool.result ?? '').slice(0, RESULT_KEEP) || (e.tool.status === 'denied' ? '用户拒绝了' : '（没有结果）');
      calls.push({ id: `call_${e.id.replace(/[^A-Za-z0-9_]/g, '_')}`, name: e.tool.name, args, result });
    }
  }
  flush();
  // 只留最近 maxTurns 轮，从用户的话开始（不能从工具消息中间开始，接口会报错）
  const users = out.flatMap((m, i) => (m.role === 'user' ? [i] : []));
  return users.length > maxTurns ? out.slice(users[users.length - maxTurns]) : out;
}
