// DSH 插件：把 DeepSeek Harness 的 agent 通过本机 TCP（换行分隔 JSON）暴露给艾薇的语音流水线。
// SDK 通道只给整条消息，这里订阅 agent/assistant-stream 转发 text-delta，并提供 cancel（SDK 没有）。
//   入：{type:'prompt', sessionId, text}（该 id 在 DSH_HOME 里有存档就接着聊，没有就新建） | {type:'cancel', sessionId}
//       | {type:'context', text}                                  本轮动态上下文（记忆、情绪、时间），每次装配系统提示时读取
//       | {type:'tools', tools:[{name,description,parameters}]}   注册由客户端执行的代理工具（整体替换）
//       | {type:'tool-result', id, ok, text}                       代理工具的执行结果
//       | {type:'approval-result', id, allow, reason?}             对 DSH 自己执行的工具（自带工具、MCP）的决定
//       | {type:'compact', sessionId, minTokens}                   空闲时压缩历史：上下文过了 minTokens 才做；有人开口（prompt/cancel）立刻让路
//   出：{type:'delta', sessionId, text} | {type:'status', sessionId, status} | {type:'turn-end', sessionId, reason}
//       | {type:'tool-call', id, sessionId, name, args} | {type:'tool-abort', id} | {type:'error', message}
//       | {type:'approval', id, sessionId, name, args} | {type:'approval-abort', id}    DSH 自己的工具执行前先问艾薇
//       | {type:'log', sessionId, level, text, detail?}            会话里发生的事（请求、回复耗时与用量、工具、重试、回合结束），给艾薇的“日志”
import net from 'node:net';
import { randomUUID } from 'node:crypto';

export const name = 'ivy-voice-bridge';
export const inject = ['agents', 'tools', 'systemPrompt', 'sessions', 'compaction'];

export function apply(ctx) {
  const port = Number(process.env.IVY_BRIDGE_PORT ?? 0);
  const route = {
    provider: 'deepseek-official',
    model: process.env.IVY_MODEL ?? 'deepseek-v4-flash',
    reasoningEffort: process.env.IVY_EFFORT ?? 'off',
    maxTokens: Number(process.env.IVY_MAX_TOKENS ?? 400),
  };
  const clients = new Set();
  const handles = new Map(); // sessionId -> Promise<AgentHandle>
  const send = (o) => { const l = JSON.stringify(o) + '\n'; for (const c of clients) c.write(l); };
  const pending = new Map(); // 代理工具调用 id -> {resolve, reject}
  let toolDisposers = [];
  let proxyNames = new Set(); // 艾薇自己执行的工具：她那边已有风险分级和确认，这里不再问
  const approvals = new Map(); // 审批 id -> resolve
  let dynamicContext = '';
  const lastTokens = new Map(); // sessionId -> 最近一次请求的上下文 token（输入 + 缓存命中）
  const compacting = new Map(); // sessionId -> {ac, run} 正在进行的空闲压缩
  const sendLog = (sessionId, level, text, detail) => send({ type: 'log', sessionId, level, text: `[${sessionId}] ${text}`, detail });

  ctx.effect(() => ctx.systemPrompt.section({
    name: 'ivy:context',
    order: 5000,
    interpolate: false,
    text: () => dynamicContext,
  }));

  ctx.on('agent/assistant-stream', (e) => {
    const f = e.frame;
    if (f?.type === 'chunk' && f.chunk.type === 'text-delta') send({ type: 'delta', sessionId: sid(e.agent), text: f.chunk.text });
  });
  ctx.on('agent/status', ({ agent, status }) => send({ type: 'status', sessionId: sid(agent), status }));
  ctx.on('agent/error', ({ agent, error }) => send({ type: 'error', sessionId: sid(agent), message: String(error?.message ?? error) }));
  // 除了艾薇的代理工具，其他工具（DSH 自带、MCP）执行前一律问艾薇：由她按风险分级放行、口头确认或拒绝。
  // 艾薇没连上、没回答就拒绝（宁可做不成，也不能绕过确认）
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (proxyNames.has(exec.name)) return next();
    if (clients.size === 0 || exec.agent === undefined) return { kind: 'deny', reason: `工具 ${exec.name} 需要艾薇批准，但现在联系不上她` };
    const id = randomUUID();
    const answer = await new Promise((resolve) => {
      const onAbort = () => { approvals.delete(id); send({ type: 'approval-abort', id }); resolve(undefined); };
      if (exec.signal.aborted) return resolve(undefined);
      exec.signal.addEventListener('abort', onAbort, { once: true });
      approvals.set(id, (a) => { exec.signal.removeEventListener('abort', onAbort); approvals.delete(id); resolve(a); });
      send({ type: 'approval', id, sessionId: sid(exec.agent), name: exec.name, args: exec.arguments ?? {} });
    });
    if (answer === undefined) return { kind: 'cancel' };
    if (!answer.allow) return { kind: 'deny', reason: String(answer.reason ?? `用户没有同意使用 ${exec.name}`) };
    return next();
  }, { prepend: true });

  // ---------- 日志：把会话事件摘成一句话（附上原始数据）交给艾薇 ----------
  const clip = (v, n = 4000) => { const t = typeof v === 'string' ? v : JSON.stringify(v, null, 1); return t.length > n ? `${t.slice(0, n)}…` : t; };
  const failText = (f) => (f ? `${f.code ?? ''}${f.status ? ` ${f.status}` : ''}：${f.message ?? f}`.replace(/^：/, '') : '未知错误');
  const turnStart = new Map(), stepStart = new Map();
  function logEvent(sessionId, event) {
    const d = event.data ?? {};
    const log = (level, text, detail) => send({ type: 'log', sessionId, level, text: `[${sessionId}] ${text}`, detail: detail === undefined ? undefined : clip(detail) });
    switch (event.type) {
      case 'turn/start': turnStart.set(sessionId, event.time); break;
      case 'step/start': stepStart.set(sessionId, event.time); break;
      case 'request/header': {
        const c = d.header?.config ?? {};
        log('debug', `请求 ${c.model}（${c.provider}，推理 ${c.reasoningEffort ?? '默认'}，最多 ${c.maxTokens ?? '?'} tokens，${d.header?.tools?.length ?? 0} 个工具）`, { ...d.header, tools: d.header?.tools?.map((t) => t.name) });
        break;
      }
      case 'assistant/message': {
        const m = d.message ?? {}, u = d.usage ?? {};
        const text = (m.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('');
        const calls = (m.content ?? []).filter((b) => b.type === 'tool-call').map((b) => b.name);
        const t0 = stepStart.get(sessionId);
        const tc = (d.stream ?? []).find((x) => x.type === 'text-chunks');
        const first = tc ? tc.time0 + (tc.dt?.[0] ?? 0) : undefined;
        const timing = t0 ? `首字 ${first ? `${((first - t0) / 1000).toFixed(1)}s` : '—'}，共 ${((event.time - t0) / 1000).toFixed(1)}s` : '';
        if (u.inputTokens !== undefined) lastTokens.set(sessionId, u.inputTokens + (u.cacheReadTokens ?? 0));
        const usage = u.inputTokens !== undefined ? `输入 ${u.inputTokens} + 缓存命中 ${u.cacheReadTokens ?? 0} / 输出 ${u.outputTokens} tokens` : '';
        log('debug', `回复 ${text.length} 字${calls.length ? `，调用 ${calls.join('、')}` : ''}；${[timing, usage].filter(Boolean).join('；')}`, { model: m.source?.model, usage: u, text, toolCalls: (m.content ?? []).filter((b) => b.type === 'tool-call') });
        break;
      }
      case 'tool/result': {
        const m = d.message ?? {};
        const out = (m.content ?? []).map((b) => b.text ?? '').join('');
        log(m.isError ? 'warn' : 'debug', `工具结果${m.isError ? '（出错）' : ''}：${out.slice(0, 80)}`, out);
        break;
      }
      case 'compaction/end':
        if (d.error) log(/aborted/.test(d.error) ? 'debug' : 'warn', `压缩历史没成：${d.error}`);
        else log('info', '压缩了一次历史');
        break;
      case 'llm/retry': log('warn', `${d.provider} 请求失败（${failText(d.failure)}），${Math.round(d.delayMs ?? 0)}ms 后第 ${d.retry}/${d.maxRetries} 次重试`, d); break;
      case 'assistant/attempt': {
        const fin = (d.stream ?? []).map((x) => x.chunk).find((c) => c?.type === 'finish');
        if (fin?.reason?.kind === 'error') log('warn', `第 ${d.turn} 轮第 ${d.step} 步请求失败：${failText(fin.reason.failure)}`, fin.reason);
        break;
      }
      case 'turn/end': {
        const r = d.reason ?? {}, t0 = turnStart.get(sessionId);
        const took = t0 ? `，用时 ${((event.time - t0) / 1000).toFixed(1)}s` : '';
        if (r.kind === 'completed') log('debug', `第 ${d.turn} 轮完成${took}`);
        else if (r.kind === 'aborted') log('info', `第 ${d.turn} 轮被打断${took}`);
        else log('error', `第 ${d.turn} 轮异常结束：${r.kind}${r.error ? `（${failText(r.error)}）` : ''}${took}`, r);
        break;
      }
    }
  }

  ctx.on('session/event', (session, event) => {
    try { logEvent(alias.get(String(session.id)) ?? String(session.id), event); } catch (e) { process.stderr.write(`[ivy-bridge] 日志摘要失败：${e?.message ?? e}\n`); }
    if (event.type !== 'turn/end') return;
    const id = String(session.id);
    const done = () => send({ type: 'turn-end', sessionId: alias.get(id) ?? id, reason: event.data.reason?.kind });
    // 存档默认攒 200ms 才写盘：一轮说完马上退出（关应用、换角色）会丢掉最后这轮，下次启动她会把上一句再答一遍。先落盘再报结束
    Promise.resolve(ctx.sessions.flush(session)).catch((e) => process.stderr.write(`[ivy-bridge] 存档写盘失败：${e?.message ?? e}\n`)).finally(done);
  });

  // 实际会话 id → 艾薇用的 id：存档坏了只能换个新 id 新建，对外仍报原来的 id
  const alias = new Map();
  const sid = (agent) => { const id = String(agent.session.id); return alias.get(id) ?? id; };

  // 先接着上次的存档聊（跨重启），没有存档再新建
  async function open(sessionId) {
    try {
      const h = await ctx.agents.resume({ resumeSessionId: sessionId, agentOptions: route });
      process.stderr.write(`[ivy-bridge] 接着上次的会话 ${sessionId}\n`);
      return h;
    } catch (e) {
      try {
        return await ctx.agents.create({ sessionId, meta: { cwd: process.cwd() }, agentOptions: route });
      } catch (e2) {
        const fresh = `${sessionId}~${Date.now()}`;
        process.stderr.write(`[ivy-bridge] 会话 ${sessionId} 无法恢复（${e?.message ?? e}），也无法新建（${e2?.message ?? e2}），改用 ${fresh}\n`);
        alias.set(fresh, sessionId);
        return ctx.agents.create({ sessionId: fresh, meta: { cwd: process.cwd() }, agentOptions: route });
      }
    }
  }

  const handleFor = (sessionId) => {
    let h = handles.get(sessionId);
    if (!h) {
      h = open(sessionId);
      handles.set(sessionId, h);
      h.catch(() => handles.delete(sessionId));
    }
    return h;
  };

  function proxyTool(t) {
    return {
      name: t.name,
      description: t.description,
      parameters: t.parameters,
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      execute(args, exec) {
        return new Promise((resolve, reject) => {
          const id = randomUUID();
          const done = (fn, v) => { pending.delete(id); exec.signal.removeEventListener('abort', onAbort); fn(v); };
          // 不写“已取消”：常见情况是用户插了句话，操作本身还在继续做（结果会在下一轮的背景里给出）
          const onAbort = () => { send({ type: 'tool-abort', id }); done(reject, new Error('这一轮被用户的新话打断了；操作本身可能还在进行，以背景里给出的进展和结果为准')); };
          if (exec.signal.aborted) return reject(new Error('已取消'));
          exec.signal.addEventListener('abort', onAbort);
          pending.set(id, { resolve: (v) => done(resolve, v), reject: (e) => done(reject, e) });
          send({ type: 'tool-call', id, sessionId: sid(exec.agent), name: t.name, args });
        });
      },
    };
  }

  /**
   * 空闲时压缩：自动压缩发生在回合里、模型请求之前，一次要等十来秒，用户说完话只能干等；
   * 所以平时由艾薇在没人说话一阵后叫这里压。compactNow 会把除最后一条外的历史都压成摘要。
   */
  async function compactIdle(sessionId, minTokens) {
    if (compacting.has(sessionId)) return;
    if ((lastTokens.get(sessionId) ?? 0) < minTokens) { sendLog(sessionId, 'debug', `上下文 ${lastTokens.get(sessionId) ?? '未知'} tokens，还不用压缩`); return; }
    const h = await handles.get(sessionId)?.catch(() => undefined);
    if (!h || compacting.has(sessionId)) return;
    const ac = new AbortController(), t0 = Date.now(), before = lastTokens.get(sessionId);
    const run = (async () => {
      try {
        const r = await ctx.compaction.compactNow(h.agent, ac.signal);
        if (r) { lastTokens.delete(sessionId); sendLog(sessionId, 'info', `空闲时压缩历史：${r.shadowedSeqs.length} 条（约 ${r.shadowedTokenCount} tokens，压缩前上下文 ${before}），用时 ${((Date.now() - t0) / 1000).toFixed(1)}s`); }
      } catch (e) {
        sendLog(sessionId, ac.signal.aborted ? 'debug' : 'warn', ac.signal.aborted ? '有人开口，空闲压缩让路' : `空闲压缩失败：${e?.message ?? e}`);
      } finally { compacting.delete(sessionId); }
    })();
    compacting.set(sessionId, { ac, run });
  }

  async function onMessage(m) {
    if (m.type === 'context') { dynamicContext = String(m.text ?? ''); return; }
    if (m.type === 'tools') {
      for (const d of toolDisposers) d();
      toolDisposers = m.tools.map((t) => ctx.tools.register(proxyTool(t)));
      proxyNames = new Set(m.tools.map((t) => t.name));
      return;
    }
    if (m.type === 'approval-result') { approvals.get(m.id)?.({ allow: !!m.allow, reason: m.reason }); return; }
    if (m.type === 'tool-result') {
      const p = pending.get(m.id);
      if (m.ok) p?.resolve(String(m.text ?? '')); else p?.reject(new Error(String(m.text ?? '工具执行失败')));
      return;
    }
    if (m.type === 'compact') { compactIdle(m.sessionId, Number(m.minTokens ?? 0)); return; }
    // 有人开口：空闲压缩立刻让路（压缩期间进来的话要等它结束才开始）
    if (m.type === 'prompt' || m.type === 'cancel') {
      const c = compacting.get(m.sessionId);
      if (c) { c.ac.abort(); await c.run; }
    }
    if (m.type === 'prompt') {
      const h = await handleFor(m.sessionId);
      h.agent.followup({ id: randomUUID(), role: 'user', content: [{ type: 'text', text: m.text }], source: { kind: 'user' } });
    } else if (m.type === 'cancel') {
      const h = await handles.get(m.sessionId);
      h?.agent.cancel({ kind: 'user' });
    }
  }

  ctx.effect(() => {
    const server = net.createServer((sock) => {
      clients.add(sock);
      let buf = '';
      sock.on('data', (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i); buf = buf.slice(i + 1);
          if (line.trim()) { let m; try { m = JSON.parse(line); } catch { continue; } onMessage(m).catch((e) => send({ type: 'error', message: String(e?.message ?? e) })); }
        }
      });
      sock.on('close', () => {
        clients.delete(sock);
        if (clients.size === 0) for (const a of approvals.values()) a({ allow: false, reason: '和艾薇的连接断了' });
      });
      sock.on('error', () => clients.delete(sock));
    });
    server.listen(port, '127.0.0.1', () => process.stderr.write(`IVY_BRIDGE_PORT=${server.address().port}\n`));
    return () => {
      for (const p of pending.values()) p.reject(new Error('桥接已关闭'));
      for (const a of approvals.values()) a({ allow: false, reason: '桥接已关闭' });
      for (const d of toolDisposers) d();
      for (const c of clients) c.destroy();
      server.close();
    };
  });
}
