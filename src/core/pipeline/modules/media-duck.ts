import type { MediaControl, NowPlaying } from '../../platform';
import type { SessionHost, SessionModule } from '../host';

/** 压到原音量的几成 */
export const DUCK_LEVEL = 0.2;
/** 对话里用了这些工具，说明用户在亲自管播放：对话结束后不再替他把暂停的歌放回来 */
const MEDIA_TOOLS = /^(play_music|search_music|media_control|browser_video|browser_open|weread_open)$/;

/** 用到的播放器能力（平台层的 MediaControl；离线测试里换成假的） */
export type MediaDeps = Pick<MediaControl, 'nowPlaying' | 'volumeScriptable' | 'playerVolume' | 'setPlayerVolume' | 'quietControl'>;

/** 系统“正在播放”里的是她自己（她的浏览器在放视频时，系统会记在运行她的程序名下） */
const isSelf = (n: NowPlaying) => /electron/i.test(n.bundle ?? '') || /艾薇|stardust/i.test(n.app ?? '');

interface Ducked {
  browser?: boolean;
  volume?: { bundle: string; from: number };
  paused?: { bundle: string; app?: string };
}

/**
 * 媒体避让：对话一开始（唤醒、点她、到点提醒、主动开口）就给她的声音让路——
 * 她浏览器里的视频、Apple Music / Spotify 压低音量；网易云等调不了音量的暂停。对话结束回到待命时恢复。
 * 只恢复自己动过的；对话里用户亲自管了播放（暂停、换歌、放别的），就不再把暂停的歌放回来。
 * 全在后台做，不挡唤醒和说话；失败只记日志。
 */
export class MediaDuckModule implements SessionModule {
  private job: Promise<void> = Promise.resolve();
  private ducked?: Ducked;
  private takenOver = false;

  constructor(private host: SessionHost, private deps: MediaDeps) {}

  onConversationStart() {
    if (!this.host.switches.get('duckMedia')) return;
    this.takenOver = false;
    this.queue(() => this.duck());
  }

  onConversationEnd() { this.queue(() => this.restore()); }

  afterTool(name: string) { if (MEDIA_TOOLS.test(name)) this.takenOver = true; }

  dispose() { this.queue(() => this.restore()); }

  /** 等后台的压低 / 恢复做完（测试用） */
  settled() { return this.job; }

  status() {
    const d = this.ducked;
    if (!d) return undefined;
    const what = [d.browser && '你浏览器里的视频', d.volume && '正在放的音乐', d.paused && `${d.paused.app ?? '播放器'}的音乐`].filter(Boolean);
    return `为了听清用户说话，${d.paused ? `你暂停了${d.paused.app ?? '播放器'}的音乐（对话结束会自动接着放；用户要现在接着放就用 media_control play）` : `你把${what.join('和')}的音量压低了（对话结束自动恢复）`}`;
  }

  private queue(fn: () => Promise<void>) {
    this.job = this.job.then(fn).catch((e) => console.error('[duck]', (e as Error).message));
  }

  private async duck() {
    if (this.ducked) return;
    const d: Ducked = {};
    const b = this.host.opts.browser;
    if (b?.duck && b.status().videoPlaying) { await b.duck(DUCK_LEVEL); d.browser = true; }
    const np = await this.deps.nowPlaying().catch(() => undefined);
    if (np?.playing && np.bundle && !isSelf(np)) {
      if (this.deps.volumeScriptable(np.bundle)) {
        const from = await this.deps.playerVolume(np.bundle);
        if (from > 0) { await this.deps.setPlayerVolume(np.bundle, from * DUCK_LEVEL); d.volume = { bundle: np.bundle, from }; }
      } else if (await this.deps.quietControl('pause', np.bundle)) d.paused = { bundle: np.bundle, app: np.app };
    }
    if (d.browser || d.volume || d.paused) {
      this.ducked = d;
      console.log(`[duck] ${[d.browser && '视频压低', d.volume && `${d.volume.bundle} 音量 ${d.volume.from}→${Math.round(d.volume.from * DUCK_LEVEL)}`, d.paused && `暂停 ${d.paused.app ?? d.paused.bundle}`].filter(Boolean).join('，')}`);
    }
  }

  private async restore() {
    const d = this.ducked;
    this.ducked = undefined;
    if (!d) return;
    if (d.browser) await this.host.opts.browser?.duck?.(null);
    if (d.volume) await this.deps.setPlayerVolume(d.volume.bundle, d.volume.from);
    const resume = d.paused && !this.takenOver;
    if (resume) await this.deps.quietControl('play', d.paused!.bundle);
    console.log(`[duck] 恢复${d.paused && !resume ? '（用户自己管了播放，不再接着放）' : ''}`);
  }
}
