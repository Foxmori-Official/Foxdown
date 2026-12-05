const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('foxdownAbout', {
  onInformation: callback => {
    ipcRenderer.once('about-information', (_event, info) => callback(info));
  },
  ready: () => ipcRenderer.send('about-ready'),
});
