// 声纹真人校准录音工具：electron dist/main/calibrate.js（npm run calibrate）
// 录音保存在 data/calibration/<时间>/，用的是和应用完全相同的麦克风采集（含系统的回声消除与降噪），这样测出的分数才代表真实使用。
import { app, BrowserWindow, ipcMain, session, systemPreferences } from 'electron';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { STAGES } from '../core/speaker/calibration-plan';

interface ClipMeta { file: string; role: string; condition: string; kind: string; who?: string; prompt: string; sec: number; noiseRms: number }

const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14).replace(/^(\d{8})(\d{6})$/, '$1-$2');
const dir = path.join(process.cwd(), 'data/calibration', stamp);
const manifest: { created: string; clips: ClipMeta[] } = { created: new Date().toISOString(), clips: [] };

app.whenReady().then(async () => {
  mkdirSync(dir, { recursive: true });
  if (process.platform === 'darwin') await systemPreferences.askForMediaAccess('microphone');
  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => cb(permission === 'media'));

  ipcMain.handle('cal:init', () => ({ dir, stages: STAGES }));
  ipcMain.handle('cal:save', (_e, m: ClipMeta & { wav: ArrayBuffer }) => {
    const { wav, ...meta } = m;
    writeFileSync(path.join(dir, meta.file), Buffer.from(wav));
    manifest.clips = [...manifest.clips.filter((c) => c.file !== meta.file), meta];
    writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 1));
    return manifest.clips.length;
  });
  ipcMain.on('cal:quit', () => app.quit());

  const win = new BrowserWindow({
    width: 920, height: 680, backgroundColor: '#070b14', title: '声纹校准',
    webPreferences: { preload: path.join(__dirname, 'calibrate-preload.js'), contextIsolation: true, sandbox: true },
  });
  void win.loadFile(path.join(__dirname, '../renderer/calibrate.html'));
});
app.on('window-all-closed', () => app.quit());
