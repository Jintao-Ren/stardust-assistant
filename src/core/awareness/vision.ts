import { readFileSync, rmSync } from 'node:fs';
import { exec } from '../platform/exec';
import { bodyExtras, type LlmConfig } from '../llm/openai';
import type { AppConfig } from '../config';

/** 能看图的模型（名字认得出来的）：没单独配 vision 时，llm 是这类模型就直接用它看 */
const MULTIMODAL = /(doubao-seed|doubao-1[.-]5-vision|vision|[-_]vl\b|vl[-_]|\bvl\d|gpt-4o|gpt-4\.1|gpt-5|gemini|claude|qwen.*vl|glm-4\.?\d*v|kimi.*(vision|vl)|step-1v)/i;

/** 看截图用哪个模型：配置里的 vision 优先；vision: false 表示不看图（只用本机文字识别） */
export function visionConfig(cfg: AppConfig): LlmConfig | undefined {
  if (cfg.vision === false) return undefined;
  if (cfg.vision) return cfg.vision;
  return cfg.llm?.apiKey && MULTIMODAL.test(cfg.llm.model) ? cfg.llm : undefined;
}

export type DescribeImage = (file: string, question: string, hint: string, signal: AbortSignal) => Promise<string>;

const SYSTEM = '你在帮一个语音助手看用户电脑上的一个窗口截图，她要拿你说的跟用户讨论（比如一起改简历、看文档、查报错），她自己看不到图。按用户的问题，如实说出画面里的内容：' +
  '先一句话说这是什么（什么应用、什么页面、文档写到哪了）；再把和问题有关的内容原样抄出来（整段照抄，标题、条目、数字、报错都保留原文，不要改写成概括）；' +
  '问题关于排版、格式、样子时，说清版式（分几栏、标题层级、字体大小粗细、对齐、留白、颜色）；最后针对问题给一两句判断。' +
  '看不清或画面里没有的就说没看到，不要编造。中文，1000 字以内，不用 Markdown。';

/** 截图缩到长边 1600 像素、转 JPEG（省 token、快）；没有 sips 就原样发 PNG */
async function shrink(file: string): Promise<{ data: Buffer; mime: string }> {
  if (process.platform === 'darwin') {
    const out = file.replace(/\.png$/, '') + '.jpg';
    try {
      await exec('sips', ['-Z', '1600', '-s', 'format', 'jpeg', '-s', 'formatOptions', '75', file, '--out', out], 10_000);
      const data = readFileSync(out);
      return { data, mime: 'image/jpeg' };
    } catch { /* 用原图 */ } finally { rmSync(out, { force: true }); }
  }
  return { data: readFileSync(file), mime: 'image/png' };
}

/** 用 OpenAI 兼容接口（image_url）看一张截图，返回描述 */
export function imageDescriber(cfg: LlmConfig): DescribeImage {
  return async (file, question, hint, signal) => {
    const { data, mime } = await shrink(file);
    const res = await fetch(`${cfg.baseUrl.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
      body: JSON.stringify({
        model: cfg.model, max_tokens: 1600, ...bodyExtras(cfg),
        messages: [
          { role: 'system', content: SYSTEM },
          { role: 'user', content: [{ type: 'image_url', image_url: { url: `data:${mime};base64,${data.toString('base64')}` } }, { type: 'text', text: `窗口：${hint}\n用户的问题：${question || '这是什么'}` }] },
        ],
      }),
    });
    if (!res.ok) throw new Error(`看图失败 HTTP ${res.status}: ${(await res.text()).slice(0, 160)}`);
    const j = await res.json() as { choices?: { message?: { content?: string } }[] };
    const text = j.choices?.[0]?.message?.content?.trim();
    if (!text) throw new Error('看图模型没有回答');
    return text;
  };
}
