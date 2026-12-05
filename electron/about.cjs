const { app, BrowserWindow, ipcMain, shell } = require('electron');
const fs = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const aboutFile = path.join(__dirname, 'about.html');
const aboutUrl = pathToFileURL(aboutFile).href;
const projectUrl = 'https://github.com/Foxmori-Official/Foxdown';
const releasesUrl = projectUrl + '/releases';

function createAboutCommand({ dataDir, logo, root }) {
  let window;

  const isAboutSender = event => {
    const frame = event.senderFrame;
    return event.sender === window?.webContents && frame && !frame.parent && frame.url === aboutUrl;
  };

  ipcMain.on('about-ready', event => {
    if (isAboutSender(event) && !window.isVisible()) window.show();
  });
  async function getInformation() {
    const [settings, license] = await Promise.all([
      fs.readFile(path.join(dataDir, 'settings.json'), 'utf8').then(JSON.parse).catch(() => null),
      fs.readFile(path.join(root, 'LICENSE'), 'utf8').catch(() => ''),
    ]);
    const locale = settings?.locale;
    const chinese = locale === 'zh-CN' || (locale !== 'en' && app.getLocale().startsWith('zh'));
    const theme = settings?.theme;
    return {
      version: app.getVersion(), locale: chinese ? 'zh-CN' : 'en', license,
      theme: theme === 'light' || theme === 'dark' ? theme : 'auto',
      projectUrl, releasesUrl,
    };
  }

  return function showAbout() {
    if (window && !window.isDestroyed()) {
      if (window.isVisible()) window.focus();
      return;
    }
    const panel = new BrowserWindow({
      title: app.getLocale().startsWith('zh') ? '关于 Foxdown' : 'About Foxdown',
      width: 420, height: 350, useContentSize: true,
      show: false, backgroundColor: '#faf9f4', icon: logo, skipTaskbar: true,
      autoHideMenuBar: true, resizable: false, minimizable: false, maximizable: false, fullscreenable: false,
      webPreferences: {
        preload: path.join(__dirname, 'about-preload.cjs'),
        nodeIntegration: false, contextIsolation: true, sandbox: true,
      },
    });
    window = panel;
    if (process.platform !== 'darwin') panel.removeMenu();
    panel.webContents.on('will-navigate', event => event.preventDefault());
    panel.webContents.setWindowOpenHandler(({ url }) => {
      if (url === projectUrl || url === releasesUrl) void shell.openExternal(url).catch(console.error);
      return { action: 'deny' };
    });
    panel.once('closed', () => {
      if (window === panel) window = null;
    });
    // Send initialization after the newly opened document and its preload are ready.
    void Promise.all([panel.loadFile(aboutFile), getInformation()]).then(([, info]) => {
      if (window === panel && !panel.isDestroyed()) panel.webContents.send('about-information', info);
    }).catch(error => {
      console.error('Could not open About Foxdown:', error.message);
      if (!panel.isDestroyed()) panel.close();
    });
  };
}

module.exports = { createAboutCommand };
