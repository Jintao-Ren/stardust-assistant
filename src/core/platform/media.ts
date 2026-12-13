import type { MediaAction, NowPlaying } from './types';

/** 各平台的播放控制共用：怎么描述“正在播放”、操作后怎么读回核实 */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export const describeNowPlaying = (n?: NowPlaying) =>
  !n ? '现在没有任何播放器在播放或暂停中。'
    : `${n.app ?? '播放器'}${n.playing ? '正在播放' : '已暂停'}${n.title ? `：${n.title}${n.artist ? ` - ${n.artist}` : ''}` : ''}。`;

export const DONE_WORD: Record<MediaAction, string> = { play: '开始播放', pause: '暂停', toggle: '切换播放 / 暂停', next: '切到下一首', previous: '切到上一首' };

/** 操作后的状态是否符合预期（纯函数，便于测试） */
export function reached(action: MediaAction, before: NowPlaying | undefined, after: NowPlaying | undefined): boolean {
  if (!after) return false;
  switch (action) {
    case 'play': return after.playing;
    case 'pause': return !after.playing;
    case 'toggle': return !!before && after.playing !== before.playing;
    case 'next': case 'previous': return !!before && (after.title !== before.title || after.artist !== before.artist);
  }
}

/** 轮询读回状态，直到达到预期或超时 */
export async function settle(read: () => Promise<NowPlaying | undefined>, action: MediaAction, before: NowPlaying | undefined, ms = 3000): Promise<{ ok: boolean; after?: NowPlaying }> {
  const t0 = Date.now();
  let after: NowPlaying | undefined;
  do {
    await sleep(300);
    after = await read().catch(() => undefined);
    if (reached(action, before, after)) return { ok: true, after: await resumed(read, action, before, after) };
  } while (Date.now() - t0 < ms);
  return { ok: false, after };
}

/** 切歌的瞬间播放器会短暂报“已暂停”：原来在播的话，再等一会儿到恢复播放，免得报错状态 */
async function resumed(read: () => Promise<NowPlaying | undefined>, action: MediaAction, before: NowPlaying | undefined, after: NowPlaying | undefined) {
  if ((action !== 'next' && action !== 'previous') || !before?.playing || after?.playing) return after;
  const t0 = Date.now();
  while (Date.now() - t0 < 2000) {
    await sleep(250);
    const now = await read().catch(() => undefined);
    if (now?.playing) return now;
  }
  return after;
}
