import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('cal', {
  init: () => ipcRenderer.invoke('cal:init'),
  save: (m: unknown) => ipcRenderer.invoke('cal:save', m),
  quit: () => ipcRenderer.send('cal:quit'),
});
