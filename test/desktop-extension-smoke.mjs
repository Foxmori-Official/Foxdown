import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import playwright from 'playwright';
const require = createRequire(import.meta.url);

const root = fileURLToPath(new URL('../', import.meta.url));
const { version } = require('../package.json');
const releases = 'https://github.com/Foxmori-Official/Foxdown/releases';
const nextVersion = version.replace(/\d+$/, patch => Number(patch) + 1);
const releaseFixture = (version, available) => ({ version, available, releaseUrl: `${releases}/tag/v${version}` });
const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'foxdown-ui-'));
const shots = process.env.FOXDOWN_SCREENSHOT_DIR || path.join(temp, 'screenshots');
await fs.mkdir(shots, { recursive: true });
const chrome = process.env.FOXDOWN_CHROME_PATH || playwright.chromium.executablePath();
async function freePort() {
  const server = http.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}
const port = await freePort();
const origin = 'http://127.0.0.1:' + port;
const data = path.join(temp, 'data');
const downloads = path.join(temp, 'downloads');
const engineDir = process.env.FOXDOWN_TEST_ENGINES || path.join(root, 'bin', (process.platform === 'darwin' ? 'mac' : 'win') + '-' + process.arch);
const token = 'foxdown-ui-fixture';
await fs.mkdir(data);
await fs.writeFile(path.join(data, 'settings.json'), JSON.stringify({
  locale: 'en', btTrackerAutoUpdate: false, enableDht: false, btEnableLpd: false, rpcPort: await freePort(),
}));
let desktop;
let browser;
let mediaFixture;
try {
  const packagedDirectory = process.platform === 'darwin'
    ? (process.arch === 'arm64' ? 'mac-arm64' : 'mac')
    : (process.arch === 'arm64' ? 'win-arm64-unpacked' : 'win-unpacked');
  const packaged = process.env.FOXDOWN_PACKAGED_EXE || (process.env.FOXDOWN_TEST_PACKAGED === '1'
    ? path.join(root, 'dist-electron', packagedDirectory, process.platform === 'darwin'
      ? 'Foxdown.app/Contents/MacOS/Foxdown' : 'Foxdown.exe') : undefined);
  const env = { ...process.env, FOXDOWN_PORT: String(port), DATA_DIR: data, DOWNLOAD_DIR: downloads, API_TOKEN: token };
  if (packaged) delete env.FOXDOWN_BIN_DIR;
  else env.FOXDOWN_BIN_DIR = engineDir;
  delete env.FOXDOWN_YTDLP_PATH;
  desktop = await playwright._electron.launch({
    executablePath: packaged || require('electron'),
    args: [...(packaged ? [] : [root]), '--user-data-dir=' + path.join(temp, 'desktop-profile')],
    cwd: root,
    env,
  });

  const app = await desktop.firstWindow();
  const jsErrors = [];
  app.on('pageerror', error => jsErrors.push(error.message));
  try { await app.waitForURL(origin + '/', { timeout: 20000 }); }
  catch (error) { console.error(await app.locator('body').innerText()); throw error; }
  await app.locator('.conn-status.unauthorized').waitFor();
  await app.locator('#connectionToken').fill(token);
  await app.locator('.connection-card button[type=submit]').click();
  await app.locator('.conn-status.online').waitFor();
  const menuUpdate = await desktop.evaluate(async ({ app, Menu, dialog, shell }, { releases, version, nextVersion }) => {
    const menu = Menu.getApplicationMenu();
    const parent = menu.items.find(item => item.submenu?.getMenuItemById('check-for-updates'));
    const item = parent?.submenu.getMenuItemById('check-for-updates');
    if (!item) throw new Error('The desktop menu has no update command');
    const originalFetch = globalThis.fetch;
    const originalDialog = dialog.showMessageBox;
    const originalOpen = shell.openExternal;
    const requests = [];
    const messages = [];
    const opened = [];
    const disabledDuringCheck = [];
    try {
      for (const [tag, action, failToOpen] of [[version, 0], [nextVersion, 1], [nextVersion, 0], [null, 0], [nextVersion, 0, true]]) {
        shell.openExternal = async url => {
          if (failToOpen) throw new Error('Browser unavailable');
          opened.push(url);
        };
        globalThis.fetch = async (url, options) => {
          if (url !== releases + '/latest') return originalFetch(url, options);
          requests.push([options.method, options.credentials]);
          return tag ? { ok: true, url: releases + '/tag/v' + tag } : { ok: false, status: 503 };
        };
        dialog.showMessageBox = async (...args) => {
          const { message, detail, type, cancelId } = args.at(-1);
          messages.push({ message, detail, type, cancelId });
          return { response: action };
        };
        item.click({}, null, null);
        disabledDuringCheck.push(!item.enabled);
        item.click({}, null, null);
        for (let attempt = 0; !item.enabled; attempt++) {
          if (attempt >= 100) throw new Error('The update command did not re-enable after checking');
          await new Promise(resolve => setTimeout(resolve, 10));
        }
      }
    } finally {
      globalThis.fetch = originalFetch;
      dialog.showMessageBox = originalDialog;
      shell.openExternal = originalOpen;
    }
    return {
      label: item.label, parentLabel: parent.label,
      hasAbout: parent.submenu.items.some(entry => entry.id === 'about-foxdown'),
      chinese: app.getLocale().startsWith('zh'), disabledDuringCheck, requests, messages, opened,
    };
  }, { releases, version, nextVersion });
  assert.equal(menuUpdate.label, menuUpdate.chinese ? '检查更新…' : 'Check for Updates…');
  if (process.platform === 'darwin') {
    assert.equal(menuUpdate.parentLabel, 'Foxdown');
    assert.equal(menuUpdate.hasAbout, true);
  } else {
    assert.equal(menuUpdate.parentLabel, menuUpdate.chinese ? '帮助' : 'Help');
  }
  assert.deepEqual(menuUpdate.disabledDuringCheck, Array.from({ length: 5 }, () => true));
  assert.deepEqual(menuUpdate.requests, Array.from({ length: 5 }, () => ['HEAD', 'omit']));
  assert.equal(menuUpdate.messages[0].message, menuUpdate.chinese ? 'Foxdown 已是最新版本。' : 'Foxdown is up to date.');
  assert.ok(menuUpdate.messages[0].detail.endsWith('v' + version));
  assert.equal(menuUpdate.messages[1].message, menuUpdate.chinese ? `发现新版本 v${nextVersion}` : `Version v${nextVersion} is available.`);
  assert.equal(menuUpdate.messages[1].cancelId, 1);
  assert.equal(menuUpdate.messages[3].type, 'warning');
  assert.equal(menuUpdate.messages.at(-1).message,
    menuUpdate.chinese ? '无法打开发布页面。' : 'Could not open the release page.');
  assert.equal(menuUpdate.messages.at(-1).type, 'warning');
  assert.deepEqual(menuUpdate.opened, [`${releases}/tag/v${nextVersion}`]);

  const clickAbout = () => desktop.evaluate(({ Menu }) => {
    Menu.getApplicationMenu().getMenuItemById('about-foxdown').click({}, null, null);
  });
  async function openAbout() {
    const opened = desktop.waitForEvent('window');
    await clickAbout();
    const page = await opened;
    page.on('pageerror', error => console.error('About Foxdown:', error.message));
    await page.locator('#actions:not([hidden]), #error:not([hidden])').waitFor();
    assert.equal(await page.locator('#error').isVisible(), false, await page.locator('#error').textContent());
    const panel = await desktop.browserWindow(page);
    const nativeVisible = await panel.evaluate(async window => {
      for (let attempt = 0; attempt < 40 && !window.isVisible(); attempt++) {
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      return window.isVisible();
    });
    await panel.dispose();
    assert.equal(nativeVisible, true, 'The native About window must be visible');
    return page;
  }
  const about = await openAbout();
  assert.equal(await about.title(), 'About Foxdown');
  assert.equal(await about.locator('#version').innerText(), `v${version}`);
  await about.waitForFunction(() => {
    const image = document.querySelector('.app-icon');
    return image.complete && image.naturalWidth > 0;
  });
  await clickAbout();
  assert.equal(desktop.windows().filter(page => new URL(page.url()).pathname.endsWith('/about.html')).length, 1);
  const licenseButton = about.getByRole('button', { name: 'Full license', exact: true });
  await licenseButton.focus();
  await about.keyboard.press('Enter');
  const licenseDialog = about.getByRole('dialog', { name: 'License and notices', exact: true });
  await licenseDialog.waitFor();
  assert.equal(await licenseDialog.locator('pre').textContent(), await fs.readFile(path.join(root, 'LICENSE'), 'utf8'));
  await about.keyboard.press('Escape');
  assert.equal(await licenseDialog.count(), 0);
  assert.equal(await licenseButton.evaluate(element => element === document.activeElement), true);
  await about.screenshot({ path: path.join(shots, 'about-foxdown.png'), animations: 'disabled' });

  await desktop.evaluate(({ shell }) => {
    const open = shell.openExternal;
    const urls = [];
    shell.openExternal = async url => { urls.push(url); };
    globalThis.aboutLinkFixture = { urls, restore: () => { shell.openExternal = open; } };
  });
  try {
    await about.getByRole('link', { name: 'GitHub project', exact: true }).click();
    await about.getByRole('link', { name: 'Releases', exact: true }).click();
    await about.evaluate(() => { window.open('https://example.invalid/'); });
    assert.deepEqual(await desktop.evaluate(() => globalThis.aboutLinkFixture.urls),
      ['https://github.com/Foxmori-Official/Foxdown', releases]);
  } finally {
    await desktop.evaluate(() => {
      globalThis.aboutLinkFixture.restore();
      delete globalThis.aboutLinkFixture;
    });
  }
  await about.close();
  const settingsFile = path.join(data, 'settings.json');
  const settingsBeforeAbout = await fs.readFile(settingsFile, 'utf8');
  try {
    await fs.writeFile(settingsFile, JSON.stringify({ ...JSON.parse(settingsBeforeAbout), locale: 'zh-CN', theme: 'dark' }));
    const localizedAbout = await openAbout();
    assert.equal(await localizedAbout.title(), '关于 Foxdown');
    assert.equal(await localizedAbout.locator('html').getAttribute('data-theme'), 'dark');
    await localizedAbout.getByRole('button', { name: '完整许可证', exact: true }).waitFor();
    await localizedAbout.screenshot({ path: path.join(shots, 'about-foxdown-dark.png'), animations: 'disabled' });
    await localizedAbout.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
    await localizedAbout.screenshot({ path: path.join(shots, 'about-foxdown-zh.png'), animations: 'disabled' });
    await localizedAbout.close();
  } finally {
    await fs.writeFile(settingsFile, settingsBeforeAbout);
  }
  const packageBin = packaged ? (process.platform === 'darwin'
    ? path.join(path.dirname(path.dirname(packaged)), 'Resources/runtime/bin')
    : path.join(path.dirname(packaged), 'resources/runtime/bin')) : engineDir;
  await fs.access(path.join(packageBin, process.platform === 'darwin' ? 'media/bin/ffprobe' : 'ffprobe.exe'));
  await fs.access(path.join(packageBin, 'yt-dlp', process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp'));
  const settingsButton = app.getByRole('button', { name: 'Settings', exact: true });
  const navigation = app.locator('.side-nav nav');
  const guideLink = navigation.getByRole('link', { name: 'Browser extension setup', exact: true });
  assert.deepEqual(await navigation.locator(':scope > .nav-item > .nav-label').allTextContents(),
    ['Tasks', 'Settings', 'Browser extension setup']);
  assert.equal(await guideLink.getAttribute('href'), 'https://github.com/Foxmori-Official/Foxdown#browser-extension');
  assert.equal(await guideLink.getAttribute('target'), '_blank');
  const settingsNavigation = app.locator('.side-nav .settings-subnav');
  await settingsNavigation.waitFor();
  const settingsTabs = settingsNavigation.getByRole('tab');
  assert.equal(await settingsTabs.count(), 7);
  assert.equal(await settingsNavigation.getByRole('tab', { selected: true }).count(), 0);
  await settingsNavigation.getByRole('tab', { name: 'General', exact: true }).click();
  await app.getByRole('tabpanel').first().waitFor();
  await settingsButton.click();
  assert.equal(await settingsNavigation.isVisible(), true);
  assert.equal(await settingsButton.getAttribute('aria-current'), 'page');
  assert.equal(await settingsNavigation.getByRole('tab', { name: 'Application', exact: true }).count(), 0);
  const sidebarLayout = await app.evaluate(() => {
    const sidebar = document.querySelector('.side-nav').getBoundingClientRect();
    const workspace = document.querySelector('.main-area').getBoundingClientRect();
    return { direction: getComputedStyle(document.querySelector('.app-layout')).flexDirection,
      sidebarRight: sidebar.right, workspaceLeft: workspace.left,
      horizontalCategoryBars: document.querySelectorAll('.settings-view [role=tablist]').length };
  });
  assert.equal(sidebarLayout.direction, 'row');
  assert.ok(sidebarLayout.sidebarRight <= sidebarLayout.workspaceLeft + 1, JSON.stringify(sidebarLayout));
  assert.equal(sidebarLayout.horizontalCategoryBars, 0);
  for (const tab of await settingsTabs.all()) {
    await tab.click();
    assert.equal(await app.getByRole('tabpanel').count(), 1, 'Only the selected settings category should be visible');
    const overflow = await app.evaluate(() => [...document.querySelectorAll('.side-nav, .settings-subnav, .main-body, .settings-view, .settings-form, .group-card')]
      .filter(element => element.getBoundingClientRect().width > 0 && element.scrollWidth > element.clientWidth + 1)
      .map(element => ({ className: element.className, width: element.clientWidth, content: element.scrollWidth })));
    assert.deepEqual(overflow, [], 'Settings must fit the desktop window without horizontal scrolling');
  }
  await app.getByRole('tab', { name: 'RPC / Remote Access', exact: true }).click();
  await app.locator('#sec-rpc .el-switch').click();
  await app.locator('.el-message-box').waitFor();
  await delay(700);
  const pendingSettings = await (await fetch(origin + '/api/v1/settings', { headers: { Authorization: 'Bearer ' + token } })).json();
  assert.equal(pendingSettings.rpcListenAll, false, 'An unconfirmed switch must not autosave remote RPC access');
  await app.locator('.el-message-box').getByRole('button', { name: 'Cancel', exact: true }).click();
  assert.equal(await app.locator('#sec-rpc').getByRole('switch').getAttribute('aria-checked'), 'false');
  await app.getByRole('tab', { name: 'General', exact: true }).click();
  const generalPanel = app.getByRole('tabpanel', { name: 'General', exact: true });
  const loginSwitch = generalPanel.locator('.el-switch').filter({
    has: app.getByRole('switch', { name: 'Open Foxdown at login', exact: true }),
  });
  await loginSwitch.waitFor();
  assert.equal(await generalPanel.locator('#app-version').count(), 0);
  assert.equal(await generalPanel.getByRole('button', { name: 'Check for updates', exact: true }).count(), 0);
  const rowOrder = await loginSwitch.evaluate(switchControl => {
    const loginRow = switchControl.closest('.el-form-item');
    return {
      previousLabel: loginRow.previousElementSibling?.querySelector('.el-form-item__label')?.textContent.trim(),
      followedByAdvanced: loginRow.nextElementSibling?.matches('details.advanced-settings'),
    };
  });
  assert.deepEqual(rowOrder, { previousLabel: 'Resume interrupted downloads', followedByAdvanced: true });
  await settingsTabs.first().focus();
  await app.keyboard.press('End');
  const updatesPanel = app.getByRole('tabpanel', { name: 'Updates', exact: true });
  assert.equal(await updatesPanel.locator('#app-version').innerText(), `v${version}`);
  await app.screenshot({ path: path.join(shots, 'settings-updates.png'), animations: 'disabled' });
  let releaseRequest = 0;
  const localUpdateApi = `${origin}/api/v1/updates`;
  await app.route(localUpdateApi, async route => {
    assert.equal((await route.request().allHeaders()).authorization, `Bearer ${token}`);
    releaseRequest++;
    await route.fulfill(releaseRequest === 3 ? { status: 503, body: 'unavailable' }
      : { json: releaseRequest === 1 ? releaseFixture(version, false) : releaseFixture(nextVersion, true) });
  });
  const appCheck = updatesPanel.getByRole('button', { name: 'Check for updates', exact: true });
  const appUpdate = updatesPanel.locator('#app-update-status');
  await appCheck.click();
  await appUpdate.filter({ hasText: 'Foxdown is up to date.' }).waitFor();
  await appCheck.click();
  await appUpdate.filter({ hasText: `Version v${nextVersion} is available.` }).waitFor();
  assert.equal(await appUpdate.getByRole('link').getAttribute('href'), `https://github.com/Foxmori-Official/Foxdown/releases/tag/v${nextVersion}`);
  await appCheck.click();
  await appUpdate.filter({ hasText: 'Could not check for updates.' }).waitFor();
  assert.equal(await appUpdate.getByRole('link').count(), 0);
  await app.unroute(localUpdateApi);
  await settingsTabs.first().click();
  await app.keyboard.press('ArrowDown');
  assert.equal(await app.getByRole('tab', { name: 'RPC / Remote Access', exact: true }).getAttribute('aria-selected'), 'true');
  await app.keyboard.press('Home');
  assert.equal(await settingsTabs.first().getAttribute('aria-selected'), 'true');
  await app.keyboard.press('ArrowLeft');
  assert.equal(await settingsButton.evaluate(button => button === document.activeElement), true);
  assert.equal(await settingsNavigation.isVisible(), true);
  await app.keyboard.press('ArrowRight');
  assert.equal(await settingsTabs.first().evaluate(tab => tab === document.activeElement), true);
  const concurrency = app.locator('#sec-basic .num-stepper input').first();
  await concurrency.fill('6');
  await app.getByRole('tab', { name: 'RPC / Remote Access', exact: true }).click();
  await app.getByRole('button', { name: 'Tasks', exact: true }).click();
  assert.equal(await settingsNavigation.isVisible(), true);
  assert.equal(await settingsNavigation.getByRole('tab', { selected: true }).count(), 0);
  for (let attempt = 0; ; attempt++) {
    const saved = await (await fetch(origin + '/api/v1/settings', { headers: { Authorization: 'Bearer ' + token } })).json();
    if (saved.maxConcurrentDownloads === 6) break;
    assert.ok(attempt < 30, 'Pending settings must still save after leaving the settings view');
    await delay(100);
  }
  await settingsButton.click();
  assert.equal(await app.getByRole('tab', { name: 'RPC / Remote Access', exact: true }).getAttribute('aria-selected'), 'true');
  await app.getByRole('tab', { name: 'General', exact: true }).click();
  assert.equal(await concurrency.inputValue(), '6');
  await concurrency.fill('5');
  await settingsTabs.first().focus();
  // Download settings restart aria2; wait for the saved value and RPC readiness before testing the extension.
  for (let attempt = 0; ; attempt++) {
    const headers = { Authorization: 'Bearer ' + token };
    const [saved, health] = await Promise.all([
      fetch(origin + '/api/v1/settings', { headers }).then(response => response.json()),
      fetch(origin + '/api/v1/health', { headers }).then(response => response.json()),
    ]);
    if (saved.maxConcurrentDownloads === 5 && health.aria2) break;
    assert.ok(attempt < 100, 'Saved settings must leave the bundled download engine ready: ' + JSON.stringify(health));
    await delay(100);
  }
  const generalLayout = await app.evaluate(() => {
    const main = document.querySelector('.main-body');
    return { height: innerHeight, scrollHeight: main.scrollHeight, clientHeight: main.clientHeight,
      nestedScrollers: [...document.querySelectorAll('.settings-view, .settings-form, .group-card')].filter(element =>
        element.getBoundingClientRect().height > 0 && /auto|scroll/.test(getComputedStyle(element).overflowY)).length };
  });
  assert.equal(generalLayout.nestedScrollers, 0, 'Settings must use the main workspace scroll only');
  if (generalLayout.height >= 800) assert.ok(generalLayout.scrollHeight <= generalLayout.clientHeight + 1, JSON.stringify(generalLayout));
  await desktop.evaluate(({ dialog }, selected) => {
    globalThis.fixtureOpenDialog = dialog.showOpenDialog;
    globalThis.fixtureDialogCalls = [];
    dialog.showOpenDialog = async (_window, options) => {
      fixtureDialogCalls.push(options);
      return options.properties.includes('openFile') ? { canceled: true, filePaths: [] } : { canceled: false, filePaths: [selected] };
    };
  }, downloads);
  try {
    await app.locator('#sec-basic').getByRole('button', { name: 'Browse…', exact: true }).click();
    assert.equal(await app.locator('#sec-basic .el-input input').first().inputValue(), downloads);
    await app.getByRole('tab', { name: 'Post-processing', exact: true }).click();
    await app.locator('#sec-post').getByRole('button', { name: 'Browse…', exact: true }).click();
    assert.equal(await app.locator('#sec-post .el-input input').last().inputValue(), '');
    await app.getByRole('button', { name: 'Tasks', exact: true }).click();
    await app.getByRole('button', { name: 'New Task', exact: true }).click();
    const newTask = app.getByRole('dialog');
    await newTask.locator('.el-collapse-item__header').click();
    await newTask.getByRole('button', { name: 'Browse…', exact: true }).click();
    assert.equal(await newTask.locator('.el-collapse-item__content .el-input input').first().inputValue(), downloads);
    await newTask.getByRole('button', { name: 'Cancel', exact: true }).click();
    await settingsButton.click();
    await app.getByRole('tab', { name: 'General', exact: true }).click();
  } finally {
    await desktop.evaluate(({ dialog }) => {
      dialog.showOpenDialog = fixtureOpenDialog;
      delete globalThis.fixtureOpenDialog;
    });
  }
  const dialogCalls = await desktop.evaluate(() => fixtureDialogCalls);
  assert.deepEqual(dialogCalls.map(call => call.properties), [
    ['openDirectory', 'createDirectory'], ['openFile'], ['openDirectory', 'createDirectory'],
  ]);
  await app.screenshot({ path: path.join(shots, 'settings.png'), animations: 'disabled' });
  await app.getByRole('button', { name: 'Tasks', exact: true }).click();
  await app.getByRole('tab', { name: 'All', exact: true, selected: true }).waitFor();
  console.log(`Electron ${packaged ? 'packaged app' : 'host development runtime'} passed: persistent sidebar settings, category memory, pending autosave and login controls.`);

  await fs.mkdir(path.join(temp, 'browser/Default'), { recursive: true });
  const browserDownloads = path.join(temp, 'browser-downloads');
  await fs.writeFile(path.join(temp, 'browser/Default/Preferences'), JSON.stringify({ download: { default_directory: browserDownloads, prompt_for_download: false } }));
  browser = await playwright.chromium.launchPersistentContext(path.join(temp, 'browser'), {
    executablePath: chrome,
    headless: true,
    locale: 'en-US',
    viewport: { width: 1120, height: 820 },
    downloadsPath: browserDownloads,
    acceptDownloads: true,
    args: ['--disable-extensions-except=' + path.join(root, 'extension'), '--load-extension=' + path.join(root, 'extension')],
    ignoreDefaultArgs: ['--disable-extensions'],
  });

  const worker = browser.serviceWorkers()[0] || await browser.waitForEvent('serviceworker', { timeout: 15000 });
  const extension = new URL(worker.url()).origin;
  // chrome-extension URLs are parsed as opaque origins by Node URL.
  const extensionBase = worker.url().slice(0, worker.url().lastIndexOf('/'));
  assert.ok(extensionBase.startsWith('chrome-extension://'), extension);
  const guide = browser.pages().find(page => page.url().endsWith('/onboarding.html')) || await browser.newPage();
  if (!guide.url().endsWith('/onboarding.html')) await guide.goto(extensionBase + '/onboarding.html');
  await guide.waitForFunction(() => document.getElementById('serverUrl').value.length > 0);
  await guide.locator('#serverUrl').fill(origin);
  assert.ok(await guide.locator('#nextBtn').isDisabled());
  await guide.locator('#testBtn').click();
  await guide.getByText('Check the Web API token in Foxdown’s settings.', { exact: true }).waitFor();
  await guide.locator('#apiToken').fill(token);
  await guide.locator('#testBtn').click();
  await guide.locator('.test-state.ok').waitFor();
  await guide.screenshot({ path: path.join(shots, 'extension-guide.png'), animations: 'disabled' });
  await guide.locator('#nextBtn').click();
  await guide.locator('#nextBtn').click();
  const nextTab = browser.waitForEvent('page');
  await guide.locator('#demoBtn').click();
  const demo = await nextTab;
  await demo.waitForURL(origin + '/demo.html');
  const session = await browser.newCDPSession(demo);
  // Playwright's allowAndName behavior bypasses Chrome's filename interception event.
  await session.send('Browser.setDownloadBehavior', { behavior: 'default' });
  await worker.evaluate(() => {
    globalThis.fixtureDownloadEvents = [];
    chrome.downloads.onCreated.addListener(item => fixtureDownloadEvents.push({ created: item.url, id: item.id }));
  });
  await demo.locator('a[href="/api/v1/demo-file"]').click({ noWaitAfter: true });
  await guide.locator('#finishBtn').click();
  await guide.locator('[data-step="done"]').waitFor();

  const result = await app.locator('.task-name').filter({ hasText: /Foxdown-demo-file\.bin/ }).first();
  try { await result.waitFor({ timeout: 12000 }); }
  catch (error) {
    console.error('Extension cfg', await worker.evaluate(() => cfg()));
    console.error('Download events', await worker.evaluate(() => fixtureDownloadEvents));
    console.error('Downloads', await worker.evaluate(() => chrome.downloads.search({})));
    console.error('Backend tasks', await app.evaluate(async token => (await fetch('/api/v1/tasks', {headers:{Authorization: 'Bearer '+token}})).json(), token));
    throw error;
  }
  let length = 0;
  for (let attempt = 0; attempt < 30; attempt++) {
    length = await fs.stat(path.join(downloads, 'Foxdown-demo-file.bin')).then(stat => stat.size).catch(() => 0);
    if (length === 128 * 1024) break;
    await delay(250);
  }
  assert.equal(length, 128 * 1024);
  await guide.waitForFunction(async url => (await chrome.downloads.search({ url })).length === 0, origin + '/api/v1/demo-file', { timeout: 5000 });
  await app.screenshot({ path: path.join(shots, 'tasks.png'), animations: 'disabled' });
  const clearCompleted = app.getByRole('button', { name: 'Clear completed tasks', exact: true });
  await clearCompleted.click();
  const clearDialog = app.locator('.el-message-box');
  await clearDialog.getByText('Downloaded files will stay on disk.', { exact: false }).waitFor();
  await clearDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  assert.equal(await result.isVisible(), true);
  await clearCompleted.click();
  await clearDialog.getByRole('button', { name: 'Clear records', exact: true }).click();
  await result.waitFor({ state: 'hidden' });
  assert.equal((await fs.stat(path.join(downloads, 'Foxdown-demo-file.bin'))).size, length);
  const options = await browser.newPage();
  await options.goto(extensionBase + '/options.html');
  await options.waitForFunction(() => document.getElementById('serverUrl').value.startsWith('http'));
  assert.deepEqual(await options.locator('#locale option').evaluateAll(options => options.map(option => option.value)), ['auto', 'en', 'zh-CN']);
  await options.locator('#locale').selectOption('zh-CN');
  await options.waitForFunction(() => document.documentElement.lang === 'zh-CN');
  await options.locator('#locale').selectOption('en');
  await options.waitForFunction(() => document.documentElement.lang === 'en');
  await options.locator('#extensionVersion').filter({ hasText: `v${version}` }).waitFor();
  // Playwright routes only intercept the first URL in a redirect chain.
  // Stub the final response for this UI check, while updates.test covers its request and validation.
  await options.evaluate(({ releases, nextVersion }) => {
    const original = window.fetch;
    window.fetch = (url, init) => url === `${releases}/latest`
      ? Promise.resolve({ ok: true, url: `${releases}/tag/v${nextVersion}` })
      : original(url, init);
  }, { releases, nextVersion });
  await options.locator('#extensionCheckUpdates').click();
  const extensionUpdate = options.locator('#extensionUpdateStatus');
  await extensionUpdate.filter({ hasText: `Version v${nextVersion} is available.` }).waitFor();
  assert.equal(await options.locator('#extensionUpdateLink').getAttribute('href'),
    `https://github.com/Foxmori-Official/Foxdown/releases/download/v${nextVersion}/Foxdown-extension.zip`);
  await options.locator('#locale').selectOption('zh-CN');
  await extensionUpdate.filter({ hasText: `发现新版本 v${nextVersion}` }).waitFor();
  await options.locator('#locale').selectOption('en');
  await extensionUpdate.filter({ hasText: `Version v${nextVersion} is available.` }).waitFor();
  assert.equal(await options.locator('#serverUrl').inputValue(), origin);
  const aria2 = path.join(packageBin, process.platform === 'win32' ? 'aria2c.exe' : 'aria2c');
  const aria2Version = /^aria2 version (\S+)/m.exec(execFileSync(aria2, ['--version'], {
    encoding: 'utf8', timeout: 10000,
  }))?.[1];
  assert.ok(aria2Version, 'The bundled aria2 executable must report its version');
  await options.locator('#test').click();
  await options.locator('#status.ok').filter({ hasText: aria2Version }).waitFor();
  await options.waitForFunction(() => document.getElementById('dashboardConnection').textContent === 'Connected');
  assert.match(await options.locator('#dashboardDownload').innerText(), /^\d+(?:\.\d+)? (?:B|KB|MB|GB)\/s$/);
  const settingsLayout = await options.evaluate(() => {
    const left = document.querySelector('.dashboard').getBoundingClientRect();
    const right = document.querySelector('.settings-content').getBoundingClientRect();
    return { leftEdge: left.right, rightEdge: right.left, columns: getComputedStyle(document.querySelector('.settings-layout')).gridTemplateColumns };
  });
  assert.ok(settingsLayout.leftEdge < settingsLayout.rightEdge, JSON.stringify(settingsLayout));
  await options.screenshot({ path: path.join(shots, 'options-dashboard.png'), animations: 'disabled' });
  await options.setViewportSize({ width: 390, height: 844 });
  assert.ok(await options.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Settings must fit a narrow viewport');
  await options.setViewportSize({ width: 1120, height: 820 });
  await options.locator('#enabled').uncheck();
  await options.locator('#save').click();
  const popup = await browser.newPage();
  await popup.goto(extensionBase + '/popup.html');
  await popup.waitForFunction(() => document.getElementById('state').textContent.length > 0);
  assert.equal(await popup.locator('#popupVersion').innerText(), `v${version}`);
  assert.equal(await popup.locator('#capture').isChecked(), false);
  await popup.screenshot({ path: path.join(shots, 'extension-popup.png'), animations: 'disabled' });

  // Exercise the real Chrome APIs used by the review fixes, including header
  // modification for a protected media resource and user-selected batch links.
  const mediaPath = path.join(temp, 'preview.webm');
  const ffmpeg = path.join(packageBin, process.platform === 'darwin' ? 'media/bin/ffmpeg' : 'ffmpeg.exe');
  execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=128x96:r=10',
    '-t', '1', '-c:v', 'libvpx', mediaPath], { stdio: 'pipe', timeout: 20000 });
  const mediaBytes = await fs.readFile(mediaPath);
  const previewRequests = [];
  const tinyFile = Buffer.alloc(2949, 0x61);
  const slowFile = Buffer.alloc(32 * 1024 * 1024, 0x66);
  let mediaOrigin;
  mediaFixture = http.createServer((request, response) => {
    const pathname = new URL(request.url, 'http://localhost').pathname;
    if (pathname === '/watch') {
      response.setHeader('Content-Type', 'text/html');
      response.end(`<!doctype html><title>Media fixture</title>
        <a href="/archive.zip">Archive</a><a href="/navigation.html">Navigation</a>
        <a href="/slow.bin" download>Slow download</a>
        <a href="/tiny.txt" download>Small download</a><a href="/torrent-fixture">Torrent download</a><img src="/favicon.png">
        <script>
          window.__INITIAL_STATE__ = {video: './hidden.mp4', hlsManifestUrl: './fixture-manifest?id=1'};
          fetch('/preview.webm');
        </script>`);
    } else if (pathname === '/preview.webm') {
      previewRequests.push({ referer: request.headers.referer });
      if (request.headers.referer !== mediaOrigin + '/watch') return response.writeHead(403).end();
      response.writeHead(200, { 'Content-Type': 'video/webm', 'Content-Length': mediaBytes.length });
      response.end(mediaBytes);
    } else if (pathname === '/video-page') {
      response.setHeader('Content-Type', 'text/html');
      response.end('<!doctype html><title>Resolver fixture</title><video src="/video.webm"></video>');
    } else if (pathname === '/media-worker.js') {
      response.setHeader('Content-Type', 'text/javascript');
      response.end(`self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
        self.addEventListener('fetch', event => {
          if (new URL(event.request.url).pathname === '/worker-manifest') {
            event.respondWith(new Response('#EXTM3U', { headers: { 'Content-Type': 'application/vnd.apple.mpegurl' } }));
          }
        });`);
    } else if (pathname === '/video.webm') {
      response.writeHead(200, { 'Content-Type': 'video/webm', 'Content-Length': mediaBytes.length });
      response.end(mediaBytes);
    } else if (pathname === '/torrent-fixture') {
      response.writeHead(200, { 'Content-Type': 'application/x-bittorrent', 'Content-Disposition': 'attachment; filename="fixture.torrent"' });
      response.end(tinyFile);
    } else if (pathname === '/tiny.txt') {
      response.writeHead(200, {
        'Content-Type': 'text/plain', 'Content-Disposition': 'attachment; filename="tiny.txt"',
        'Content-Length': tinyFile.length,
      });
      response.end(tinyFile);
    } else if (pathname === '/slow.bin') {
      const range = request.headers.range?.match(/^bytes=(\d+)-(\d*)$/);
      let offset = range ? Number(range[1]) : 0;
      const end = range?.[2] ? Number(range[2]) : slowFile.length - 1;
      response.writeHead(range ? 206 : 200, {
        'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment; filename="slow.bin"',
        'Content-Length': end - offset + 1, 'Accept-Ranges': 'bytes',
        ...(range ? { 'Content-Range': `bytes ${offset}-${end}/${slowFile.length}` } : {}),
      });
      const timer = setInterval(() => {
        if (response.writableNeedDrain) return;
        const next = Math.min(offset + 64 * 1024, end + 1);
        response.write(slowFile.subarray(offset, next));
        offset = next;
        if (offset > end) { clearInterval(timer); response.end(); }
      }, 100);
      response.once('close', () => clearInterval(timer));
    } else if (pathname === '/archive.zip') {
      response.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': 7 });
      response.end('fixture');
    } else response.writeHead(404).end();
  });
  mediaFixture.listen(0, '127.0.0.1');
  await once(mediaFixture, 'listening');
  mediaOrigin = 'http://127.0.0.1:' + mediaFixture.address().port;
  const resolved = await fetch(origin + '/api/v1/media/resolve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ url: mediaOrigin + '/video-page' }),
    signal: AbortSignal.timeout(30000),
  });
  const resolvedMedia = await resolved.json();
  assert.equal(resolved.status, 200, JSON.stringify(resolvedMedia));
  assert.equal(resolvedMedia.available, true);
  assert.deepEqual(resolvedMedia.videos.map(({ url, type }) => ({ url, type })), [
    { url: mediaOrigin + '/video.webm', type: 'WEBM' },
  ]);
  console.log('Bundled yt-dlp resolved an HTML video page through the desktop API.');
  const watch = await browser.newPage();
  await watch.goto(mediaOrigin + '/watch');
  await watch.evaluate(origin => window.postMessage({
    type: 'kimi-deep-search-result', urls: [origin + '/forged.mp4'],
  }, location.origin), mediaOrigin);
  const mediaTabId = await worker.evaluate(async url => (await chrome.tabs.query({ url }))[0].id, mediaOrigin + '/watch');
  await popup.waitForFunction(async ({ tabId, url }) => {
    const media = await chrome.runtime.sendMessage({ type: 'getSniffedMedia', tabId });
    return media.some(entry => entry.url === url && entry.source === 'network');
  }, { tabId: mediaTabId, url: mediaOrigin + '/preview.webm' });
  await popup.waitForFunction(async tabId => {
    const media = await chrome.runtime.sendMessage({ type: 'getSniffedMedia', tabId });
    return media.length > 0 && await chrome.action.getBadgeText({ tabId }) === String(media.length);
  }, mediaTabId);
  assert.deepEqual(await worker.evaluate(tabId => chrome.action.getBadgeBackgroundColor({ tabId }), mediaTabId), [37, 99, 235, 255]);
  await options.bringToFront();
  const resourceWindow = browser.waitForEvent('page');
  await options.locator('#dashboardResources').click();
  const resources = await resourceWindow;
  await resources.waitForURL(new RegExp('popup\\.html\\?tabId=' + mediaTabId));
  await resources.locator('.media-item').filter({ hasText: 'preview.webm' }).waitFor();
  assert.equal(await resources.locator('#sniffCapture').isChecked(), true);
  await resources.close();
  await popup.evaluate(() => loadMedia());
  await popup.locator('#mediaBox').waitFor();
  assert.equal(await popup.locator('#sniffCapture').isChecked(), true);
  await popup.locator('.media-item').filter({ hasText: 'preview.webm' }).waitFor();
  await popup.evaluate(async tabId => {
    const media = await chrome.runtime.sendMessage({ type: 'getSniffedMedia', tabId });
    await previewMedia(media.find(entry => entry.url.endsWith('/preview.webm')), tabId);
  }, mediaTabId);
  await popup.locator('#previewPlayer video').waitFor();
  try { await popup.waitForFunction(() => document.querySelector('#previewPlayer video')?.readyState >= 2, null, { timeout: 10000 }); }
  catch (error) {
    console.error('Preview requests', previewRequests);
    console.error('Preview rules', await worker.evaluate(() => chrome.declarativeNetRequest.getSessionRules()));
    console.error('Preview state', await popup.locator('#previewPlayer video').evaluate(player => ({
      readyState: player.readyState, error: player.error && { code: player.error.code, message: player.error.message },
    })));
    throw error;
  }
  assert.ok(previewRequests.length >= 2);
  assert.ok(previewRequests.every(request => request.referer === mediaOrigin + '/watch'));
  await popup.locator('#previewClose').click();
  await worker.evaluate(async () => {
    for (let attempt = 0; attempt < 100; attempt++) {
      if ((await chrome.declarativeNetRequest.getSessionRules()).length === 0) return;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error('Preview header rules were not removed after closing the player');
  });
  await watch.evaluate(async () => {
    const controlled = new Promise(resolve => navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true }));
    await navigator.serviceWorker.register('/media-worker.js');
    if (!navigator.serviceWorker.controller) await controlled;
    await (await fetch('/worker-manifest')).text();
  });
  await popup.evaluate(tabId => chrome.runtime.sendMessage({ type: 'triggerDeepSearch', tabId }), mediaTabId);
  const scanned = await popup.evaluate(tabId => chrome.runtime.sendMessage({ type: 'getSniffedMedia', tabId }), mediaTabId);
  assert.ok(scanned.some(entry => entry.url === mediaOrigin + '/hidden.mp4' && entry.source === 'deepSearch'));
  assert.ok(scanned.some(entry => entry.url === mediaOrigin + '/fixture-manifest?id=1' && entry.type === 'HLS'));
  assert.ok(scanned.some(entry => entry.url === mediaOrigin + '/worker-manifest' && entry.type === 'HLS'));
  assert.ok(!scanned.some(entry => entry.url === mediaOrigin + '/forged.mp4'));
  const links = await worker.evaluate(tabId => chrome.tabs.sendMessage(tabId, { type: 'kimi-collect-links' }), mediaTabId);
  assert.ok(links.includes(mediaOrigin + '/archive.zip'));
  assert.ok(!links.includes(mediaOrigin + '/navigation.html') && !links.includes(mediaOrigin + '/favicon.png'));
  const batchPage = browser.waitForEvent('page');
  await worker.evaluate(({ links, referer }) => confirmPageLinks(links, referer), { links, referer: mediaOrigin + '/watch' });
  const batch = await batchPage;
  await batch.waitForURL(/popup\.html\?mode=batch/);
  await batch.locator('#batchFilter').fill('.zip');
  await batch.locator('#batchAll').check();
  await batch.locator('#batchStart').click();
  for (let attempt = 0; ; attempt++) {
    const contents = await fs.readFile(path.join(downloads, 'archive.zip'), 'utf8').catch(() => '');
    if (contents === 'fixture') break;
    assert.ok(attempt < 60, 'Confirmed batch selection must reach the download service');
    await delay(100);
  }
  await batch.locator('#batchCancel').click();
  console.log('Review regression checks passed in Chromium: protected preview Referer, rule cleanup, direct deep-search results and confirmed batch download.');

  await worker.evaluate(() => writeSettings({ enabled: true, notifyComplete: false }));
  const btCapture = popup.getByRole('switch', { name: 'Capture BitTorrent downloads' });
  await popup.waitForFunction(() => document.querySelector('#captureBitTorrent').checked &&
    !document.querySelector('#captureBitTorrent').disabled);
  await btCapture.press('Space');
  await options.waitForFunction(() => !document.querySelector('#captureMagnet').checked);
  assert.equal(await popup.locator('#capture').isChecked(), true);
  assert.ok(await watch.evaluate(() => {
    const link = document.createElement('a');
    link.href = 'magnet:?xt=urn:btih:0123456789012345678901234567890123456789';
    let reached = false;
    link.addEventListener('click', event => { reached = true; event.preventDefault(); });
    document.body.append(link);
    link.click();
    link.remove();
    return reached;
  }), 'A disabled BitTorrent switch must allow the normal page click');
  await watch.getByRole('link', { name: 'Torrent download', exact: true }).click({ noWaitAfter: true });
  await guide.waitForFunction(async url => (await chrome.downloads.search({ url })).some(item => item.state === 'complete'),
    mediaOrigin + '/torrent-fixture', { timeout: 5000 });
  await btCapture.press('Space');
  await options.waitForFunction(() => document.querySelector('#captureMagnet').checked);
  console.log('BitTorrent switch updates settings immediately and leaves .torrent files and magnet clicks in Chrome when off.');
  // Give Chrome enough time to finish the response during the settings read.
  await worker.evaluate(() => {
    const read = cfg;
    cfg = async () => {
      await new Promise(resolve => setTimeout(resolve, 250));
      return read();
    };
    globalThis.restoreDownloadSettings = () => { cfg = read; };
  });
  try {
    await watch.getByRole('link', { name: 'Small download', exact: true }).click({ noWaitAfter: true });
    for (let attempt = 0; ; attempt++) {
      const contents = await fs.readFile(path.join(downloads, 'tiny.txt')).catch(() => null);
      if (contents?.equals(tinyFile)) break;
      assert.ok(attempt < 60, 'Foxdown must receive the small download');
      await delay(100);
    }
    await guide.waitForFunction(async url => (await chrome.downloads.search({ url })).length === 0,
      mediaOrigin + '/tiny.txt', { timeout: 5000 });
    const files = await fs.readdir(browserDownloads).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    assert.deepEqual(files.filter(name => name.startsWith('tiny')), [], 'Chrome must not save a second copy of the small download');
    console.log('A 2,949-byte attachment is saved once by Foxdown, even with a delayed settings read.');
  } finally {
    await worker.evaluate(() => restoreDownloadSettings());
  }
  await watch.getByRole('link', { name: 'Slow download', exact: true }).click({ noWaitAfter: true });
  await worker.evaluate(async tabId => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const [global, local] = await Promise.all([
        chrome.action.getBadgeText({}), chrome.action.getBadgeText({ tabId }),
      ]);
      if (global === '1' && local === '1') return;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error('An intercepted download must display badge 1 on every tab');
  }, mediaTabId);
  const repeatedCapture = await worker.evaluate(({ url, referer }) => sendToFoxdown(url, {
    referer, filename: 'slow.bin', reuseActive: true,
  }), { url: mediaOrigin + '/slow.bin', referer: mediaOrigin + '/watch' });
  assert.equal(repeatedCapture.reused, true, 'A repeated automatic handoff should return the active task');
  for (let attempt = 0; ; attempt++) {
    const length = await fs.stat(path.join(downloads, 'slow.bin')).then(stat => stat.size).catch(() => 0);
    const tasks = await (await fetch(origin + '/api/v1/tasks', { headers: { Authorization: 'Bearer ' + token } })).json();
    if (length === slowFile.length && tasks.tasks.some(task => task.name === 'slow.bin' && task.status === 'complete')) break;
    assert.ok(attempt < 200, 'The intercepted slow file must finish downloading');
    await delay(100);
  }
  await worker.evaluate(url => sendToFoxdown(url), mediaOrigin + '/missing.bin');
  await worker.evaluate(async () => {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await chrome.action.getBadgeText({}) === 'X') return;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error('A failed backend task must display X even with notifications disabled');
  });
  await popup.evaluate(() => loadTaskStatus());
  await popup.locator('#taskErrors').waitFor();
  assert.match(await popup.locator('#taskErrorList').innerText(), /missing\.bin/);
  await popup.evaluate(async () => { await load(); await loadTaskStatus(); await loadMedia(); });
  await popup.locator('body').screenshot({ path: path.join(shots, 'resource-and-error-status.png'), animations: 'disabled' });
  const failedTasks = await (await fetch(origin + '/api/v1/tasks', { headers: { Authorization: 'Bearer ' + token } })).json();
  const failedTask = failedTasks.tasks.find(task => task.name === 'missing.bin' && task.status === 'error');
  assert.ok(failedTask);
  await fetch(origin + '/api/v1/tasks/aria2/' + failedTask.id + '/action', {
    method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'delete', deleteFiles: true }),
  });
  console.log('Live status passed: per-tab blue resource counts, browser interception badge 1, failed task X, visible error details and default page-resource detection.');
  // A failed backend handoff must resume the browser's download.
  const closedPort = await freePort();
  await worker.evaluate(serverUrl => chrome.storage.local.set({ enabled: true, serverUrl }), 'http://127.0.0.1:' + closedPort);
  const priorIds = await worker.evaluate(async () => (await chrome.downloads.search({})).map(item => item.id));
  await watch.getByRole('link', { name: 'Small download', exact: true }).click({ noWaitAfter: true });
  let fallback;
  for (let attempt = 0; attempt < 50; attempt++) {
    const downloads = await worker.evaluate(() => chrome.downloads.search({}));
    fallback = downloads.find(item => !priorIds.includes(item.id) && item.url === mediaOrigin + '/tiny.txt' && item.state === 'complete');
    if (fallback) break;
    await delay(200);
  }
  assert.equal(fallback?.bytesReceived, tinyFile.length, 'Browser download must resume when Foxdown is unreachable');
  assert.deepEqual(await fs.readFile(fallback.filename), tinyFile);
  assert.deepEqual((await fs.readdir(downloads)).filter(name => name.startsWith('tiny')), ['tiny.txt']);
  const tokenless = await fetch(origin + '/api/v1/settings', {
    method: 'PUT', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ apiToken: '' }),
  });
  assert.equal(tokenless.status, 200);
  const restricted = await worker.evaluate(async ({ origin, outside }) => {
    const settings = await fetch(origin + '/api/v1/settings');
    const tasks = await fetch(origin + '/api/v1/tasks');
    const create = options => fetch(origin + '/api/v1/tasks', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: origin + '/api/v1/demo-file', options }),
    });
    const escaped = await create({ dir: outside });
    const ordinary = await create({});
    return { settings: settings.status, tasks: tasks.status, escaped: escaped.status, ordinary: ordinary.status };
  }, { origin, outside: path.join(temp, 'outside') });
  assert.deepEqual(restricted, { settings: 403, tasks: 200, escaped: 403, ordinary: 200 });
  assert.deepEqual(jsErrors, []);
  console.log('Tokenless Chromium worker passed: credentials and outside directories blocked, normal download handoff allowed.');
  console.log('Real Chromium MV3 passed: 401 → authenticated setup → tested origin demo → actual captured 128 KiB → settings and popup synchronization → browser fallback.');
} finally {
  await browser?.close();
  await desktop?.close();
  mediaFixture?.closeAllConnections();
  mediaFixture?.close();
  await fs.rm(temp, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
}
