// 真人数字人画面排队（离线）：服务端补发几帧后，待机画面不会越排越靠后、最后停住。npm run e2e frame-schedule-test
import { frameTime } from '../src/renderer/avatar/digital';

let fails = 0;
const check = (name: string, ok: boolean, detail = '') => { if (!ok) fails++; console.log(`${ok ? '✓' : '✗'} ${name}${detail ? '：' + detail : ''}`); };

/**
 * 模拟：她说完一句时，最后一帧带声音的画面按“前面还排着的声音”排在 3 秒后
 * （一长段话里服务端几次算慢、播放器断了几次，补进去的静音让排着的声音越积越长），之后 2 分钟待机（服务端每 160ms 发 4 帧）
 */
function simulate(at: (now: number, lastAt: number, ahead: number) => number) {
  let t = 0, ahead = 3000;
  let lastAt = frameTime(t, 0, ahead, true);
  const queue: number[] = [lastAt];
  let lastDrawn = 0, longestStill = 0;
  for (let step = 0; step < 2 * 60 * 25 / 4; step++) {
    t += 160;
    ahead = Math.max(0, ahead - 160); // 排着的声音照常播掉
    for (let k = 0; k < 4; k++) {
      lastAt = at(t, lastAt, ahead);
      queue.push(lastAt);
      if (queue.length > 60) queue.shift(); // 和 DigitalAvatar 一样：放不下丢最旧的
    }
    let shown = false;
    while (queue.length && queue[0] <= t) { queue.shift(); shown = true; }
    if (shown) { longestStill = Math.max(longestStill, t - lastDrawn); lastDrawn = t; }
  }
  longestStill = Math.max(longestStill, t - lastDrawn);
  return { longestStill, lead: lastAt - t };
}

const old = simulate((now, lastAt) => Math.max(now, lastAt + 40));
check('旧的排法：说完后画面停住不动（复现）', old.longestStill > 60_000, `最长 ${(old.longestStill / 1000).toFixed(0)} 秒没换画面，待机帧一直提前 ${(old.lead / 1000).toFixed(1)} 秒`);
const now = simulate((t, lastAt, ahead) => frameTime(t, lastAt, ahead, false));
check('新的排法：声音播完后待机帧回到只提前 120ms 以内', now.lead <= 120, `${now.lead}ms`);
check('新的排法：说完后最多停到那句话的声音播完', now.longestStill <= 3200, `最长 ${now.longestStill}ms 没换`);
check('带声音的帧：等前面的声音播完', frameTime(1000, 5000, 300, true) === 1300);
check('声音还排着时，待机帧排在声音后面', frameTime(1000, 1250, 300, false) === 1290);

console.log(fails ? `\n${fails} 项没通过` : '\n全部通过');
process.exit(fails ? 1 : 0);
