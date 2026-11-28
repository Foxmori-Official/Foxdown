// Build-time engine preparation. Desktop installers include the prepared directory.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { access, chmod, cp, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';

const aria2Version = '1.37.0-motrix.27';
const aria2Release = `https://github.com/motrixapp/aria2/releases/download/v${aria2Version}`;
const aria2Source = 'https://raw.githubusercontent.com/motrixapp/aria2/d11487f133ea41c626f492f0b857895f7ae9a3ff';
const aria2Assets = {
  'darwin-arm64': {
    archive: '496399eb8c66b9d0d6488099b19350d6d2af637991c3d461bd9252ef93449415',
    binary: '4eed55bd4fea9429df9e8ac6e6f1b60d7fbc27904c913a48eb6d3a935d81c82c',
  },
  'darwin-x64': {
    archive: 'a965841c0d406b75c5ca78a6dd28774b72f878fdba6cdf61d687ccd1040456d6',
    binary: '0eaaf4bb207a3564888777de41f8638b54d1817d4af9a79b843cabcb5295ed04',
  },
  'win32-x64': {
    archive: '0c4085e8e23ca38534f927f9e4747d84e671a4a458df1dac0fdc6349e2b09540',
    binary: 'e0626a8b0b7cb6668f60bd02c2747fa4b7dfe8ac4d369880a3cc51855fa4e115',
  },
};
// Use the system ZIP-capable tar on Windows even if Git's GNU tar is on PATH.
const systemTar = process.platform === 'win32'
  ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
  : 'tar';
const macMediaIntegrity = {
  arm64: 'SSFe4diu+OZjdzF4M+J3Ip1vjR53gVUdawpHnZ5N1+5Sab+VfeJ8rxnEOUe7JfGuv1oSkBhyxY3gDEOQ5010Xg==',
  x64: 'rV0gxgpjkTKABk2h6UI9KmeU6uoXcGZ1GZwNd8zlk7vM9yLEgksMzt2/hE4QRTLty3ydUVDGyjd5TM6oTumw4w==',
};
const winMedia = 'https://github.com/eugeneware/ffmpeg-static/releases/download/b6.1.1';
const winHashes = {
  ffmpeg: '8883a3dffbd0a16cf4ef95206ea05283f78908dbfb118f73c83f4951dcc06d77',
  ffprobe: 'f309e6223ad89d2fe54bccd420a7709b66fd27540674e92309578ed491a43c8d',
};
const ytDlpVersion = '2026.11.23';
const ytDlpRelease = `https://github.com/yt-dlp/yt-dlp/releases/download/${ytDlpVersion}`;
const ytDlpSource = `https://raw.githubusercontent.com/yt-dlp/yt-dlp/${ytDlpVersion}`;
const ytDlpAssets = {
  darwin: {
    name: 'yt-dlp_macos.zip',
    launcher: 'yt-dlp_macos',
    hash: '43fc87fc581f64b48c366ce20b9cacb9c2949cc1ac4b9eca56fe25ac52dbb63b',
  },
  'win32-x64': {
    name: 'yt-dlp_win.zip',
    launcher: 'yt-dlp.exe',
    hash: '824860984b96ca01de09f98f7bfd74ed7bbdce72a3340b51af8b9dc5ee037a5f',
  },
  'win32-arm64': {
    name: 'yt-dlp_win_arm64.zip',
    launcher: 'yt-dlp_arm64.exe',
    hash: '289733d1c9be7b7be49f6eda99b1568a4a3bea3e56b047d2b9c57b8dc5eb66a4',
  },
  linux: {
    name: 'yt-dlp',
    hash: 'e8665ed64d6b9172773e812f891fb707a0cb1ee8d9ef4fc1acb00cabee4c5256',
  },
};

function digest(bytes, algorithm = 'sha256', encoding = 'hex') {
  return createHash(algorithm).update(bytes).digest(encoding);
}

async function download(url) {
  const request = async source => {
    const response = await fetch(source, {
      headers: { 'Accept-Encoding': 'identity' },
      signal: AbortSignal.timeout(90000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status} for ${source}`);
    return Buffer.from(await response.arrayBuffer());
  };
  return request(url).catch(() => request(url + '?retry=' + Date.now())).catch(error => {
    throw new Error(`Could not download ${url}: ${error.message}`, { cause: error });
  });
}

async function verifiedBinary(file, url, sha256, compressed = false) {
  const expectedFileHash = compressed ? null : sha256;
  if (expectedFileHash) {
    const existing = await readFile(file).catch(() => null);
    if (existing && digest(existing) === expectedFileHash) return;
  }
  const bytes = await download(url);
  if (digest(bytes) !== sha256) throw new Error(`SHA-256 mismatch for ${url}`);
  await writeFile(file, compressed ? gunzipSync(bytes) : bytes, { mode: 0o755 });
}

async function prepareAria2(binDir, target) {
  const asset = aria2Assets[target];
  const windows = process.platform === 'win32';
  const name = windows ? 'aria2c.exe' : 'aria2c';
  const executable = path.join(binDir, name);
  const existing = await readFile(executable).catch(() => null);
  if (existing && digest(existing) === asset.binary) return;

  const archive = `aria2c-${aria2Version}-${target}.${windows ? 'zip' : 'tar.gz'}`;
  const temp = await mkdtemp(path.join(binDir, '.aria2-'));
  try {
    await verifiedBinary(path.join(temp, archive), `${aria2Release}/${archive}`, asset.archive);
    const bytes = execFileSync(systemTar, ['-xOf', archive, name], { cwd: temp, maxBuffer: 20 * 1024 * 1024 });
    if (digest(bytes) !== asset.binary) throw new Error(`aria2 executable SHA-256 mismatch in ${archive}`);
    const staged = path.join(temp, name);
    await writeFile(staged, bytes, { mode: 0o755 });
    await rename(staged, executable);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

async function restoreMacPythonLinks(bundle) {
  const internal = path.join(bundle, '_internal');
  const framework = path.join(internal, 'Python.framework');
  const versions = path.join(framework, 'Versions');
  const version = (await readdir(versions)).find(name => /^\d+\.\d+$/.test(name));
  if (!version) throw new Error('Python framework version is missing from the macOS yt-dlp archive');
  await access(path.join(versions, version, 'Python'));
  await access(path.join(versions, version, 'Resources', 'Info.plist'));
  // The upstream ZIP stores framework aliases as copies. Restore relative
  // symlinks so Apple codesign recognizes the versioned framework.
  for (const [file, target] of [
    [path.join(versions, 'Current'), version],
    [path.join(framework, 'Python'), 'Versions/Current/Python'],
    [path.join(framework, 'Resources'), 'Versions/Current/Resources'],
    [path.join(internal, 'Python'), 'Python.framework/Python'],
  ]) {
    await rm(file, { recursive: true, force: true });
    await symlink(target, file);
  }
}

async function prepareYtDlp(binDir, arch) {
  const platform = process.platform;
  const asset = ytDlpAssets[`${platform}-${arch}`] || ytDlpAssets[platform];
  const dest = path.join(binDir, 'yt-dlp');
  const temporary = await mkdtemp(path.join(binDir, '.yt-dlp-'));
  const bundle = path.join(temporary, 'bundle');
  const archive = path.join(temporary, asset.name);
  const executable = path.join(bundle, platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp');
  const url = `${ytDlpRelease}/${asset.name}`;
  console.log(`Preparing bundled yt-dlp ${ytDlpVersion} for ${platform}/${arch}`);
  try {
    await mkdir(bundle);
    await verifiedBinary(archive, url, asset.hash);
    if (asset.launcher) {
      // The expanded PyInstaller distribution retains its Python libraries
      // beside the executable, avoiding an extraction on each launch.
      execFileSync(systemTar, ['-xf', asset.name, '-C', 'bundle'], { cwd: temporary, stdio: 'pipe' });
      const launcher = path.join(bundle, asset.launcher);
      if (launcher !== executable) await rename(launcher, executable);
      await access(path.join(bundle, '_internal', 'THIRD_PARTY_LICENSES.txt'));
      if (platform === 'darwin') await restoreMacPythonLinks(bundle);
    } else {
      await rename(archive, executable);
      await writeFile(path.join(bundle, 'THIRD_PARTY_LICENSES.txt'), await download(ytDlpSource + '/THIRD_PARTY_LICENSES.txt'));
    }
    await chmod(executable, 0o755);
    await writeFile(path.join(bundle, 'LICENSE'), await download(ytDlpSource + '/LICENSE'));
    await writeFile(path.join(bundle, 'SOURCE.txt'), [
      `yt-dlp ${ytDlpVersion}`,
      `Distribution: ${url}`,
      `Archive SHA-256: ${asset.hash}`,
      `Source: ${ytDlpRelease}/yt-dlp.tar.gz`,
      `Build and dependency sources: https://github.com/yt-dlp/yt-dlp/tree/${ytDlpVersion}`,
      `Dependency licenses and sources: ${asset.launcher ? '_internal/' : ''}THIRD_PARTY_LICENSES.txt`,
      '',
    ].join('\n'));
    await rm(dest, { recursive: true, force: true });
    await rename(bundle, dest);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

export async function missingEngines(binDir) {
  const suffix = process.platform === 'win32' ? '.exe' : '';
  const mediaDir = process.platform === 'darwin' ? path.join(binDir, 'media/bin') : binDir;
  const files = [
    path.join(binDir, 'aria2c' + suffix),
    ...['ffmpeg', 'ffprobe'].map(name => path.join(mediaDir, name + suffix)),
    path.join(binDir, 'yt-dlp', 'yt-dlp' + suffix),
  ];
  const exists = await Promise.all(files.map(file => access(file, constants.X_OK).then(() => true, () => false)));
  return files.filter((_, index) => !exists[index]);
}

async function prepare(binDir, arch) {
  const platform = process.platform;
  if (platform === 'linux') {
    await mkdir(binDir, { recursive: true });
    await prepareYtDlp(binDir, arch);
    return;
  }
  const engineArch = platform === 'win32' && arch === 'arm64' ? 'x64' : arch;
  const target = `${platform}-${engineArch}`;
  if (!aria2Assets[target]) throw new Error(`Engine preparation does not support ${platform}/${arch}`);
  await mkdir(binDir, { recursive: true });
  const suffix = platform === 'win32' ? '.exe' : '';
  console.log(`Preparing bundled engines for ${platform}/${arch}`);
  await prepareAria2(binDir, target);

  if (platform === 'darwin') {
    const version = '9.0.1-1';
    const name = 'ffmpeg-macos-lgpl-' + arch;
    const url = `https://registry.npmjs.org/@dfloresc/${name}/-/${name}-${version}.tgz`;
    const bytes = await download(url);
    if (digest(bytes, 'sha512', 'base64') !== macMediaIntegrity[arch]) throw new Error('macOS FFmpeg integrity mismatch');
    const temporary = await mkdtemp(path.join(os.tmpdir(), 'foxdown-media-'));
    try {
      const archive = path.join(temporary, 'media.tgz');
      await writeFile(archive, bytes);
      execFileSync('tar', ['-xzf', archive, '-C', temporary], { stdio: 'pipe' });
      const source = path.join(temporary, 'package');
      const dest = path.join(binDir, 'media');
      await mkdir(dest, { recursive: true });
      for (const entry of ['bin', 'lib', 'LICENSES', 'BUILDINFO.txt']) {
        await cp(path.join(source, entry), path.join(dest, entry), { recursive: true });
      }
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  } else {
    for (const name of ['ffmpeg', 'ffprobe']) {
      await verifiedBinary(path.join(binDir, name + suffix), `${winMedia}/${name}-win32-x64.gz`, winHashes[name], true);
    }
  }

  const licenses = path.join(binDir, 'licenses');
  await mkdir(licenses, { recursive: true });
  const notices = [
    ['aria2-COPYING.txt', `${aria2Source}/COPYING`],
    ['aria2-LICENSE.OpenSSL.txt', `${aria2Source}/LICENSE.OpenSSL`],
    ['aria2-openssl-3.5.8-LICENSE.txt', 'https://raw.githubusercontent.com/openssl/openssl/openssl-3.5.8/LICENSE.txt'],
    ['aria2-zlib-1.3.2-LICENSE.txt', 'https://raw.githubusercontent.com/madler/zlib/v1.3.2/LICENSE'],
    ['aria2-expat-2.8.3-COPYING.txt', 'https://raw.githubusercontent.com/libexpat/libexpat/R_2_8_3/expat/COPYING'],
    ['aria2-c-ares-1.34.8-LICENSE.txt', 'https://raw.githubusercontent.com/c-ares/c-ares/v1.34.8/LICENSE.md'],
    ['aria2-libssh2-1.11.1-COPYING.txt', 'https://raw.githubusercontent.com/libssh2/libssh2/libssh2-1.11.1/COPYING'],
  ];
  if (platform === 'win32') {
    for (const name of ['LICENSE', 'README']) {
      const bytes = await download(`${winMedia}/win32-x64.${name}.gz`);
      await writeFile(path.join(licenses, 'ffmpeg-' + name + '.txt'), gunzipSync(bytes));
    }
    // The MinGW aria2 build also links GMP. Copy its notices from the same source archive used upstream.
    const temporary = await mkdtemp(path.join(binDir, '.aria2-licenses-'));
    try {
      const archive = 'gmp-6.3.0.tar.xz';
      await verifiedBinary(path.join(temporary, archive), `https://ftp.gnu.org/gnu/gmp/${archive}`,
        'a3c2b80201b89e68616f4ad30bc66aee4927c3ce50e33929ca819d5c43538898');
      for (const name of ['COPYING', 'COPYING.LESSERv3', 'COPYINGv3', 'COPYINGv2']) {
        const notice = execFileSync(systemTar, ['-xOf', archive, `gmp-6.3.0/${name}`], { cwd: temporary });
        await writeFile(path.join(licenses, `aria2-gmp-6.3.0-${name}.txt`), notice);
      }
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  }
  await Promise.all(notices.map(async ([name, url]) => writeFile(path.join(licenses, name), await download(url))));
  await cp(new URL('../docs/third-party.md', import.meta.url), path.join(licenses, 'THIRD-PARTY.md'));
  await prepareYtDlp(binDir, arch);
  await writeFile(path.join(binDir, 'target.json'), JSON.stringify({
    platform, arch, engineArch, aria2Source, aria2Version, macFFmpeg: platform === 'darwin' ? '9.0.1-1 LGPL' : null,
    winFFmpeg: platform === 'win32' ? 'ffmpeg-static b6.1.1' : null, ytDlp: ytDlpVersion,
  }, null, 2) + '\n');
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const arch = process.argv.find(arg => arg.startsWith('--arch='))?.slice(7) || process.arch;
  const folder = ({ darwin: 'mac', win32: 'win', linux: 'linux' }[process.platform] || process.platform) + '-' + arch;
  const dir = process.env.FOXDOWN_BIN_DIR || fileURLToPath(new URL('../bin/' + folder + '/', import.meta.url));
  prepare(dir, arch).then(() => console.log(`Bundled engines ready in ${dir}`)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
