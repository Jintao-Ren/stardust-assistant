import type { AppConfig } from '../config';
import type { ProviderInfo } from '../../shared/types';
import type { Provider } from '../pipeline/brains';

/** DeepSeek 余额低于这个（元）就提醒该充值了 */
export const LOW_BALANCE_CNY = 10;

type Balance = NonNullable<ProviderInfo['balance']>;

/** DeepSeek 查余额：GET /user/balance，只用 API Key；金额是字符串 */
export async function fetchDeepseekBalance(apiKey: string, fetchFn: typeof fetch = fetch): Promise<Balance> {
  const res = await fetchFn('https://api.deepseek.com/user/balance', { headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' }, signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`查询余额失败 HTTP ${res.status}`);
  const j: any = await res.json();
  const amounts = (Array.isArray(j.balance_infos) ? j.balance_infos : []).map((b: any) => ({ currency: String(b.currency ?? ''), total: String(b.total_balance ?? '0'), granted: String(b.granted_balance ?? '0'), toppedUp: String(b.topped_up_balance ?? '0') }));
  return { available: j.is_available !== false, amounts };
}

/** 余额够不够：不可用，或人民币总额低于阈值 */
export function balanceLevel(b?: Balance): 'ok' | 'low' | 'empty' | 'unknown' {
  if (!b) return 'unknown';
  if (!b.available) return 'empty';
  const cny = b.amounts.find((a) => a.currency === 'CNY');
  return cny && Number(cny.total) < LOW_BALANCE_CNY ? 'low' : 'ok';
}

const DEEPSEEK_URLS = { usage: 'https://platform.deepseek.com/usage', topUp: 'https://platform.deepseek.com/top_up' };
const VOLC_URLS = { ark: 'https://console.volcengine.com/ark', speech: 'https://console.volcengine.com/speech/service' };

/** 所有会花钱的接口：谁家的、怎么计费、余额（查得到的才有）、去哪里看 / 充 */
export function buildProviders(cfg: AppConfig, current: Provider, deepseek: { balance?: Balance; error?: string; checkedAt: number }): ProviderInfo[] {
  const out: ProviderInfo[] = [];
  if (cfg.dsh?.apiKey) out.push({
    id: 'deepseek', name: 'DeepSeek 开放平台', role: '主力大脑', active: current === 'deepseek',
    models: [cfg.dsh!.model ?? 'deepseek-v4-flash', 'deepseek-flash', 'deepseek-v4-pro'].filter((m, i, a) => a.indexOf(m) === i).join('、'),
    billing: '先充值、按用量扣费（输入输出按 token 计价）；账户里有充值余额和赠送余额，用完接口会报错。',
    links: [{ label: '用量', url: DEEPSEEK_URLS.usage }, { label: '充值', url: DEEPSEEK_URLS.topUp }],
    balance: deepseek.balance, level: deepseek.balance ? balanceLevel(deepseek.balance) as 'ok' | 'low' | 'empty' : undefined, error: deepseek.error, checkedAt: deepseek.checkedAt,
  });
  if (cfg.llm?.apiKey) {
    const ark = /volces\.com/.test(cfg.llm.baseUrl);
    out.push({
      id: 'llm', name: cfg.llm.name ?? (ark ? '火山方舟（豆包）' : '大模型（OpenAI 兼容）'), role: cfg.dsh?.apiKey ? '备用大脑' : '主力大脑', active: current === 'llm', models: cfg.llm.model,
      billing: ark ? '按 token 计费，在火山引擎控制台充值或购买资源包。' : '按 token 计费，计费方式和余额请到该服务商的控制台查看。',
      links: ark ? [{ label: '控制台', url: VOLC_URLS.ark }] : [],
      balanceNote: '这类接口没有统一的余额查询，余额和账单请到服务商控制台看。',
    });
  }
  out.push({
    id: 'voice', name: '火山语音（豆包）', role: '语音识别与合成', active: false, models: '流式识别 · 双向流式合成',
    billing: '识别按时长、合成按字数计费，用控制台里开通的资源包或后付费。',
    links: [{ label: '控制台', url: VOLC_URLS.speech }],
    balanceNote: '语音服务没有用 API Key 查余额的接口，额度请到控制台看。',
  });
  return out;
}

/** 页面只允许打开我们自己给出的这些地址 */
export const PROVIDER_URLS: string[] = [...Object.values(DEEPSEEK_URLS), ...Object.values(VOLC_URLS)];
