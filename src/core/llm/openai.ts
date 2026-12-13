import type { LogEntry, ToolCall } from '../../shared/types';
import type { TurnEvent } from '../dsh/bridge';

/** OpenAI 兼容接口（DeepSeek、火山方舟、通义、智谱、Kimi、OpenAI、Ollama 等）。extraBody 并入请求体，传各家的非标准参数 */
export interface LlmConfig {
  name?: string; baseUrl: string; apiKey: string; model: string; extraBody?: Record<string, unknown>;
  /** 每一步回复最多多少 token，默认 1200。平常一两句话用不完；讲故事、多角色演绎（带声音标签）会长一些，太小会讲到一半断掉 */
  maxTokens?: number;
}

/** 每一步回复默认最多多少 token */
export const DEFAULT_MAX_TOKENS = 1200;
/** 被长度上限截断时，最多让它接着说几次 */
const MAX_CONTINUES = 2;

/** 语音场景必须关深度思考，否则首字要 10 秒以上。火山方舟没配 extraBody 时默认关掉；别家的参数各不相同，不乱加 */
export function bodyExtras(cfg: LlmConfig): Record<string, unknown> {
  if (cfg.extraBody) return cfg.extraBody;
  return /volces\.com/.test(cfg.baseUrl) ? { thinking: { type: 'disabled' } } : {};
}

export type ChatMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string; tool_calls?: ToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };

export interface ChatUsage { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } }
export type ChatEvent = { text: string } | { toolCalls: ToolCall[] } | { usage: ChatUsage } | { truncated: true };

/** 一轮里最多来回几步（每步可能调用工具） */
const MAX_STEPS = 8;

/** 流式聊天，产出文本增量与工具调用。语音场景关闭深度思考，否则首字要 10 秒以上 */
export async function* chatStream(cfg: LlmConfig, messages: ChatMessage[], signal: AbortSignal, maxTokens = 400, tools: unknown[] = []): AsyncGenerator<ChatEvent> {
  const res = await fetch(`${cfg.baseUrl.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
    body: JSON.stringify({ model: cfg.model, stream: true, max_tokens: maxTokens, stream_options: { include_usage: true }, messages, ...(tools.length ? { tools } : {}), ...bodyExtras(cfg) }),
  });
  if (!res.ok) throw new Error(`${cfg.name ?? cfg.model} HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const calls: ToolCall[] = [];
  const dec = new TextDecoder();
  let buf = '';
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    buf += dec.decode(chunk, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop()!;
    for (const l of lines) {
      if (!l.startsWith('data:') || l.includes('[DONE]')) continue;
      const j = JSON.parse(l.slice(5));
      if (j.usage) yield { usage: j.usage as ChatUsage };
      if (j.choices?.[0]?.finish_reason === 'length') yield { truncated: true };
      const delta = j.choices?.[0]?.delta;
      if (!delta) continue;
      if (delta.content) yield { text: delta.content as string };
      for (const tc of delta.tool_calls ?? []) {
        const c = (calls[tc.index ?? 0] ??= { id: '', type: 'function', function: { name: '', arguments: '' } });
        if (tc.id) c.id = tc.id;
        if (tc.function?.name) c.function.name += tc.function.name;
        if (tc.function?.arguments) c.function.arguments += tc.function.arguments;
      }
    }
  }
  const done = calls.filter(Boolean).map((c, i) => ({ ...c, id: c.id || `call_${Date.now()}_${i}` }));
  if (done.length) yield { toolCalls: done };
}

/**
 * OpenAI 兼容模型当大脑：和 DshBridge 一样产出 TurnEvent（文本增量、工具调用），工具由会话执行后经 toolResult 交回。
 * 只有艾薇自己的工具（DSH 自带的联网查询、MCP 用不了）；历史由调用方给（文字记录，不含往轮的工具细节）。
 */
export class LlmBrain {
  private pending = new Map<string, (text: string) => void>();

  constructor(private cfg: LlmConfig, private tools: () => unknown[], private log: (level: LogEntry['level'], text: string, detail?: string) => void = () => {}) {}

  get model() { return this.cfg.model; }

  async *turn(messages: ChatMessage[], signal: AbortSignal, maxTokens = this.cfg.maxTokens ?? DEFAULT_MAX_TOKENS): AsyncGenerator<TurnEvent> {
    const msgs = [...messages];
    let continues = 0;
    for (let step = 0; step < MAX_STEPS; step++) {
      let text = '';
      let calls: ToolCall[] = [];
      let usage: ChatUsage = {};
      let truncated = false;
      const tools = this.tools();
      const t0 = performance.now();
      let first = 0;
      this.log('debug', `第 ${step + 1} 步请求 ${this.cfg.model}（${msgs.length} 条消息，${tools.length} 个工具）`);
      for await (const ev of chatStream(this.cfg, msgs, signal, maxTokens, tools)) {
        if ('text' in ev) { first ||= performance.now(); text += ev.text; yield { delta: ev.text }; } else if ('usage' in ev) usage = ev.usage; else if ('truncated' in ev) truncated = true; else calls = ev.toolCalls;
      }
      const sec = (t: number) => ((t - t0) / 1000).toFixed(1);
      const used = usage.prompt_tokens !== undefined ? `；输入 ${usage.prompt_tokens}（其中缓存命中 ${usage.prompt_tokens_details?.cached_tokens ?? 0}）/ 输出 ${usage.completion_tokens} tokens` : '';
      this.log('debug', `回复 ${text.length} 字${calls.length ? `，调用 ${calls.map((c) => c.function.name).join('、')}` : ''}；首字 ${first ? `${sec(first)}s` : '—'}，共 ${sec(performance.now())}s${used}`, JSON.stringify({ model: this.cfg.model, usage, text, toolCalls: calls }, null, 1));
      if (signal.aborted) return;
      // 话说到一半被长度上限截断（讲长故事时）：让它从断开的地方接着说，听起来是连着的
      if (truncated && !calls.length && text && continues < MAX_CONTINUES) {
        continues++;
        this.log('warn', `回复到了 ${maxTokens} token 的上限被截断，让${this.cfg.model}接着说（第 ${continues} 次）`);
        msgs.push({ role: 'assistant', content: text });
        msgs.push({ role: 'user', content: '〔系统：你刚才的话因为长度限制断在了半句，请从断开的地方直接接着往下说，不要重复已经说过的内容，也不要提到被打断，尽快把它说完。〕' });
        continue;
      }
      if (!calls.length) return;
      msgs.push({ role: 'assistant', content: text, tool_calls: calls });
      for (const c of calls) {
        const result = new Promise<string>((r) => this.pending.set(c.id, r));
        let args: unknown = {};
        try { args = JSON.parse(c.function.arguments || '{}'); } catch { /* 坏参数交给工具自己报错 */ }
        yield { toolCall: { id: c.id, name: c.function.name, args } };
        const content = await Promise.race([result, new Promise<string>((r) => signal.addEventListener('abort', () => r(''), { once: true }))]);
        this.pending.delete(c.id);
        if (signal.aborted) return;
        this.log('debug', `工具结果：${content.slice(0, 80)}`, content.slice(0, 4000));
        msgs.push({ role: 'tool', tool_call_id: c.id, content });
      }
    }
  }

  /** 交回工具结果；不是这里发出的调用返回 false */
  toolResult(id: string, ok: boolean, text: string): boolean {
    const r = this.pending.get(id);
    if (!r) return false;
    r(ok ? text : `错误：${text}`);
    return true;
  }
}
