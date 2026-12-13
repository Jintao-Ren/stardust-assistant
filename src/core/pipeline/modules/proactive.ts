import { PROACTIVE_PROMPT } from '../../companion';
import { decideProactive } from '../../companion/proactive';
import type { SessionHost, SessionModule } from '../host';

/** 主动开口：定时按规则（时段、在不在电脑前、多久没聊、今天说过几次……）决定要不要找用户聊两句 */
export class ProactiveModule implements SessionModule {
  private timer?: ReturnType<typeof setInterval>;
  private lastWhy = '';

  /** quiet：别的模块判断的“不适合开口”（开会、全屏） */
  constructor(private host: SessionHost, private quiet?: () => boolean) {
    const tick = host.opts.proactiveTickMs ?? 30_000;
    if (tick > 0 && host.opts.idleSeconds) { this.timer = setInterval(() => void this.tick(), tick); this.timer.unref?.(); }
  }

  onReset() { this.lastWhy = ''; }
  dispose() { clearInterval(this.timer); }

  private async tick() {
    const host = this.host;
    if (!host.switches.get('proactive')) {
      if (this.lastWhy !== '已关闭') { this.lastWhy = '已关闭'; console.log('[proactive] 主动搭话已关闭'); }
      return;
    }
    const st = host.companion.proactiveStats();
    const d = decideProactive({
      now: new Date(), idleSec: host.opts.idleSeconds?.(), micOff: host.micMode === 'off',
      busy: host.isActive || host.busy || host.state !== 'idle', dnd: host.switches.get('dnd'), quiet: host.opts.quiet?.() || this.quiet?.(),
      sinceInteractionMs: st.sinceInteractionMs, sinceProactiveMs: st.sinceProactiveMs,
      todayCount: st.todayCount, unanswered: st.unanswered, rand: Math.random(),
    }, host.cfg.companion?.proactive);
    if (d.why !== this.lastWhy) { this.lastWhy = d.why; console.log(`[proactive] ${d.why}`); }
    if (d.fire) await this.now();
  }

  /** 立刻尝试主动开口（跳过概率与时段检查，测试和“戳一下”用）。模型认为不合适会回复“[沉默]”，那就什么也不发生 */
  async now() {
    if (this.host.isActive || this.host.busy) return;
    await this.host.runInternalTurn(PROACTIVE_PROMPT);
  }
}
