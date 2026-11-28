const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('foxdownAbout', {
  getInformation: () => ipcRenderer.invoke('about-information'),
  ready: () => ipcRenderer.send('about-ready'),
});
