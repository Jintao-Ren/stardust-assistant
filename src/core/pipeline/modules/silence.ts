import { decideSilence, looksThinking, SILENCE_PROMPTS, type SilenceTier } from '../../companion/silence';
import type { SessionHost, SessionModule } from '../host';

/**
 * 见面中冷场时她主动开口（只在陪伴窗口的见面里；助手的主动搭话见 proactive.ts，那边在对话中不会开口）。
 * 每秒看一次：多久没人出声了、这次冷场里说过什么，按 companion/silence.ts 的规则决定接一句、换话题还是问一句在忙吗。
 */
export class SilenceModule implements SessionModule {
  private timer?: ReturnType<typeof setInterval>;
  /** 这次冷场从他哪次出声开始算（他一出声就是新的一次） */
  private episode = 0;
  private lastTier?: SilenceTier;
  private unanswered = 0;
  private firing = false;
  private lastWhy = '';

  constructor(private host: SessionHost) {
    const tick = host.opts.silenceTickMs ?? 1000;
    if (tick > 0) { this.timer = setInterval(() => void this.tick(), tick); this.timer.unref?.(); }
  }

  onReset() { this.newEpisode(this.host.meetingTimes()?.lastUserAt ?? 0); }
  dispose() { clearInterval(this.timer); }

  private newEpisode(at: number) { this.episode = at; this.lastTier = undefined; this.unanswered = 0; }

  /** @internal 测试里直接调 */
  async tick(now = Date.now()) {
    const h = this.host, t = h.meetingTimes();
    if (!t || this.firing) return;
    if (t.lastUserAt !== this.episode) this.newEpisode(t.lastUserAt);
    // 他在说话、她在想 / 说、在等他确认、静音了：都不算冷场
    if (h.busy || h.state !== 'listening' || h.micMode === 'off' || t.hearing) return;
    const quietMs = now - Math.max(t.lastUserAt, t.herLastSpokeAt, t.since);
    const d = decideSilence({ quietMs, lastTier: this.lastTier, unanswered: this.unanswered, thinking: looksThinking(t.lastUserText) }, h.cfg.companion?.silence);
    if (!d.tier) {
      // 只记状态变化，不每秒刷日志
      if (d.why !== this.lastWhy && !/正常停顿/.test(d.why)) { this.lastWhy = d.why; console.log(`[silence] ${d.why}`); }
      return;
    }
    this.lastWhy = '';
    const tier = d.tier;
    this.lastTier = tier;
    this.firing = true;
    console.log(`[silence] ${d.why}，${tier === 'followup' ? '接一句' : tier === 'topic' ? '换个话题' : '问问在不在忙'}`);
    try {
      const before = t.herLastSpokeAt;
      await h.runInternalTurn(SILENCE_PROMPTS[tier], {
        countProactive: false,
        hold: tier !== 'checkin', // 问在不在忙那一档一定要说
        context: `（冷场：他已经安静了 ${Math.round(quietMs / 1000)} 秒）`,
      });
      await h.afterPlayback(h.currentTurn, 30_000);
      const after = h.meetingTimes();
      // 她真的说了（不是[沉默]），而且他这期间没出声：记一次没回应
      if (after && after.herLastSpokeAt > before && after.lastUserAt === this.episode) this.unanswered++;
    } catch (e) {
      h.reportError(e as Error);
    } finally {
      this.firing = false;
    }
  }
}
