import { build } from 'esbuild';
import { cpSync, mkdirSync } from 'node:fs';

const common = { bundle: true, sourcemap: true, logLevel: 'info' };

await Promise.all([
  build({ ...common, entryPoints: ['src/main/index.ts'], outfile: 'dist/main/index.js', platform: 'node', format: 'cjs', target: 'node22', external: ['electron', 'ws', 'sherpa-onnx-node'] }),
  build({ ...common, entryPoints: ['src/main/preload.ts'], outfile: 'dist/main/preload.js', platform: 'node', format: 'cjs', target: 'node22', external: ['electron'] }),
  build({ ...common, entryPoints: ['src/renderer/renderer.ts'], outfile: 'dist/renderer/renderer.js', platform: 'browser', format: 'iife', target: 'chrome140' }),
  build({ ...common, entryPoints: ['src/main/browser-e2e.ts'], outfile: 'dist/main/browser-e2e.js', platform: 'node', format: 'cjs', target: 'node22', external: ['electron', 'ws', 'sherpa-onnx-node'] }),
  build({ ...common, entryPoints: ['src/main/calibrate.ts'], outfile: 'dist/main/calibrate.js', platform: 'node', format: 'cjs', target: 'node22', external: ['electron'] }),
  build({ ...common, entryPoints: ['src/main/calibrate-preload.ts'], outfile: 'dist/main/calibrate-preload.js', platform: 'node', format: 'cjs', target: 'node22', external: ['electron'] }),
  build({ ...common, entryPoints: ['src/renderer/calibrate.ts'], outfile: 'dist/renderer/calibrate.js', platform: 'browser', format: 'iife', target: 'chrome140' }),
  build({ ...common, entryPoints: ['src/renderer/avatar-preview.ts'], outfile: 'dist/renderer/avatar-preview.js', platform: 'browser', format: 'iife', target: 'chrome140' }),
]);

mkdirSync('dist/renderer', { recursive: true });
cpSync('src/renderer/index.html', 'dist/renderer/index.html');
cpSync('src/renderer/calibrate.html', 'dist/renderer/calibrate.html');
cpSync('src/renderer/avatar-preview.html', 'dist/renderer/avatar-preview.html');

cpSync('src/renderer/avatar/assets', 'dist/renderer/avatar/assets', { recursive: true });
