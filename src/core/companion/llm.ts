import type { LlmConfig } from '../llm/openai';
import { bodyExtras } from '../llm/openai';

export type ChatFn = (messages: { role: 'system' | 'user'; content: string }[], opts?: { maxTokens?: number }) => Promise<string>;

/** 非流式补全（关闭思考），用于每轮之后的异步整理，不在对话关键路径上。DeepSeek 额外要求 JSON 输出；别家靠提示词，解析时会去掉代码块围栏 */
function completion(url: string, apiKey: string, model: string, extra: Record<string, unknown>): ChatFn {
  const once = async (messages: Parameters<ChatFn>[0], opts?: Parameters<ChatFn>[1]) => {
    const res = await fetch(url, {
      method: 'POST',
      signal: AbortSignal.timeout(opts?.maxTokens && opts.maxTokens > 1000 ? 60_000 : 25_000),
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model, stream: false, max_tokens: opts?.maxTokens ?? 700, temperature: 0.3, messages, ...extra }),
    });
    if (!res.ok) throw Object.assign(new Error(`整理记忆失败 HTTP ${res.status}: ${(await res.text()).slice(0, 160)}`), { retry: res.status >= 500 || res.status === 429 });
    const j: any = await res.json().catch(() => null);
    const out = j?.choices?.[0]?.message?.content;
    if (typeof out !== 'string' || !out.trim()) throw Object.assign(new Error('整理记忆失败：返回为空'), { retry: true });
    return out;
  };
  // 服务端偶尔 5xx、超时、回空：隔 2 秒再试一次（都在后台，不挡对话）
  return async (messages, opts) => {
    try { return await once(messages, opts); } catch (e) {
      const err = e as Error & { retry?: boolean };
      if (!err.retry && err.name !== 'TimeoutError') throw err;
      await new Promise((r) => setTimeout(r, 2000));
      return once(messages, opts);
    }
  };
}

export function deepseekChat(cfg: { apiKey: string; model?: string }): ChatFn {
  return completion('https://api.deepseek.com/chat/completions', cfg.apiKey, cfg.model ?? 'deepseek-v4-flash', { thinking: { type: 'disabled' }, response_format: { type: 'json_object' } });
}

export function openaiChat(cfg: LlmConfig): ChatFn {
  return completion(`${cfg.baseUrl.replace(/\/$/, '')}/chat/completions`, cfg.apiKey, cfg.model, bodyExtras(cfg));
}
