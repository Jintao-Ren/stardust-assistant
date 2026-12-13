// 会话拆出来的部件（离线）：任务管理器、能力开关。npm run e2e session-parts-test
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { TaskManager, taskGroup } from '../src/core/pipeline/tasks';
import { Switches, switchDefaults, switchKeyOf, NEEDS_RESTART } from '../src/core/pipeline/switches';
import type { AppConfig } from '../src/core/config';

let fails = 0;
const check = (name: string, ok: boolean, detail = '') => { if (!ok) fails++; console.log(`${ok ? '✓' : '✗'} ${name}${detail ? '：' + detail : ''}`); };

// ---- 任务管理器 ----
let t = 0;
const tm = new TaskManager(() => t);
const a = tm.start('play_music', '放晴天', 1);
check('正在做的任务算在跑', tm.isRunning(a));
tm.finish(a, '在放了');
check('没被打断的任务做完就移除，不进背景', tm.interrupted().length === 0 && tm.context().length === 0);

const b = tm.start('play_music', '放稻香', 2);
tm.interruptAll();
check('被打断后不算“这一轮在跑”', !tm.isRunning(b));
check('同类新操作能找到被打断的那个', tm.priorFor('media_control') === b && tm.priorFor('browser_open') === undefined);
check('背景里说还在进行', /还在进行/.test(tm.context()[0] ?? ''), tm.context()[0]);
let got = '';
void b.done.then((r) => { got = r; });
tm.finish(b, '在放稻香');
await Promise.resolve();
check('做完后等它的人拿到结果', got === '在放稻香');
check('背景里说做完了和结果', /做完了.*在放稻香/.test(tm.context()[0] ?? ''), tm.context()[0]);
check('做完的不再挡同类操作', tm.priorFor('play_music') === undefined);
t += 3 * 60_000;
check('3 分钟后从背景里清掉', tm.interrupted().length === 0);
check('浏览器操作是一类', taskGroup('browser_click') === taskGroup('weread_open'));

// ---- 能力开关 ----
const cfg = { dsh: { apiKey: 'x' }, companion: { enabled: false }, reminders: { voice: false } } as unknown as AppConfig;
const d = switchDefaults(cfg, true);
check('默认值来自配置文件', d.proactive === false && d.reminderVoice === false && d.briefing === true && d.web === true && d.expressions === true && d.dnd === true);
const dir = mkdtempSync(path.join(tmpdir(), 'ivy-switches-'));
const file = path.join(dir, 'switches.json');
const sw = new Switches(d, file);
const seen: string[] = [];
sw.onChange((k, on) => seen.push(`${k}=${on}`));
check('改了返回 true 并通知', sw.set('expressions', false) && seen.join() === 'expressions=false');
check('没变返回 false、不通知', !sw.set('expressions', false) && seen.length === 1);
check('只存用户改过的', JSON.stringify(JSON.parse(readFileSync(file, 'utf8'))) === '{"expressions":false}');
const sw2 = new Switches(switchDefaults(cfg), file);
check('重启后记得用户改过的', sw2.get('expressions') === false && sw2.get('briefing') === true);
check('一句话描述', /表情关/.test(sw2.describe()) && /联网查询开/.test(sw2.describe()), sw2.describe());
check('中文名、别名认得出', switchKeyOf('主动搭话') === 'proactive' && switchKeyOf('每日简报') === 'briefing' && switchKeyOf('联网') === 'web' && switchKeyOf('免打扰') === 'dnd' && switchKeyOf('什么') === undefined);
check('声纹识别默认跟着配置（没写就开）', d.voiceprint === true && switchDefaults({ ...cfg, speaker: { enabled: false } } as AppConfig).voiceprint === false);
check('声纹的说法认得出', switchKeyOf('声纹') === 'voiceprint' && switchKeyOf('声纹识别') === 'voiceprint' && switchKeyOf('认声音') === 'voiceprint');
check('表情和联网要重启大脑', NEEDS_RESTART.has('expressions') && NEEDS_RESTART.has('web') && !NEEDS_RESTART.has('dnd'));
check('语气开关认得出、改了要重启大脑', switchKeyOf('语气') === 'tone' && switchKeyOf('语气跟着情绪变') === 'tone' && NEEDS_RESTART.has('tone'));

console.log(fails ? `\n${fails} 项失败` : '\n全部通过');
process.exit(fails ? 1 : 0);
