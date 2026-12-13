// 自己部署的语音合成（Breeze）坏了时用豆包兜底（离线，假的语音合成服务）。npm run e2e tts-fallback-test
import { FallbackTts } from '../src/core/breeze/fallback';
import type { SpeechClient, SpeechSession } from '../src/core/volc/tts';

let fails = 0;
const check = (name: string, ok: boolean, detail = '') => { if (!ok) fails++; console.log(`${ok ? '✓' : '✗'} ${name}${detail ? '：' + detail : ''}`); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 假服务：mode 决定它怎么表现；每段话说出来的字记在 said 里 */
class Fake implements SpeechClient {
  mode: 'ok' | 'error' | 'hang' | 'slow' = 'ok';
  said: string[] = [];
  sessions = 0;
  constructor(private name: string) {}
  async warm() { if (this.mode === 'error' || this.mode === 'hang') throw new Error(`${this.name} 还没就绪：HTTP 401`); }
  newSession(): SpeechSession {
    this.sessions++;
    const me = this;
    let text = '', dead = false;
    const s: SpeechSession = {
      onAudio: () => {}, onEnd: () => {}, onError: () => {},
      sendText(t) { text += t; if (me.mode === 'error') setTimeout(() => { if (!dead) { dead = true; s.onError(new Error(`${me.name} 错误 HTTP 401`)); } }, 5); },
      finish() {
        if (me.mode !== 'ok' && me.mode !== 'slow') return;
        setTimeout(() => { if (dead) return; s.onAudio(new Uint8Array(4)); me.said.push(text); dead = true; s.onEnd(); }, me.mode === 'slow' ? 60 : 5);
      },
      cancel() { dead = true; },
    };
    return s;
  }
  setVoice() {}
  close() {}
}

function say(c: SpeechClient, text: string) {
  return new Promise<{ audio: number; ended: boolean; error?: string }>((res) => {
    const r = { audio: 0, ended: false, error: undefined as string | undefined };
    const s = c.newSession();
    s.onAudio = () => { r.audio++; };
    s.onEnd = () => { r.ended = true; res(r); };
    s.onError = (e) => { r.error = e.message; res(r); };
    s.sendText(text);
    s.finish();
  });
}

const logs: string[] = [];
const breeze = new Fake('Breeze'), volc = new Fake('豆包');
const tts = new FallbackTts(breeze, () => volc, (_l, t) => logs.push(t), { firstAudioMs: 100, recheckMs: 50 });

let r = await say(tts, '你好呀。');
check('Breeze 好的时候用 Breeze', r.ended && breeze.said.at(-1) === '你好呀。' && volc.said.length === 0);

breeze.mode = 'error';
r = await say(tts, '刚才那句没说完。');
check('Breeze 出错：这段话改用豆包说，一个字不丢', r.ended && !r.error && volc.said.at(-1) === '刚才那句没说完。', JSON.stringify(r));
check('换豆包时记一条日志', logs.length === 1 && /豆包/.test(logs[0]), logs.join(' | '));
const before = breeze.sessions;
r = await say(tts, '接着说。');
check('之后直接用豆包，不再先试 Breeze', r.ended && breeze.sessions === before && volc.said.at(-1) === '接着说。');

breeze.mode = 'ok';
await sleep(120);
check('Breeze 好了会自己换回来', !tts.usingBackup && /恢复/.test(logs.at(-1) ?? ''), logs.join(' | '));
r = await say(tts, '又回来了。');
check('换回来后用 Breeze', breeze.said.at(-1) === '又回来了。');

// 机器关了：连接一直不回（不报错也不出声）
breeze.mode = 'hang';
const t0 = Date.now();
r = await say(tts, '那台机器关了。');
check('一直没出声：超时后改用豆包说', r.ended && volc.said.at(-1) === '那台机器关了。' && Date.now() - t0 < 1000, `${Date.now() - t0}ms`);

// 启动时健康检查失败也换
const b2 = new Fake('Breeze'), v2 = new Fake('豆包');
b2.mode = 'error';
const t2 = new FallbackTts(b2, () => v2, () => {}, { firstAudioMs: 100, recheckMs: 10_000 });
await t2.warm();
check('健康检查失败：直接用豆包', t2.usingBackup);
r = await say(t2, '一开始就用豆包。');
check('健康检查失败后第一句就是豆包说', b2.sessions === 0 && v2.said.at(-1) === '一开始就用豆包。');
t2.close();

// 前一段还在出声，后一段排着队：不算坏
const b3 = new Fake('Breeze'), v3 = new Fake('豆包');
b3.mode = 'slow';
const t3 = new FallbackTts(b3, () => v3, () => {}, { firstAudioMs: 100 });
const all = await Promise.all([say(t3, '第一段。'), say(t3, '第二段。')]);
check('Breeze 正常但慢一点：不误换豆包', all.every((x) => x.ended) && v3.said.length === 0 && !t3.usingBackup);

tts.close();
console.log(fails ? `\n${fails} 项没通过` : '\n全部通过');
process.exit(fails ? 1 : 0);
