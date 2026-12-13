// 测试入口（需要 config/volc.local.json；除 --offline 外会真实调用云服务）
//   npm run e2e                         完整跑 e2e-main（慢、花钱，适合阶段性验收）
//   npm run e2e -- 读书 角色             只跑名字或组里含这些关键词的场景（组 = 名字里“：”前面那段）
//   npm run e2e -- --list [关键词…]      列出场景不跑
//   npm run e2e -- --changed [基准]      按改动的文件挑测试（默认：相对 HEAD 的未提交改动；基准可以是 main~3 这类提交）；加 --dry 只看计划
//   npm test                             类型检查 + 不连网的离线测试（几秒钟，不花钱）
//   npm run e2e <脚本名>                 跑 scripts/<脚本名>.ts（例如 dsh-resume-test、kws-check）
import { build } from 'esbuild';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { OFFLINE_FREE, planFor } from './e2e-plan.mjs';

const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith('--')));
const rest = args.filter((a) => !a.startsWith('--'));

/** 打包并在本进程里跑一个脚本（脚本自己 process.exit） */
async function runHere(script) {
  await build({ entryPoints: [`scripts/${script}.ts`], bundle: true, platform: 'node', format: 'esm', outfile: 'dist/e2e.mjs', external: ['ws', 'sherpa-onnx-node'], target: 'node22', logLevel: 'warning', banner: { js: "import{createRequire}from'node:module';const require=createRequire(import.meta.url);" } });
  await import(new URL('../dist/e2e.mjs', import.meta.url));
}

/** 在子进程里跑一步，返回是否通过（多步串起来时用） */
function step(label, cmd, cmdArgs, env = {}) {
  console.log(`\n████ ${label}`);
  const r = spawnSync(cmd, cmdArgs, { stdio: 'inherit', env: { ...process.env, ...env } });
  return r.status === 0;
}

function offlineAvailable(name) {
  if (!existsSync(`scripts/${name}.ts`)) return false;
  // 声纹的两个离线测试需要模型和 speaker-proto 生成的音频缓存
  if (['speaker-test', 'calibrate-selftest'].includes(name)) return existsSync('models/speaker/tts-cache');
  return true;
}

function finish(results) {
  const bad = results.filter((r) => !r.ok);
  console.log(`\n████ 结果：${results.map((r) => `${r.ok ? '✓' : '✗'} ${r.label}`).join('  ')}`);
  process.exit(bad.length ? 1 : 0);
}

if (flags.has('--offline')) {
  const results = [{ label: '类型检查', ok: step('类型检查', 'npx', ['tsc', '--noEmit']) }];
  for (const name of OFFLINE_FREE) {
    if (!offlineAvailable(name)) { console.log(`\n（跳过 ${name}：缺少模型或音频缓存，见脚本开头的说明）`); continue; }
    results.push({ label: name, ok: step(name, 'node', ['scripts/e2e.mjs', name]) });
  }
  finish(results);
} else if (flags.has('--changed')) {
  const base = rest[0] ?? 'HEAD';
  const git = (...a) => execFileSync('git', a, { encoding: 'utf8' }).split('\n').filter(Boolean);
  const files = [...new Set([...git('diff', '--name-only', base), ...(rest[0] ? [] : git('ls-files', '--others', '--exclude-standard'))])];
  const plan = planFor(files);
  console.log(`改动的文件（相对 ${base}）：${files.length ? '\n  ' + files.join('\n  ') : '无'}`);
  console.log('\n测试计划：');
  console.log(`  类型检查：${plan.typecheck ? '跑' : '不需要'}`);
  console.log(`  离线测试：${plan.offline.join('、') || '无'}`);
  console.log(`  云端场景（关键词）：${plan.cloud.join('、') || '无'}`);
  for (const n of plan.notes) console.log(`  提醒：${n}`);
  if (plan.unknown.length) console.log(`  不知道该跑什么的文件（在 scripts/e2e-plan.mjs 里补规则，或完整跑一次）：${plan.unknown.join('、')}`);
  if (plan.cloud.length) {
    console.log('\n  会跑到的场景：');
    spawnSync('node', ['scripts/e2e.mjs', '--list', ...plan.cloud], { stdio: 'inherit' });
  }
  if (flags.has('--dry')) process.exit(0);
  const results = [];
  if (plan.typecheck) results.push({ label: '类型检查', ok: step('类型检查', 'npx', ['tsc', '--noEmit']) });
  for (const name of plan.offline) {
    if (!offlineAvailable(name)) { console.log(`\n（跳过 ${name}：缺少模型或音频缓存）`); continue; }
    results.push({ label: name, ok: step(name, 'node', ['scripts/e2e.mjs', name]) });
  }
  if (plan.cloud.length) results.push({ label: `e2e：${plan.cloud.join('、')}`, ok: step('e2e 场景', 'node', ['scripts/e2e.mjs', ...plan.cloud]) });
  if (!results.length) console.log('\n没有需要跑的测试。');
  finish(results);
} else if (rest.length && !flags.size && existsSync(`scripts/${rest[0]}.ts`)) { // 后面的参数留给脚本自己读（如 calibrate-analyze 的录音目录）
  await runHere(rest[0]);
} else {
  if (rest.length) process.env.E2E_ONLY = rest.join(',');
  if (flags.has('--list')) process.env.E2E_LIST = '1';
  await runHere('e2e-main');
}
