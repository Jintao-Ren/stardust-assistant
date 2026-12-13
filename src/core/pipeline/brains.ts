import type { AppConfig } from '../config';
import type { BrainOption } from '../../shared/types';

export type Provider = 'deepseek' | 'llm';
export interface Brain extends BrainOption { provider: Provider; model: string }

export const providerName = (cfg: AppConfig, p: Provider) => (p === 'deepseek' ? 'DeepSeek' : cfg.llm?.name ?? cfg.llm?.model ?? '大模型');

const DEEPSEEK_LABELS: Record<string, string> = {
  'deepseek-v4-flash': 'DeepSeek V4 Flash',
  'deepseek-flash': 'DeepSeek V4.1 Flash',
  'deepseek-v4-pro': 'DeepSeek V4 Pro（更强，较慢）',
};

/** 可选的大脑：配了 dsh 就有 DeepSeek 的几个模型（配置里的默认在前），配了 llm 再加上它；没配 dsh 时 llm 是唯一的，也是默认 */
export function brainOptions(cfg: AppConfig): Brain[] {
  const out: Brain[] = [];
  if (cfg.dsh?.apiKey) {
    const ds = [...new Set([cfg.dsh.model ?? 'deepseek-v4-flash', ...Object.keys(DEEPSEEK_LABELS)])];
    out.push(...ds.map((model) => ({ id: `deepseek:${model}`, provider: 'deepseek' as const, model, label: DEEPSEEK_LABELS[model] ?? model })));
  }
  if (cfg.llm?.apiKey) out.push({ id: `llm:${cfg.llm.model}`, provider: 'llm', model: cfg.llm.model, label: cfg.llm.name ? `${cfg.llm.name} ${cfg.llm.model}` : cfg.llm.model });
  return out;
}
