// 播放控制诊断（在有“辅助功能”权限的终端里运行，会真的切一首歌）：npm run e2e media-diag
// 分别试“点播放器菜单”和“按媒体键”两种方式切到下一首，看哪种在这台电脑上有效。
import { accessibilityTrusted, clickMenu, nowPlaying, sendMediaKey } from '../src/core/platform/darwin/media';
import { describeNowPlaying, settle as settleWith } from '../src/core/platform/media';
import type { MediaAction, NowPlaying } from '../src/core/platform';

const settle = (action: MediaAction, before?: NowPlaying) => settleWith(nowPlaying, action, before);

const show = (label: string, v: unknown) => console.log(`${label}：${typeof v === 'string' ? v : JSON.stringify(v)}`);

show('辅助功能权限', (await accessibilityTrusted()) ? '有' : '没有（在 系统设置 → 隐私与安全性 → 辅助功能 里打开运行这个命令的终端 / VS Code）');
let np = await nowPlaying();
show('正在播放', describeNowPlaying(np));
if (!np?.bundle) { console.log('没有播放器，先在网易云里放一首歌再运行。'); process.exit(1); }

const menus = await clickMenu(np.bundle);
if (menus.error) show('读菜单', menus.error);
else {
  const items = menus.items ?? [];
  show(`菜单项（共 ${items.length} 个，只列和播放有关的）`, items.filter((n) => /播放|暂停|首|曲|上一个|下一个|play|pause|next|previous|track/i.test(n)).join('  |  ') || '（没有）');
}

console.log('\n① 点菜单“下一首”');
const m = await clickMenu(np.bundle, 'next');
if (m.clicked) {
  const r = await settle('next', np);
  show(`  点了 ${m.clicked}`, r.ok ? `有效 → ${describeNowPlaying(r.after)}` : `状态没变 → ${describeNowPlaying(r.after)}`);
  if (r.after) np = r.after;
} else show('  结果', m.error ?? '菜单里没找到“下一首”');

console.log('\n② 按媒体键“下一首”');
if (!(await sendMediaKey('next'))) show('  结果', '没有辅助功能权限，按键被系统丢弃');
else {
  const r = await settle('next', np);
  show('  结果', r.ok ? `有效 → ${describeNowPlaying(r.after)}` : `状态没变 → ${describeNowPlaying(r.after)}`);
}
