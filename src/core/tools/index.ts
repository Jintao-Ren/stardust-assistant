import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { ToolsConfig, ToolContext, Tool } from './types';
import { LOCKED_TOOLS, TOOL_GROUPS, TOOL_LABELS } from '../../shared/tool-labels';
import { builtinTools } from './builtin';
import { defaultReadRoots, defaultWriteRoots, expand } from './paths';
import { classifyExternal } from './external';

export type { Tool, ToolContext, ToolsConfig, Confirmation } from './types';

/** 只有陪伴型角色（小雯）才有的工具：别的角色不给 */
const COMPANION_ONLY: ReadonlySet<string> = new Set(['set_relation', 'end_meeting']);

export class ToolRegistry {
  readonly tools: Tool[];
  private readRoots: string[];
  private writeRoots: string[];
  /** 用户在“能力”里关掉的工具（存在 file 里，跨角色共享） */
  private disabled = new Set<string>();
  /** 当前角色能用的工具（陪伴型角色只给几样）；undefined = 全部 */
  private scope?: ReadonlySet<string>;

  constructor(private cfg: ToolsConfig = {}, private trash: (p: string) => Promise<void>, private file?: string) {
    this.tools = builtinTools({ allowShell: cfg.allowShell });
    this.readRoots = (cfg.readRoots ?? defaultReadRoots()).map(expand);
    this.writeRoots = (cfg.writeRoots ?? defaultWriteRoots()).map(expand);
    try { if (file && existsSync(file)) this.disabled = new Set(JSON.parse(readFileSync(file, 'utf8')).disabled ?? []); } catch { /* 坏了就全开 */ }
  }

  /** 给界面：中文名、分组、开没开，按分组排好 */
  info() {
    const group = (n: string) => { const i = TOOL_GROUPS.indexOf(TOOL_LABELS[n]?.group as never); return i < 0 ? TOOL_GROUPS.length : i; };
    const tools = this.tools
      .filter((t) => this.inScope(t.name))
      .map((t) => ({ name: t.name, label: TOOL_LABELS[t.name]?.label ?? t.name, group: TOOL_LABELS[t.name]?.group ?? '其他', description: t.description, risk: t.risk, enabled: this.enabled(t.name), locked: LOCKED_TOOLS.has(t.name) }))
      .sort((a, b) => group(a.name) - group(b.name));
    return { tools, readRoots: this.readRoots, writeRoots: this.writeRoots };
  }

  get(name: string) { return this.tools.find((t) => t.name === name); }

  /** 换角色时设：这个角色只能用哪些工具（不给 = 全部） */
  setScope(names?: readonly string[]) { this.scope = names ? new Set(names) : new Set(this.tools.map((t) => t.name).filter((n) => !COMPANION_ONLY.has(n))); }

  /** 当前角色会不会这个工具 */
  inScope(name: string) { return !this.scope || this.scope.has(name); }

  enabled(name: string) { return LOCKED_TOOLS.has(name) || !this.disabled.has(name); }

  /** 开关一个工具；返回是否真的变了 */
  setEnabled(name: string, on: boolean): boolean {
    if (!this.get(name) || LOCKED_TOOLS.has(name) || this.enabled(name) === on) return false;
    if (on) this.disabled.delete(name); else this.disabled.add(name);
    if (this.file) {
      try { mkdirSync(path.dirname(this.file), { recursive: true }); writeFileSync(this.file, JSON.stringify({ disabled: [...this.disabled] })); } catch (e) { console.error('[tools]', (e as Error).message); }
    }
    return true;
  }

  /** 关掉的工具的中文名（告诉模型别去用） */
  disabledLabels() { return this.tools.filter((t) => this.inScope(t.name) && !this.enabled(t.name)).map((t) => TOOL_LABELS[t.name]?.label ?? t.name); }

  /** 注册由会话本身实现的工具（例如换角色） */
  register(tool: Tool) { this.tools.push(tool); }

  /** DSH 自己执行的工具（自带、MCP）该放行、确认还是拒绝 */
  external(name: string, args: unknown) { return classifyExternal(name, args, this.readRoots, this.cfg.external); }

  /** OpenAI 兼容格式的工具声明（关掉的不给模型） */
  specs() {
    return this.tools.filter((t) => this.inScope(t.name) && this.enabled(t.name)).map((t) => ({ type: 'function' as const, function: { name: t.name, description: t.description, parameters: t.parameters } }));
  }

  context(signal: AbortSignal): ToolContext {
    return { readRoots: this.readRoots, writeRoots: this.writeRoots, trash: this.trash, signal };
  }
}
