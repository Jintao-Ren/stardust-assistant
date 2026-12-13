// 媒体避让（离线，用假的播放器和浏览器）：npm run e2e media-duck-test
import { MediaDuckModule, DUCK_LEVEL, type MediaDeps } from '../src/core/pipeline/modules/media-duck';
import { Switches, switchDefaults } from '../src/core/pipeline/switches';
import type { SessionHost } from '../src/core/pipeline/host';
import type { AppConfig } from '../src/core/config';

let fails = 0;
const check = (name: string, ok: boolean, detail = '') => { if (!ok) fails++; console.log(`${ok ? '✓' : '✗'} ${name}${detail ? '：' + detail : ''}`); };

function setup(player: { bundle: string; app: string; playing: boolean; volume?: number } | undefined, video = false) {
  const log: string[] = [];
  const state = { ...player };
  const browserVol: (number | null)[] = [];
  const deps: MediaDeps = {
    nowPlaying: async () => (player ? { bundle: state.bundle, app: state.app, playing: !!state.playing } : undefined),
    volumeScriptable: (b) => b === 'com.apple.Music',
    playerVolume: async () => state.volume ?? 0,
    setPlayerVolume: async (_b, v) => { state.volume = v; log.push(`音量 ${Math.round(v)}`); },
    quietControl: async (a) => { state.playing = a === 'play'; log.push(a); return true; },
  };
  const switches = new Switches(switchDefaults({ dsh: { apiKey: 'x' } } as AppConfig));
  const host = { switches, opts: { browser: { status: () => ({ open: true, videoPlaying: video }), duck: async (l: number | null) => { browserVol.push(l); } } } } as unknown as SessionHost;
  return { m: new MediaDuckModule(host, deps), log, state, browserVol, switches };
}

let t = setup({ bundle: 'com.netease.163music', app: '网易云音乐', playing: true });
t.m.onConversationStart(); await t.m.settled();
check('网易云在放：对话开始时暂停', t.log.join() === 'pause' && !t.state.playing);
check('背景里说她暂停了音乐', /暂停了网易云音乐/.test(t.m.status() ?? ''), t.m.status());
t.m.onConversationEnd(); await t.m.settled();
check('对话结束接着放', t.log.join() === 'pause,play' && !!t.state.playing);
check('恢复后背景里不再提', t.m.status() === undefined);

t = setup({ bundle: 'com.netease.163music', app: '网易云音乐', playing: true });
t.m.onConversationStart(); await t.m.settled();
t.m.afterTool('media_control');
t.m.onConversationEnd(); await t.m.settled();
check('对话里用户自己管了播放：结束后不替他放回来', t.log.join() === 'pause', t.log.join());

t = setup({ bundle: 'com.netease.163music', app: '网易云音乐', playing: false });
t.m.onConversationStart(); await t.m.settled(); t.m.onConversationEnd(); await t.m.settled();
check('本来就暂停的不动', t.log.length === 0);

t = setup({ bundle: 'com.apple.Music', app: '音乐', playing: true, volume: 60 });
t.m.onConversationStart(); await t.m.settled();
check('Apple Music 压低音量而不是暂停', t.log.join() === `音量 ${Math.round(60 * DUCK_LEVEL)}`, t.log.join());
t.m.afterTool('play_music');
t.m.onConversationEnd(); await t.m.settled();
check('音量照样恢复（即使用户管过播放）', t.state.volume === 60, t.log.join());

t = setup({ bundle: 'com.github.Electron', app: 'Electron', playing: true }, true);
t.m.onConversationStart(); await t.m.settled();
check('她浏览器里的视频：压低视频音量，不去暂停“自己”', t.browserVol.join() === String(DUCK_LEVEL) && t.log.length === 0, `${t.browserVol.join()} / ${t.log.join()}`);
t.m.onConversationEnd(); await t.m.settled();
check('对话结束恢复视频音量', t.browserVol.join() === `${DUCK_LEVEL},`, t.browserVol.join());

t = setup({ bundle: 'com.netease.163music', app: '网易云音乐', playing: true });
t.switches.set('duckMedia', false);
t.m.onConversationStart(); await t.m.settled();
check('关掉开关就不动播放器', t.log.length === 0);

t = setup({ bundle: 'com.netease.163music', app: '网易云音乐', playing: true });
t.m.onConversationStart(); t.m.onConversationEnd(); t.m.onConversationStart(); await t.m.settled();
check('连着唤醒、结束、再唤醒：按顺序做完，最后是暂停的', t.log.join() === 'pause,play,pause' && !t.state.playing, t.log.join());

console.log(fails ? `\n${fails} 项失败` : '\n全部通过');
process.exit(fails ? 1 : 0);
