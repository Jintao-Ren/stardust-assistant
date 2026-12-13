/** 系统「提醒事项」「日历」的读写，经原生日程助手（macOS 见 native/IvyCalendar.swift） */

export interface Reminder { id: string; title: string; list: string; completed: boolean; due?: string; notes?: string; priority?: number }
export interface CalEvent { id: string; title: string; calendar: string; allDay: boolean; start: string; end: string; location?: string; notes?: string }
export interface Agenda { events?: CalEvent[]; reminders?: Reminder[]; overdue?: Reminder[]; undated?: Reminder[] }

export class CalendarError extends Error {
  constructor(message: string, readonly code = 'error') { super(message); }
}

/** 本地时间 → "yyyy-MM-dd HH:mm" */
export const fmtMinute = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
/** "yyyy-MM-dd HH:mm" / "yyyy-MM-dd" → 本地时间 */
export function parseLocal(s?: string): Date | undefined {
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2}))?$/.exec((s ?? '').trim());
  return m ? new Date(+m[1], +m[2] - 1, +m[3], +(m[4] ?? 0), +(m[5] ?? 0)) : undefined;
}

/**
 * 怎么调到原生日程助手：给命令名和 JSON 参数，返回助手的输出（最后一行是 {ok, data | error, code}）。
 * 命令和输出格式各平台一样，只是助手的启动方式不同（macOS 是 bin/IvyCalendar.app）
 */
export interface CalendarTransport {
  available(): boolean;
  run(cmd: string, args: string, timeoutMs: number): Promise<string>;
}

export class CalendarHelper {
  constructor(private transport: CalendarTransport) {}

  get available() { return this.transport.available(); }

  /** 调一个命令。第一次用时系统会弹授权框，等用户点完才返回，所以超时放得比较长 */
  async call<T = any>(cmd: string, args: Record<string, unknown> = {}, timeoutMs = 90_000): Promise<T> {
    if (!this.available) throw new CalendarError('日程助手还没有安装（运行 npm run setup:native 构建）', 'missing');
    const raw = await this.transport.run(cmd, JSON.stringify(args), timeoutMs);
    const j = JSON.parse(raw.split('\n').pop()!);
    if (!j.ok) throw new CalendarError(j.error, j.code);
    return j.data as T;
  }

  status() { return this.call<{ events: string; reminders: string }>('status', {}, 15_000); }
  agenda(from: Date, to: Date, opts: { overdue?: boolean; undated?: boolean; events?: boolean; reminders?: boolean } = {}) {
    return this.call<Agenda>('agenda', { from: fmtMinute(from), to: fmtMinute(to), ...opts });
  }
}
