import { platform, type MediaControl, type NowPlaying } from '../platform';
import { describeNowPlaying } from '../platform/media';
import type { Tool } from './types';

/**
 * 播放：控制播放器、查看正在播放（经平台层，各平台怎么控制见 platform/<系统>/media.ts）；
 * 按氛围 / 歌手放歌：网易云音乐用公开搜索接口找歌单或歌曲，再用 orpheus:// 链接让客户端播放，播没播起来读系统的“正在播放”核实。
 */

export { describeNowPlaying, DONE_WORD, reached } from '../platform/media';
export type { MediaAction, NowPlaying } from '../platform';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const mediaOrThrow = (): MediaControl => {
  const m = platform().media;
  if (!m) throw new Error(`${platform().label} 上还不能控制播放器`);
  return m;
};
const nowPlaying = () => mediaOrThrow().nowPlaying();

// ---------- 按氛围 / 歌手放歌（网易云音乐） ----------
export interface Found { kind: 'playlist' | 'song'; id: number; name: string; detail: string }

/** 网易云客户端的 orpheus:// 链接（网页上“在客户端打开”用的同一种格式） */
export const orpheusUrl = (f: Pick<Found, 'kind' | 'id'>) => `orpheus://${Buffer.from(JSON.stringify({ type: f.kind, id: String(f.id), cmd: 'play' })).toString('base64')}`;

export interface Candidate { kind: 'playlist' | 'song'; id: number; name: string; detail: string; plays?: number }

const wan = (n?: number) => (!n ? '' : n >= 1e8 ? `${(n / 1e8).toFixed(1)}亿` : n >= 1e4 ? `${Math.round(n / 1e4)}万` : String(n));
const artistsOf = (x: any) => (x.artists ?? x.ar ?? []).map((a: any) => a.name).join('、');

/** 搜索结果整理成候选：保持网易云的相关度顺序；歌单去掉曲目太少的。纯函数，便于测试 */
export function candidatesOf(kind: 'playlist' | 'song', result: any, n = 6): Candidate[] {
  if (kind === 'playlist') {
    return ((result?.playlists ?? []) as any[]).filter((p) => (p.trackCount ?? 0) >= 15).slice(0, n)
      .map((p) => ({ kind, id: p.id, name: p.name, detail: `${p.trackCount} 首，播放 ${wan(p.playCount)}`, plays: p.playCount }));
  }
  return ((result?.songs ?? []) as any[]).slice(0, n).map((x) => ({ kind, id: x.id, name: x.name, detail: artistsOf(x) }));
}

export const describeCandidates = (list: Candidate[]) =>
  list.map((c, i) => `[${i + 1}] ${c.kind === 'playlist' ? '歌单' : '歌'}《${c.name}》（${c.detail}）id=${c.id}`).join('\n');

/**
 * play_music 按搜索词自动挑一个：去掉模型按用户意思给出的 avoid 类型（没要儿歌就避开儿歌……），再按相关度排名 + 播放量打分。纯函数，便于测试。
 * 代码里不写死任何题材过滤：用户要的就是儿歌时，模型不会把它放进 avoid。
 */
export function rankResults(kind: 'playlist' | 'song', result: any, avoid: string[] = [], query = ''): Candidate[] {
  const words = avoid.map((w) => w.trim()).filter(Boolean);
  const list = candidatesOf(kind, result, 10).filter((c) => !words.some((w) => c.name.includes(w)));
  if (kind === 'playlist') {
    return list.map((c, rank) => ({ c, score: Math.log10((c.plays ?? 0) + 1) - 0.35 * rank })).sort((a, b) => b.score - a.score).map((x) => x.c);
  }
  // 歌：用户点了歌手（“周杰伦 晴天”）就优先歌手对得上的，别挑到翻唱
  const q = query.toLowerCase();
  const sings = (c: Candidate) => c.detail.split('、').some((a) => a && q.includes(a.toLowerCase()));
  return list.map((c, rank) => ({ c, score: (sings(c) ? 10 : 0) - rank })).sort((a, b) => b.score - a.score).map((x) => x.c);
}

export function pickResult(kind: 'playlist' | 'song', result: any, avoid: string[] = [], query = ''): (Found & { others: string[] }) | undefined {
  const ranked = rankResults(kind, result, avoid, query);
  const best = ranked[0];
  return best && { kind, id: best.id, name: best.name, detail: kind === 'playlist' ? `歌单，${best.detail}` : best.detail, others: ranked.slice(1, 3).map((c) => c.name) };
}

async function searchNetease(query: string, kind: 'playlist' | 'song', signal: AbortSignal): Promise<any> {
  const url = `https://music.163.com/api/search/get/web?s=${encodeURIComponent(query)}&type=${kind === 'playlist' ? 1000 : 1}&limit=10`;
  const res = await fetch(url, { headers: { Referer: 'https://music.163.com', 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]) });
  if (!res.ok) throw new Error(`网易云搜索失败（HTTP ${res.status}）`);
  const j: any = await res.json();
  if (j.code !== 200) throw new Error(`网易云搜索失败（${j.code}）`);
  return j.result;
}

const needNetease = () => {
  const n = mediaOrThrow().netease;
  if (!n) throw new Error(`${platform().label} 上还不能用网易云音乐放歌`);
  if (!n.installed()) throw new Error('按氛围或歌名放歌目前需要网易云音乐客户端，这台电脑上没有安装');
  return n;
};

export const searchMusic: Tool = {
  name: 'search_music',
  description:
    '在网易云音乐里找歌单或歌，返回几个候选（不播放）。只在用户想自己挑、问“有哪些……”、或者上一次放的不满意要换时用；平时直接用 play_music 一步放起来。' +
    '挑好后用 play_music（带 id 和 kind）播放。',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: '搜索词：风格 / 场景 / 情绪词，如“动感 节奏”“舒缓 放松”“儿歌”“周杰伦 晴天”；一般不用加“音乐”“歌单”这类字' },
      kind: { type: 'string', enum: ['playlist', 'song'], description: '歌单还是单曲，默认歌单' },
    },
    required: ['query'],
  },
  risk: 'safe',
  title: (a) => `找音乐：${a.query ?? ''}`,
  async run(a, ctx) {
    needNetease();
    const kind = a.kind === 'song' ? 'song' : 'playlist';
    const list = candidatesOf(kind, await searchNetease(String(a.query ?? ''), kind, ctx.signal));
    if (!list.length) return `网易云上没搜到“${a.query}”相关的${kind === 'song' ? '歌' : '歌单'}，换个说法再搜。`;
    return `${describeCandidates(list)}\n（还没有播放。按用户的意思挑一个，用 play_music 播放；id 不用念出来）`;
  },
};

/** 最近一次成功放上的请求（防止重复打开同一个歌单） */
let lastPlay: { key: string; at: number } | undefined;

export const playMusic: Tool = {
  name: 'play_music',
  description:
    '在网易云音乐里放歌，一步完成：给搜索词（氛围 / 场景 / 风格用 kind=playlist，如“动感 节奏”“舒缓 放松”；具体歌名或歌手用 kind=song，如“周杰伦 晴天”），' +
    '并按用户的意思用 avoid 列出不想要的类型——用户没提儿歌就加 ["儿童","儿歌","幼儿","宝宝"]，要放松就加 ["DJ","嗨曲"] 之类；用户要的就是儿歌就别避开。' +
    '用户从 search_music 的候选里挑好了就带 id 和 kind。只是继续 / 暂停 / 切歌用 media_control。结果是读回的真实播放状态，没放起来就如实说。',
  parameters: {
    type: 'object',
    properties: {
      id: { type: 'number', description: 'search_music 结果里的 id' },
      kind: { type: 'string', enum: ['playlist', 'song'] },
      name: { type: 'string', description: '歌单名或歌名（用于说明）' },
      query: { type: 'string', description: '搜索词（没有 id 时必填），一般不用加“音乐”“歌单”这类字' },
      avoid: { type: 'array', items: { type: 'string' }, description: '按用户的意思不想要的类型关键词（歌单名里含这些就跳过）' },
    },
  },
  risk: 'safe',
  title: (a) => `放音乐：${a.name ?? a.query ?? ''}`,
  async run(a) {
    needNetease();
    const signal = new AbortController().signal; // 一旦开始就做完：用户中途插话不让它半途而废（结果会告诉下一轮）
    const kind: 'playlist' | 'song' = a.kind === 'song' ? 'song' : 'playlist';
    // 同一个请求刚放上、还在放：别再打开一次（网易云对正在放的同一个歌单再收到“播放”，可能会停下来）
    const reqKey = `${kind}:${a.id ?? a.query ?? ''}`;
    if (lastPlay && lastPlay.key === reqKey && Date.now() - lastPlay.at < 90_000) {
      const now = await nowPlaying().catch(() => undefined);
      if (now?.playing && now.title) return `这个刚刚已经放上了，还在放。${describeNowPlaying(now)}不用再放一次。`;
    }
    let tries: Found[];
    let rest: string[] = [];
    if (/^\d+$/.test(String(a.id ?? ''))) {
      tries = [{ kind, id: Number(a.id), name: String(a.name ?? (kind === 'song' ? '这首歌' : '这个歌单')), detail: kind === 'song' ? '单曲' : '歌单' }];
    } else if (a.query) {
      const ranked = rankResults(kind, await searchNetease(String(a.query), kind, signal), Array.isArray(a.avoid) ? a.avoid.map(String) : [], String(a.query));
      if (!ranked.length) return `在网易云上没搜到合适的${kind === 'song' ? '歌' : '歌单'}（${a.query}），可以换个说法再试。`;
      tries = ranked.slice(0, 2); // 第一个放不了（版权、会员限制……）就换第二个，别让用户干等
      rest = ranked.slice(2, 4).map((c) => c.name);
    } else return '要放什么？先用 search_music 找候选，再带上 id 调用。';
    const before = await nowPlaying().catch(() => undefined);
    const failed: string[] = [];
    for (const f of tries) {
      const after = await openAndVerify(f, before);
      const others = [...tries.filter((t) => t !== f && !failed.includes(t.name)).map((t) => t.name), ...rest].slice(0, 2);
      const tail = others.length ? `另外还有：${others.join('；')}（用户不满意可以换）。` : '';
      // 点了歌手却只有别人唱的（比如网易云没有周杰伦的版权）：说清楚放的是谁的版本
      const extra = String(a.query ?? '').replace(f.name.replace(/\s*[(（[【].*$/, ''), ' ').split(/\s+/).filter((w) => w.length >= 2);
      const cover = f.kind === 'song' && extra.length && !extra.some((w) => f.detail.includes(w))
        ? `注意：没找到 ${extra.join(' ')} 本人唱的，放的是 ${f.detail} 的版本（网易云可能没有原唱的版权），要告诉用户。` : '';
      if (after) lastPlay = { key: reqKey, at: Date.now() };
      if (after) return `${failed.length ? `“${failed.join('、')}”放不了，换成了` : '已在网易云音乐播放'}${f.kind === 'playlist' ? '歌单' : ''}“${f.name}”。${describeNowPlaying(after)}${cover}${tail}`;
      failed.push(f.name);
    }
    // 用户指定的歌单放不了：放里面的第一首
    if (tries.length === 1 && tries[0].kind === 'playlist') {
      const first = await firstTrack(tries[0].id, signal).catch(() => undefined);
      const after = first && await openAndVerify(first, before);
      if (after) return `歌单“${tries[0].name}”没能整张播放，先放了里面的第一首。${describeNowPlaying(after)}`;
    }
    const now = await nowPlaying().catch(() => undefined);
    return `没放起来：试了“${failed.join('”“')}”，网易云都没有开始播放（${describeNowPlaying(now)}）。必须如实告诉用户没放成，不要说已经在放；可以换个说法再试，或请用户看看网易云是不是弹了提示。`;
  },
};

/** 打开 orpheus 链接，等到网易云真的在播一首有名字的歌（换了歌，或之前没在播），并且一秒后还在播 */
async function openAndVerify(f: Pick<Found, 'kind' | 'id'>, before: NowPlaying | undefined): Promise<NowPlaying | undefined> {
  await platform().open(orpheusUrl(f));
  const t0 = Date.now();
  while (Date.now() - t0 < 6000) {
    await sleep(300);
    const now = await nowPlaying().catch(() => undefined);
    // 换了歌、或之前没在放，就是放起来了；要的歌单正好从现在这首开始时歌名不会变，在播满 2.5 秒也算
    const fresh = !!now?.title && (!before?.playing || now.title !== before.title || Date.now() - t0 > 2500);
    if (mediaOrThrow().netease?.isPlayer(now) && now?.playing && fresh) {
      await sleep(400);
      const still = await nowPlaying().catch(() => undefined); // “正在播放”但马上停了（歌放不了）也不算
      if (still?.playing && still.title) return still;
    }
  }
  return undefined;
}

/** 歌单里的第一首能放的歌（公开接口） */
async function firstTrack(playlistId: number, signal: AbortSignal): Promise<Pick<Found, 'kind' | 'id'> | undefined> {
  const res = await fetch(`https://music.163.com/api/playlist/detail?id=${playlistId}`, { headers: { Referer: 'https://music.163.com', 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]) });
  const j: any = await res.json();
  const t = (j?.result?.tracks ?? [])[0];
  return t ? { kind: 'song', id: t.id } : undefined;
}

export const mediaControl: Tool = {
  name: 'media_control',
  description:
    '控制正在用的播放器（网易云音乐、Apple Music、Spotify 等）：play 继续播放、pause 暂停、toggle 切换、next 下一首、previous 上一首、status 只查看现在在放什么。' +
    'app 可选，用户点名某个播放器时填。结果里是读回的真实播放状态。',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['play', 'pause', 'toggle', 'next', 'previous', 'status'] },
      app: { type: 'string', description: '播放器名字，如“网易云音乐”“音乐”“Spotify”；不填就控制系统当前的播放器' },
    },
    required: ['action'],
  },
  risk: 'safe',
  title: (a) => ({ play: '继续播放', pause: '暂停播放', toggle: '播放 / 暂停', next: '下一首', previous: '上一首', status: '查看正在播放' } as Record<string, string>)[a.action] ?? '播放控制',
  async run(a) {
    const media = mediaOrThrow();
    if (a.action === 'status') return describeNowPlaying(await media.nowPlaying());
    if (!['play', 'pause', 'toggle', 'next', 'previous'].includes(a.action)) throw new Error(`不支持的操作：${a.action}`);
    return media.control(a.action, a.app || undefined);
  },
};
