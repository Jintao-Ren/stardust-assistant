/**
 * 任务管理：她正在做、或被用户插话打断后还在继续做的操作（放歌、开网页、整理文件……）。
 * 属于用户而不属于角色：换角色时不清空，新角色也知道刚才那件事的进展。
 * 现在管的是工具调用；以后的后台长任务（多步操作、报进度、语音取消）也挂在这里。
 */

export interface Task {
  id: string;
  /** 工具名 */
  name: string;
  /** 给人看的标题（“放周杰伦的晴天”） */
  title: string;
  /** 在哪一轮对话里开始的 */
  turn: number;
  startedAt: number;
  /** 做完时给出结果 */
  done: Promise<string>;
  result?: string;
  endedAt?: number;
  /** 这一轮被用户插话打断了，但操作本身还在继续 */
  interrupted?: boolean;
}

/** 同一类操作（放歌和播放控制、浏览器的各种操作）：上一个还在做时，新的要先等它的结果 */
export const taskGroup = (name: string) => (/^(play_music|search_music|media_control)$/.test(name) ? 'music' : name.startsWith('browser_') || name === 'weread_open' ? 'browser' : name);

/** 被打断的操作做完后，结果在背景里保留多久 */
const KEEP_MS = 3 * 60_000;

export class TaskManager {
  private tasks = new Map<string, Task>();
  private resolvers = new Map<string, (r: string) => void>();
  private seq = 0;
  constructor(private now = () => Date.now()) {}

  /** 开始一个操作；返回的 task 用 finish 结束 */
  start(name: string, title: string, turn: number): Task {
    const id = `k${++this.seq}`;
    let resolve!: (r: string) => void;
    const task: Task = { id, name, title, turn, startedAt: this.now(), done: new Promise<string>((r) => { resolve = r; }) };
    this.tasks.set(id, task);
    this.resolvers.set(id, resolve);
    return task;
  }

  /** 操作做完（成功或失败的说明都算结果）。没被打断的直接移除；被打断的留着结果，下一轮告诉模型 */
  finish(task: Task, result: string) {
    this.resolvers.get(task.id)?.(result);
    this.resolvers.delete(task.id);
    if (!task.interrupted) { this.tasks.delete(task.id); return; }
    task.result = result;
    task.endedAt = this.now();
  }

  /** 用户插话：正在做的操作标成“被打断但还在继续” */
  interruptAll() {
    for (const t of this.tasks.values()) if (t.endedAt === undefined) t.interrupted = true;
  }

  /** 这一轮里正在做的（没被打断的） */
  isRunning(task: Task) { return this.tasks.has(task.id) && !task.interrupted && task.endedAt === undefined; }

  /** 同类操作里被打断、还没做完的那个（新操作要先等它） */
  priorFor(name: string): Task | undefined {
    const g = taskGroup(name);
    return [...this.tasks.values()].find((t) => t.interrupted && t.endedAt === undefined && taskGroup(t.name) === g);
  }

  /** 被打断的操作（过期的先清掉） */
  interrupted(): Task[] {
    const now = this.now();
    for (const [id, t] of this.tasks) if (t.interrupted && now - (t.endedAt ?? t.startedAt) >= KEEP_MS) this.tasks.delete(id);
    return [...this.tasks.values()].filter((t) => t.interrupted);
  }

  /** 给模型的背景：被打断的操作后来怎么样了 */
  context(): string[] {
    const now = this.now();
    return this.interrupted().map((x) => x.endedAt !== undefined
      ? `刚才用户插话时你正在做的“${x.title}”后来做完了，结果：${(x.result ?? '').slice(0, 300)}（以这个为准回答，不要说成失败或被取消）`
      : `刚才用户插话时你正在做的“${x.title}”还在进行（已经 ${Math.round((now - x.startedAt) / 1000)} 秒），结果还没出来：不要说它已经做好（比如“已经在放了”），也不要说失败或被取消，就说还在弄、稍等。`);
  }
}
