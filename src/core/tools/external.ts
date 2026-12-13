import path from 'node:path';
import { checkRead, display } from './paths';

/**
 * 不由艾薇执行、而由 DSH 自己执行的工具（DSH 自带工具、MCP 服务器的工具）的风险判断。
 * DSH 在执行前经 ivy-bridge 问艾薇；这里决定直接放行、先口头确认，还是拒绝。
 */
export type ExternalRule = 'safe' | 'confirm' | 'deny';

export interface ExternalDecision {
  rule: ExternalRule;
  /** 拒绝时告诉模型的原因 */
  reason?: string;
  /** 需要确认时念给用户听的问题 */
  speech?: string;
  /** 界面上显示的详细内容 */
  detail?: string;
}


/** MCP 工具名是 mcp__<服务器>__<工具> */
export function parseMcpName(name: string): { server: string; tool: string } | undefined {
  const m = /^mcp__([A-Za-z0-9_-]+?)__(.+)$/.exec(name);
  return m ? { server: m[1], tool: m[2] } : undefined;
}

/**
 * rules 的键：完整工具名（mcp__github__create_issue）、某个 MCP 服务器（mcp__github）或 *；越具体越优先。
 * 没配置时：DSH 自带的两个工具按下面的内置规则，MCP 和其他未知工具一律先确认。
 */
export function classifyExternal(name: string, args: any, readRoots: string[], rules: Record<string, ExternalRule> = {}): ExternalDecision {
  const detail = `${name}\n${JSON.stringify(args ?? {}, null, 1).slice(0, 800)}`;
  const mcp = parseMcpName(name);
  const rule = rules[name] ?? (mcp ? rules[`mcp__${mcp.server}`] : undefined) ?? rules['*'];
  if (rule === 'deny') return { rule, reason: `工具 ${name} 被用户的设置禁用了` };
  if (rule === 'safe') return { rule };
  if (rule === undefined) {
    if (name === 'working_directory') return { rule: 'safe' }; // 只是查看或切换 DSH 自己的工作目录
    if (name === 'web_search' || name === 'web_fetch') return { rule: 'safe' }; // 查公开信息，不碰电脑上的东西
    if (name === 'read_image') return readImage(args, readRoots);
  }
  const speech = mcp ? `要用 ${mcp.server} 的 ${mcp.tool} 吗？` : `要用 ${name} 这个工具吗？`;
  return { rule: 'confirm', speech, detail };
}

/** 读图片和读文件一样受可读目录与敏感目录限制（DSH 自己不管这些） */
function readImage(args: any, readRoots: string[]): ExternalDecision {
  const p = String(args?.file_path ?? '');
  if (!p.startsWith('/') && !p.startsWith('~')) return { rule: 'deny', reason: '读图片需要给出完整路径（以 / 或 ~ 开头）' };
  try {
    const abs = checkRead(p, readRoots);
    return { rule: 'safe', detail: display(abs) };
  } catch (e) {
    return { rule: 'deny', reason: (e as Error).message || `不能读取 ${path.basename(p)}` };
  }
}
