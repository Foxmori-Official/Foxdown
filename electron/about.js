const labels = {
  en: {
    title: 'About Foxdown',
    description: 'A download manager for files, BitTorrent, and HLS/DASH streams.',
    license: 'MIT License',
    project: 'GitHub project',
    releases: 'Releases',
    fullLicense: 'Full license',
    licenseTitle: 'License and notices',
    close: 'Close',
    licenseError: 'Could not read the bundled license.',
    infoError: 'Could not load Foxdown information. Reopen this window to try again.',
  },
  'zh-CN': {
    title: '关于 Foxdown',
    description: '支持文件、BT 和 HLS／DASH 流媒体下载。',
    license: 'MIT 许可证',
    project: 'GitHub 项目',
    releases: '发布版本',
    fullLicense: '完整许可证',
    licenseTitle: '许可证与第三方声明',
    close: '关闭',
    licenseError: '无法读取随应用附带的许可证。',
    infoError: '无法加载 Foxdown 信息。请重新打开此窗口。',
  },
};

const byId = id => document.getElementById(id);
const licenseDialog = byId('license');
byId('show-license').addEventListener('click', () => licenseDialog.showModal());
byId('close-license').addEventListener('click', () => licenseDialog.close());

void (async () => {
  try {
    const info = await window.foxdownAbout.getInformation();
    const copy = labels[info.locale] || labels.en;
    document.documentElement.lang = info.locale;
    document.documentElement.dataset.theme = info.theme;
    document.title = copy.title;
    byId('version').textContent = 'v' + info.version;
    byId('description').textContent = copy.description;
    byId('license-label').textContent = copy.license;
    byId('project').textContent = copy.project;
    byId('project').href = info.projectUrl;
    byId('releases').textContent = copy.releases;
    byId('releases').href = info.releasesUrl;
    byId('show-license').textContent = copy.fullLicense;
    byId('license-title').textContent = copy.licenseTitle;
    byId('close-license').textContent = copy.close;
    byId('license-text').textContent = info.license || copy.licenseError;
    byId('actions').hidden = false;
  } catch {
    const copy = navigator.language.startsWith('zh') ? labels['zh-CN'] : labels.en;
    byId('error').textContent = copy.infoError;
    byId('error').hidden = false;
  } finally {
    await document.querySelector('.app-icon').decode().catch(() => {});
    window.foxdownAbout.ready();
  }
})();
