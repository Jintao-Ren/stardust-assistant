// 生成艾薇用的快捷指令（签好名、点一下就能导入）：node scripts/make-shortcuts.mjs [--open]
// 现在有：艾薇·开启勿扰 / 艾薇·关闭勿扰（macOS 没有开关专注模式的接口，只能借快捷指令的“设置专注模式”动作）。
// 签名（shortcuts sign --mode anyone）要连苹果服务器，第一次约 30 秒；签好的文件带着签名人的身份信息，
// 所以只生成在本机的 .cache/shortcuts，不进仓库——每个人在自己电脑上生成。--open 会打开导入窗口（要用户点“添加快捷指令”）。
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

/** 快捷指令文件就是属性列表：动作在 WFWorkflowActions 里，每个动作有标识和参数 */
const shortcut = (actions) => ({
  WFWorkflowActions: actions.map(([id, params]) => ({ WFWorkflowActionIdentifier: id, WFWorkflowActionParameters: params })),
  WFWorkflowClientVersion: '3514.0.4.200',
  WFWorkflowMinimumClientVersion: 1113,
  WFWorkflowMinimumClientVersionString: '1113',
  WFWorkflowIcon: { WFWorkflowIconGlyphNumber: 59782, WFWorkflowIconStartColor: 4274264319 },
  WFWorkflowImportQuestions: [],
  WFWorkflowTypes: [],
  WFQuickActionSurfaces: [],
  WFWorkflowInputContentItemClasses: [],
  WFWorkflowOutputContentItemClasses: [],
  WFWorkflowHasShortcutInputVariables: false,
  WFWorkflowHasOutputFallback: false,
});

/** “设置专注模式”：Enabled 1 开 / 0 关；不给 FocusModes 就是系统自带的“勿扰模式”（要开某个专注模式再加 FocusModes: { Identifier, DisplayString }） */
export const SHORTCUTS = {
  '艾薇·开启勿扰': shortcut([['is.workflow.actions.dnd.set', { Enabled: 1 }]]),
  '艾薇·关闭勿扰': shortcut([['is.workflow.actions.dnd.set', { Enabled: 0 }]]),
};

const out = path.join(process.cwd(), '.cache/shortcuts');
mkdirSync(out, { recursive: true });
const work = mkdtempSync(path.join(tmpdir(), 'ivy-shortcut-'));
for (const [name, def] of Object.entries(SHORTCUTS)) {
  const json = path.join(work, 'a.json'), plist = path.join(work, 'a.shortcut'), signed = path.join(out, `${name}.shortcut`);
  writeFileSync(json, JSON.stringify(def));
  execFileSync('plutil', ['-convert', 'binary1', '-o', plist, json]);
  execFileSync('shortcuts', ['sign', '--mode', 'anyone', '--input', plist, '--output', signed], { stdio: ['ignore', 'ignore', 'inherit'] });
  console.log(`已生成：${signed}`);
  if (process.argv.includes('--open')) execFileSync('open', [signed]);
}
