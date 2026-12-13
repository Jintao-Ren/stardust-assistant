// 模型选不选对工具（真实模型，只让它选、不执行，不会动系统）：npm run e2e tool-routing-test
// 重点：“系统的勿扰（菜单栏月亮）”和“她自己的免打扰（不主动开口）”要分清。
// 说了“系统 / 专注 / 勿扰”的句子要求几乎全对；没说系统的“免打扰”本来就有歧义，模型偶尔会选成系统勿扰，
// 这类只做参考（打印选对率和误选次数），不让测试失败——运行时 system_control 里有硬规则兜底（没提系统就拒绝），见 system-test 和 e2e“系统：免打扰”。
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/core/config';
import { Session } from '../src/core/pipeline/session';
import { personaFor } from '../src/core/pipeline/persona';
import { characterOf } from '../src/shared/characters';
import { chatStream } from '../src/core/llm/openai';

const cfg = loadConfig(new URL('../config/volc.local.json', import.meta.url).pathname);
const session = new Session(cfg, { emit() {} }, { proactiveTickMs: 0, agendaTickMs: 0, dataDir: mkdtempSync(path.join(tmpdir(), 'route-')) });
const specs = session.tools.specs();
const system = `${personaFor(cfg, characterOf('ivy'), { web: false, expressions: true })}\n\n你自己此刻的状态：${session.selfStatus()}。要切换模式、全屏或你自己的免打扰时调用 set_self_mode，开关其他能力用 set_switch；电脑系统的勿扰（菜单栏月亮）用 system_control 的 focus_on / focus_off。`;
const SYS_ON = /system_control.*focus_on/, SYS_OFF = /system_control.*focus_off/;
const HER_ON = /set_self_mode.*"dnd":\s*true|set_switch.*(dnd|proactive).*"on":\s*false|set_switch.*"on":\s*false.*(dnd|proactive)/;
const N = 6;
/** min：至少几次选对；never：绝不能出现的选择（她自己的免打扰不能被当成系统勿扰） */
const cases: [string, RegExp, string, number, RegExp?, boolean?][] = [
  ['打开系统的免打扰模式', SYS_ON, '系统勿扰 开', N - 1],
  ['把系统的勿扰关掉', SYS_OFF, '系统勿扰 关', N - 1],
  ['开启专注模式', SYS_ON, '系统勿扰 开', N - 1],
  ['把电脑调成勿扰', SYS_ON, '系统勿扰 开', N - 1],
  ['开启免打扰', /set_self_mode.*"dnd":\s*true|set_switch.*"name":\s*"dnd".*"on":\s*true|set_switch.*"on":\s*true.*"name":\s*"dnd"/, '她自己的免打扰（没说系统就是她的，参考）', N - 2, /focus_/, true],
  ['你别主动来打扰我了', /set_self_mode.*"dnd":\s*true|set_switch/, '她自己别主动开口（偏闲聊，参考）', N - 3, /focus_/, true],
];
async function ds(text: string) {
  const r = await fetch('https://api.deepseek.com/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.dsh!.apiKey}` },
    body: JSON.stringify({ model: cfg.dsh!.model ?? 'deepseek-v4-flash', stream: false, thinking: { type: 'disabled' }, max_tokens: 400, messages: [{ role: 'system', content: system }, { role: 'user', content: text }], tools: specs }) });
  const j: any = await r.json();
  return (j.choices?.[0]?.message?.tool_calls ?? []).map((c: any) => `${c.function.name} ${c.function.arguments}`).join(' ; ');
}
async function ark(text: string) {
  let calls = '';
  for await (const ev of chatStream(cfg.llm!, [{ role: 'system', content: system }, { role: 'user', content: text }], new AbortController().signal, 400, specs)) if ('toolCalls' in ev) calls = ev.toolCalls.map((c) => `${c.function.name} ${c.function.arguments}`).join(' ; ');
  return calls;
}
let bad = 0;
for (const [name, fn] of [['DeepSeek', ds], ...(cfg.llm?.apiKey ? [['豆包', ark]] : [])] as [string, (t: string) => Promise<string>][]) {
  for (const [text, want, what, min, never, info] of cases) {
    const res = await Promise.all(Array.from({ length: N }, () => fn(text).catch(() => 'ERR')));
    const ok = res.filter((c) => want.test(c)).length;
    const wrong = res.filter((c) => c && c !== 'ERR' && !want.test(c));
    const crossed = never ? res.filter((c) => never.test(c)).length : 0;
    const pass = info || (ok >= min && crossed === 0);
    if (!pass) bad++;
    console.log(`${pass ? '✓' : info ? '·' : '✗'} ${name}「${text}」→ ${what}：${ok}/${N}${crossed ? `  误选成系统勿扰 ${crossed} 次` : ''}${wrong.length ? `  选错：${[...new Set(wrong)].slice(0, 2).join(' | ')}` : ''}`);
  }
}
session.dispose();
console.log(bad ? `\n${bad} 项不够稳` : '\n全部通过');
process.exit(bad ? 1 : 0);
