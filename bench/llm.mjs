// LLM 首 token 延迟基准：node bench/llm.mjs [次数]
import { readFileSync } from 'node:fs';

const cfg = JSON.parse(readFileSync(new URL('../config/volc.local.json', import.meta.url), 'utf8')).llm;
const runs = Number(process.argv[2] ?? 5);
const prompts = ['你好，今天天气怎么样？', '用一句话介绍一下你自己。', '帮我想一个周末放松的计划，简短一点。', '1加1等于几？', '给我讲个很短的笑话。'];

async function once(prompt) {
  const t0 = performance.now();
  const res = await fetch(`${cfg.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
    body: JSON.stringify({
      model: cfg.model,
      stream: true,
      thinking: { type: process.env.THINKING ?? 'disabled' },
      messages: [{ role: 'system', content: '你是语音助手，用口语化的短句回答。' }, { role: 'user', content: prompt }],
    }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  let first = 0, text = '', buf = '';
  const dec = new TextDecoder();
  for await (const chunk of res.body) {
    buf += dec.decode(chunk, { stream: true });
    const lines = buf.split('\n'); buf = lines.pop();
    for (const l of lines) {
      if (!l.startsWith('data:') || l.includes('[DONE]')) continue;
      const d = JSON.parse(l.slice(5)).choices?.[0]?.delta?.content;
      if (d) { if (!first) first = performance.now() - t0; text += d; }
    }
  }
  return { ttft: first, total: performance.now() - t0, text };
}

const rs = [];
for (let i = 0; i < runs; i++) {
  const r = await once(prompts[i % prompts.length]);
  rs.push(r);
  console.log(`#${i + 1} 首token ${r.ttft.toFixed(0)}ms 总计 ${r.total.toFixed(0)}ms | ${r.text.slice(0, 40).replace(/\n/g, ' ')}`);
}
const t = rs.map((r) => r.ttft).sort((a, b) => a - b);
console.log(`模型 ${cfg.model} 首token 中位 ${t[Math.floor(t.length / 2)].toFixed(0)}ms 最小 ${t[0].toFixed(0)}ms 最大 ${t.at(-1).toFixed(0)}ms`);
