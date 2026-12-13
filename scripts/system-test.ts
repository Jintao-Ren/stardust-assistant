// 系统控制（离线）：亮度计算、电量解析。npm run e2e system-test
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { planBrightness, describeBattery, BRIGHTNESS_STEP, SystemModule } from '../src/core/pipeline/modules/system';
import { darwinSystem, FOCUS_SHORTCUT, parseBattery } from '../src/core/platform/darwin/system';
import { Switches, switchDefaults } from '../src/core/pipeline/switches';
import type { SessionHost } from '../src/core/pipeline/host';
import type { AppConfig } from '../src/core/config';

let fails = 0;
const check = (name: string, ok: boolean, detail = '') => { if (!ok) fails++; console.log(`${ok ? '✓' : '✗'} ${name}${detail ? '：' + detail : ''}`); };

check('设定亮度', planBrightness(70, { level: 50 }) === 50);
check('调高一档', planBrightness(70, { change: BRIGHTNESS_STEP }) === 85);
check('最亮不超过 100', planBrightness(95, { change: 15 }) === 100);
check('最暗留 5%，不黑屏', planBrightness(10, { change: -15 }) === 5 && planBrightness(50, { level: 0 }) === 5);
check('level 优先于 change', planBrightness(70, { level: 30, change: 15 }) === 30);

const charging = parseBattery("Now drawing from 'AC Power'\n -InternalBattery-0 (id=1234567)\t76%; charging; 1:12 remaining present: true");
check('充电中', charging.present && charging.percent === 76 && charging.charging === true && charging.remaining === '1:12', JSON.stringify(charging));
check('充电中的说法', describeBattery(charging) === '电量 76%，正在充电，大约 1 小时 12 分钟充满。', describeBattery(charging));
const onBattery = parseBattery("Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1234567)\t42%; discharging; 3:05 remaining present: true");
check('用电池', onBattery.charging === false && !onBattery.onAC && describeBattery(onBattery).includes('还能用 3 小时 5 分钟'), describeBattery(onBattery));
const full = parseBattery("Now drawing from 'AC Power'\n -InternalBattery-0 (id=1234567)\t100%; charged; 0:00 remaining present: true");
check('充满了', full.onAC && !full.charging && describeBattery(full).includes('已经充满'), describeBattery(full));
const estimating = parseBattery("Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1234567)\t88%; discharging; (no estimate) present: true");
check('还在估算剩余时间', estimating.percent === 88 && estimating.remaining === undefined, describeBattery(estimating));
const desktop = parseBattery("Now drawing from 'AC Power'");
check('台式机没有电池', !desktop.present && describeBattery(desktop) === '这台电脑没有电池，一直插着电源。');

// ---- 系统勿扰：借快捷指令（假的命令执行器，不会动真实的系统）----
function focusSetup(installed: string[], withFiles = false, said = '打开系统的免打扰模式') {
  const root = mkdtempSync(path.join(tmpdir(), 'ivy-focus-'));
  const helper = path.join(root, 'bin', 'ivy-system');
  if (withFiles) { mkdirSync(path.join(root, '.cache/shortcuts'), { recursive: true }); for (const n of Object.values(FOCUS_SHORTCUT)) writeFileSync(path.join(root, '.cache/shortcuts', `${n}.shortcut`), 'x'); }
  const calls: string[] = [];
  const exec = async (cmd: string, args: string[]) => { calls.push(`${cmd} ${args.join(' ')}`.trim()); return cmd === 'shortcuts' && args[0] === 'list' ? installed.join('\n') : ''; };
  const switches = new Switches(switchDefaults({ dsh: { apiKey: 'x' } } as AppConfig));
  const m = new SystemModule({ switches, turnText: said } as unknown as SessionHost, darwinSystem({ helper, exec }));
  const tool = m.tools()[0];
  return { go: (action: string) => tool.run({ action }, {} as any), calls, switches };
}
let f = focusSetup([FOCUS_SHORTCUT.on, FOCUS_SHORTCUT.off]);
let r = await f.go('focus_on');
check('快捷指令装好了：运行“开启勿扰”', f.calls.includes(`shortcuts run ${FOCUS_SHORTCUT.on}`) && /打开系统的勿扰/.test(r), r);
check('开系统勿扰时顺带开了她自己的免打扰，并说明', f.switches.get('dnd') && /我自己的免打扰也一起开了/.test(r));
r = await f.go('focus_off');
check('关系统勿扰时一起关掉她自己的', f.calls.includes(`shortcuts run ${FOCUS_SHORTCUT.off}`) && !f.switches.get('dnd') && /也一起关了/.test(r), r);
check('说清楚读不到勿扰状态，不假装核实过', /读不到/.test(r));

f = focusSetup([FOCUS_SHORTCUT.on, FOCUS_SHORTCUT.off]);
f.switches.set('dnd', true); // 用户本来就开着她的免打扰
r = await f.go('focus_on'); r = await f.go('focus_off');
check('用户本来就开着的免打扰，关系统勿扰时不动', f.switches.get('dnd') === true && !/也一起关了/.test(r));

// 硬规则：用户没说系统，就不动系统（“免打扰”是她自己的）
for (const said of ['开启免打扰', '你别打扰我了', '开个免打扰我要开会']) {
  f = focusSetup([FOCUS_SHORTCUT.on, FOCUS_SHORTCUT.off], false, said);
  r = await f.go('focus_on');
  check(`「${said}」没提系统：拒绝，不运行快捷指令，并指向她自己的免打扰`, !f.calls.length && /set_self_mode/.test(r) && !f.switches.get('dnd'), r.slice(0, 40));
}
for (const said of ['打开系统的免打扰模式', '开启专注模式', '把电脑调成勿扰', '帮我把勿扰关了', '打开 Mac 的勿扰']) {
  f = focusSetup([FOCUS_SHORTCUT.on, FOCUS_SHORTCUT.off], false, said);
  r = await f.go('focus_off');
  check(`「${said}」明确说了系统：放行`, f.calls.some((c) => c.startsWith('shortcuts run')));
}

f = focusSetup([], true);
r = await f.go('focus_on');
check('没装快捷指令：不运行，帮忙打开导入窗口', !f.calls.some((c) => c.startsWith('shortcuts run')) && f.calls.filter((c) => c.startsWith('open ')).length === 2 && /导入窗口/.test(r), r);
check('没装时她自己的免打扰不会被动', !f.switches.get('dnd'));
f = focusSetup([], false);
r = await f.go('focus_on');
check('没装也没有文件：告诉用户怎么生成', /make-shortcuts\.mjs --open/.test(r) && !f.calls.some((c) => c.startsWith('open ')), r);

console.log(fails ? `\n${fails} 项失败` : '\n全部通过');
process.exit(fails ? 1 : 0);
