import type { ToolRisk } from '../../shared/types';

export interface ToolsConfig {
  /** 可读取的根目录，默认是用户主目录（敏感目录除外） */
  readRoots?: string[];
  /** 可修改的根目录，默认是 桌面 / 文稿 / 下载 */
  writeRoots?: string[];
  /** 是否开放 run_shell。默认关闭 */
  allowShell?: boolean;
  /**
   * DSH 自己执行的工具（自带工具、MCP 服务器的工具）的规则：safe 直接用、confirm 先口头确认、deny 禁用。
   * 键是完整工具名（mcp__github__create_issue）、某个 MCP 服务器（mcp__github）或 *。没配置的 MCP 工具一律先确认。
   */
  external?: Record<string, 'safe' | 'confirm' | 'deny'>;
  /** 联网查询（web_search 搜索、web_fetch 读网页），默认开；关掉后她只能用自己的浏览器上网 */
  web?: boolean;
}

export interface ToolContext {
  readRoots: string[];
  writeRoots: string[];
  /** 移到废纸篓（主进程注入 shell.trashItem） */
  trash(path: string): Promise<void>;
  signal: AbortSignal;
}

export interface Confirmation {
  /** 语音里说出来的确认问题，要简短 */
  speech: string;
  /** 界面上显示的详细内容 */
  detail: string;
}

export interface Tool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  risk: ToolRisk;
  /** 界面上显示的进度文字 */
  title(args: any): string;
  /** safe 以外的工具必须提供确认内容 */
  confirmation?(args: any, ctx: ToolContext): Confirmation;
  run(args: any, ctx: ToolContext): Promise<string>;
}
