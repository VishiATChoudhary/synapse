// Bridge for Synapse Browser's own window (renderer/web.html): its sidebar and bars ask the main process (web.mjs).
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('web', {
  act: async (action, args) => { const r = await ipcRenderer.invoke('web:act', { action, args }); if (r && !r.ok) throw new Error(r.error || 'Failed'); return r?.value; },
  state: () => ipcRenderer.invoke('web:state'),
  onState: (fn) => ipcRenderer.on('web:state', (_e, s) => fn(s)),
  onFocusUrl: (fn) => ipcRenderer.on('web:focus-url', () => fn()),
  onFocusFind: (fn) => ipcRenderer.on('web:focus-find', () => fn()),
});
