// 应用拉起真人数字人服务（离线，用假命令代替 ssh）。npm run e2e dh-launcher-test
import { DhLauncher } from '../src/main/dh-launcher';
import type { DhStatus } from '../src/shared/types';

let fails = 0;
const check = (name: string, ok: boolean, detail = '') => { if (!ok) fails++; console.log(`${ok ? '✓' : '✗'} ${name}${detail ? '：' + detail : ''}`); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const URL_ = 'ws://127.0.0.1:18931'; // 没人监听的端口

function run(cmd: string) {
  const seen: DhStatus[] = [];
  const dh = new DhLauncher(cmd, URL_, (s) => seen.push(s), () => {});
  return { dh, seen, last: () => seen.at(-1) };
}

{
  const r = run(`printf '正在启动数字人服务\\0（加载约一分钟）\\n'; sleep 0.2; echo '01:00:00 server listening on 0.0.0.0:8020'; sleep 30`);
  await r.dh.start();
  await sleep(600);
  check('看到 server listening 算起来了', r.last()?.state === 'running', JSON.stringify(r.seen));
  check('中间报过“正在加载”（\\0 去掉了）', r.seen.some((s) => s.state === 'starting' && /加载/.test(s.detail ?? '')));
  await r.dh.stop();
  await sleep(100);
  check('收掉时不报“断了”', r.last()?.state === 'running');
}
{
  const r = run(`echo 'ssh: connect to host 10.0.0.9 port 22: Operation timed out' >&2; exit 255`);
  await r.dh.start();
  await sleep(400);
  check('连不上：报人话', r.last()?.state === 'failed' && /连不上显卡机/.test(r.last()?.detail ?? ''), r.last()?.detail);
}
{
  const r = run(`echo 'bind [127.0.0.1]:8020: Address already in use' >&2; echo 'channel_setup_fwd_listener_tcpip: cannot listen to port: 8020' >&2; echo 'Could not request local forwarding.' >&2; exit 255`);
  await r.dh.start();
  await sleep(400);
  check('端口被占：说出来', r.last()?.state === 'failed', r.last()?.detail);
}
{
  const r = run(`echo '01:00:00 server listening'; sleep 0.3; echo '01:00:05 Traceback: 出画面出错'; exit 1`);
  await r.dh.start();
  await sleep(700);
  check('服务中途停了：变成断了', r.last()?.state === 'failed', r.last()?.detail);
  const n = r.seen.length;
  await r.dh.start(); await sleep(100);
  check('再点一次连接：重新拉起', r.seen.length > n && r.seen[n].state === 'starting');
  await r.dh.stop();
}

console.log(fails ? `\n${fails} 项没通过` : '\n全部通过');
process.exit(fails ? 1 : 0);
