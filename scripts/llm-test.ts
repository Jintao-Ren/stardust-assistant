// OpenAI 兼容大模型层（离线，本机起一个假服务）：请求体、流式解析、工具调用、配置校验、大脑选项。npm run e2e llm-test
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chatStream, bodyExtras, type LlmConfig } from '../src/core/llm/openai';
import { loadConfig, type AppConfig } from '../src/core/config';
import { brainOptions, providerName } from '../src/core/pipeline/brains';
import { buildProviders } from '../src/core/llm/billing';
import { openaiChat } from '../src/core/companion/llm';

let fails = 0;
const check = (ok: boolean, name: string, detail = '') => { if (!ok) fails++; console.log(`${ok ? '✓' : '✗'} ${name}${detail ? '：' + detail : ''}`); };

let lastBody: any, lastAuth = '', lastUrl = '';
const sse = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;
const server = createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    lastBody = JSON.parse(raw); lastAuth = String(req.headers.authorization); lastUrl = req.url ?? '';
    if (lastBody.stream === false) { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ choices: [{ message: { content: '{"ok":1}' } }] })); return; }
    res.setHeader('content-type', 'text/event-stream');
    if (lastBody.tools?.length) {
      // 工具调用的名字和参数分几块到
      res.write(sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'set_', arguments: '{"a"' } }] } }] }));
      res.write(sse({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'volume', arguments: ':1}' } }] } }] }));
    } else {
      res.write(sse({ choices: [{ delta: { content: '你' } }] }));
      res.write(sse({ choices: [{ delta: { content: '好' } }] }));
      res.write(sse({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 2 } }));
    }
    res.end('data: [DONE]\n\n');
  });
});
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/`;
const cfg: LlmConfig = { baseUrl: base, apiKey: 'sk-test', model: 'm1' };
const run = async (c: LlmConfig, tools: unknown[] = []) => { const out: any[] = []; for await (const ev of chatStream(c, [{ role: 'user', content: 'hi' }], new AbortController().signal, 400, tools)) out.push(ev); return out; };

console.log('── 请求与流式解析');
{
  const evs = await run(cfg);
  check(evs.filter((e) => 'text' in e).map((e) => e.text).join('') === '你好' && evs.some((e) => e.usage?.prompt_tokens === 5), '文本增量与 usage 解析');
  check(lastUrl === '/v1/chat/completions' && lastAuth === 'Bearer sk-test', 'baseUrl 末尾斜杠不影响路径，用 Bearer 鉴权');
  check(!('thinking' in lastBody) && lastBody.stream === true && lastBody.model === 'm1', '非火山的服务不带 thinking 参数（OpenAI 会拒绝未知参数）');
  const t = await run(cfg, [{ type: 'function', function: { name: 'set_volume' } }]);
  const calls = t.find((e) => 'toolCalls' in e)?.toolCalls;
  check(calls?.length === 1 && calls[0].id === 'c1' && calls[0].function.name === 'set_volume' && calls[0].function.arguments === '{"a":1}', '分块到达的工具调用拼成一个');
  await run({ ...cfg, extraBody: { thinking: { type: 'disabled' }, top_p: 0.5 } });
  check(lastBody.thinking?.type === 'disabled' && lastBody.top_p === 0.5, 'extraBody 并入请求体');
  await run({ ...cfg, baseUrl: base, extraBody: {} });
  check(!('thinking' in lastBody), 'extraBody 配成空对象就什么都不加');
  check(bodyExtras({ ...cfg, baseUrl: 'https://ark.cn-beijing.volces.com/api/v3' }).thinking !== undefined, '火山方舟没配 extraBody 默认关闭深度思考（兼容旧配置）');
  check(Object.keys(bodyExtras({ ...cfg, baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', extraBody: {} })).length === 0, '火山方舟显式配了 extraBody 就听配置的');
  const chat = openaiChat(cfg);
  check(await chat([{ role: 'user', content: 'x' }]) === '{"ok":1}' && lastBody.stream === false && !('response_format' in lastBody), '整理记忆：非流式补全，通用服务不强求 response_format');
}
server.close();

console.log('\n── 配置校验与大脑选项');
{
  const dir = mkdtempSync(path.join(tmpdir(), 'llm-'));
  const speech = { asr: { url: 'u', resourceId: 'r', apiKey: 'a' }, tts: { url: 'u', resourceId: 'r', apiKey: 'a' } };
  const load = (o: object) => { const f = path.join(dir, 'c.json'); writeFileSync(f, JSON.stringify({ ...speech, ...o })); try { return { cfg: loadConfig(f) }; } catch (e) { return { err: (e as Error).message }; } };
  check(!!load({ llm: { baseUrl: 'http://x/v1', apiKey: 'k', model: 'm' } }).cfg, '只配 llm、不配 dsh 可以启动');
  check(!!load({ dsh: { apiKey: 'k' } }).cfg, '只配 dsh 照旧可以启动');
  check(!!load({}).err?.includes('llm'), '两个都没配：报错并提示填 llm');
  check(!!load({ llm: { apiKey: 'k', model: 'm' } }).err?.includes('baseUrl'), 'llm 缺 baseUrl 报错');
  const only = load({ llm: { name: '通义千问', baseUrl: 'http://x/v1', apiKey: 'k', model: 'qwen-plus' } }).cfg as AppConfig;
  const bs = brainOptions(only);
  check(bs.length === 1 && bs[0].id === 'llm:qwen-plus' && bs[0].provider === 'llm' && bs[0].label === '通义千问 qwen-plus', '只配 llm：它是唯一的大脑，也是默认');
  check(providerName(only, 'llm') === '通义千问' && providerName({ ...only, llm: { ...only.llm!, name: undefined } }, 'llm') === 'qwen-plus', '大脑名字：优先 name，其次模型名');
  const both = { ...only, dsh: { apiKey: 'k' } } as AppConfig;
  const bb = brainOptions(both);
  check(bb[0].provider === 'deepseek' && bb[bb.length - 1].provider === 'llm', '两个都配：DeepSeek 在前当默认，llm 是备选');
  const ps = buildProviders(only, 'llm', { checkedAt: 1 });
  check(ps.map((p) => p.id).join() === 'llm,voice' && ps[0].role === '主力大脑' && ps[0].name === '通义千问', '没配 dsh：计费页只列 llm 和语音，llm 是主力');
  check(buildProviders(both, 'deepseek', { checkedAt: 1 }).find((p) => p.id === 'llm')?.role === '备用大脑', '两个都配：llm 是备用');
}

// 讲长故事时回复被长度上限截断：接着说完，听起来连着
{
  const bodies: any[] = [];
  const srv = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const b = JSON.parse(raw); bodies.push(b);
      res.setHeader('content-type', 'text/event-stream');
      if (bodies.length === 1) { res.write(sse({ choices: [{ delta: { content: '大灰狼来了。他先摸' } }] })); res.write(sse({ choices: [{ delta: {}, finish_reason: 'length' }] })); }
      else { res.write(sse({ choices: [{ delta: { content: '到老大的房子门口。' } }] })); res.write(sse({ choices: [{ delta: {}, finish_reason: 'stop' }] })); }
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const { LlmBrain } = await import('../src/core/llm/openai');
  const logs: string[] = [];
  const brain = new LlmBrain({ baseUrl: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/v1/`, apiKey: 'k', model: 'm' }, () => [], (lv, t) => logs.push(`${lv}:${t}`));
  let out = '';
  for await (const ev of brain.turn([{ role: 'user', content: '讲故事' }], new AbortController().signal)) if ('delta' in ev) out += ev.delta;
  srv.close();
  check(out === '大灰狼来了。他先摸到老大的房子门口。', '被长度上限截断后接着说完，两段连成一句', out);
  check(bodies[0].max_tokens === 1200, '默认每步上限 1200 token', String(bodies[0].max_tokens));
  const last = bodies[1]?.messages ?? [];
  check(last.at(-2)?.role === 'assistant' && last.at(-2)?.content === '大灰狼来了。他先摸' && /接着往下说/.test(last.at(-1)?.content ?? ''), '续说时带上已说的半句并要求接着说');
  check(logs.some((l) => l.startsWith('warn:') && l.includes('截断')), '截断记进日志');
}

console.log(fails ? `\n${fails} 项失败` : '\n全部通过');
process.exit(fails ? 1 : 0);
