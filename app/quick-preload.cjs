// Quick chat (⌥S): the small floating window's only bridge. It asks the app for projects, agents and models, and
// sends one prompt to the Brain or to a new session in a project.
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('quick', {
  call: (action, args) => ipcRenderer.invoke('quick:call', { action, args }),
  hide: () => ipcRenderer.invoke('quick:hide'),
  onOpen: (fn) => ipcRenderer.on('quick:open', (_e, data) => fn(data)),
});
