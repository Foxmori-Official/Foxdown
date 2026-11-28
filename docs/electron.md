# Foxdown 桌面端

Foxdown 用 Electron 启动 Node 后端，默认在 `127.0.0.1:16801` 提供界面和 API。桌面壳提供系统托盘、登录时启动和磁力链接／种子文件关联。

## 本地运行

开发与 CI 使用 Node.js 24 LTS，开发环境最低支持 Node.js 22.12。桌面安装版使用 Electron 内置的 Node.js。

```sh
npm ci
npm --prefix server ci
npm --prefix web ci
npm run engines
npm run build:web
npm run dev-electron
```

安装包在构建阶段准备并校验引擎。开发模式先运行 `npm run engines`，按平台架构写入 `bin/mac-arm64`、`bin/mac-x64`、`bin/win-x64` 或 `bin/win-arm64`。安装版从应用的 `runtime/bin` 读取内置引擎，启动时无需下载。启动失败时可展开「错误详情」定位缺少组件或端口冲突。

图标统一源文件为 `extension/icons/icon-source.png`，执行 `npm run assets` 生成桌面、Web 和扩展尺寸。macOS 使用专用不透明背景图标，其他平台使用透明版本。

## 内置的 yt-dlp 解析器

macOS 和 Windows 安装包内置 [yt-dlp](https://github.com/yt-dlp/yt-dlp) 及其 Python 运行环境。需要 JavaScript 的解析会使用 Foxdown 已有的 Node 运行时。解析器随 Foxdown 一起更新。

在视频所在页面打开扩展，点击「解析页面视频」。Foxdown 通过 yt-dlp 解析站点提供的视频格式，同时查找当前页面已有的媒体地址。解析出的完整直链及含音视频的 HLS／DASH 清单可以交给 Foxdown 下载。播放时嗅探发现的资源也会出现在同一列表，最先发现的资源排在最上面，HLS 的 `.ts` 分片会被过滤。

解析范围取决于 yt-dlp 版本、站点可访问性和视频格式。也可播放视频，在扩展中查看自动发现的资源。[yt-dlp 支持的站点](https://github.com/yt-dlp/yt-dlp/blob/master/supportedsites.md)

## 验证

在仓库根目录运行以下命令：

| 命令 | 用途 |
| --- | --- |
| `npm test` | 验证任务、接口、扩展逻辑与多语言文案 |
| `npm run test:web-build` | 验证网页生产构建、按需加载与资源大小 |
| `npm run test:desktop-engine` | 验证 HTTP/HLS 重名下载、AES-128、DASH 双轨与纯音频输出 |
| `npm run test:backend-performance` | 用 500 条历史任务和 16 个并发客户端测量接口延迟、事件循环和内存 |
| `npm run test:desktop-extension` | 验证桌面启动、内置网页视频解析、设置导航和真实浏览器下载接管 |
| `npm run test:desktop-multiconnection` | 实际下载大文件，校验并发连接、分段、暂停恢复及 SHA-256 |
| `npm run pack:extension` | 生成浏览器扩展 ZIP |

运行真实浏览器测试前，先执行 `npx playwright install chromium`。可用 `FOXDOWN_PACKAGED_EXE` 指定打包后的可执行文件，验证安装包内的运行环境。多连接测试会下载外部文件并清理临时文件，验证范围见[当前版本验证记录](verification.md)。

如需独立运行本地服务与网页界面，在引擎和网页构建完成后执行 `npm start`，默认访问 `http://127.0.0.1:16801`。

## 数据与升级

- 在 macOS 的「Foxdown」菜单、Windows 的「帮助」菜单或系统托盘菜单中打开「关于 Foxdown」，可查看版本、项目主页、发布版本及应用附带的完整 MIT 许可证。
- macOS 的数据默认位于 `~/Library/Application Support/Foxdown/data`。
- Windows 的数据默认位于 `%APPDATA%\Foxdown\data`。
- 桌面安装版的引擎位于应用资源目录 `runtime/bin`，下载默认保存到用户的 `Downloads/Foxdown`。
- 在 macOS 的「Foxdown」菜单或系统托盘菜单中可选择「检查更新」。Windows 可通过系统托盘菜单检查，也可按 Alt 显示菜单栏，再打开「帮助」。发现新版时可以打开 GitHub 发布页。
- 在侧栏「设置 → 版本更新」可查看当前版本和检查更新。登录时打开 Foxdown 的开关位于「设置 → 基本」。关闭旧版再安装新版，Foxdown 会继续使用现有用户目录。
- 扩展工具栏面板和选项页都显示扩展版本。打开选项页检查更新，下载 ZIP 后解压并替换原目录，再到浏览器的扩展管理页重新加载。
- 从旧版本迁移时先退出两个程序，再备份和复制旧目录下的 `data` 内容。保留原下载目录，未完成任务的会话可能记录原文件路径。确认 Web API Token 后再连接浏览器扩展。

## 打包

macOS 安装窗口将 Foxdown 放在左侧，「应用程序」入口放在右侧，中央箭头提示拖拽方向。Windows 安装包在同一页提供简体中文和英语、安装目录及桌面快捷方式选项。首次安装默认勾选快捷方式，点击「安装」后开始复制文件。

```sh
npm run pack -- --mac --arm64
npm run pack -- --mac --x64
npm run pack -- --win --x64
npm run pack -- --win --arm64
```

在对应系统执行命令，产物位于 `dist-electron/`。Windows ARM64 内置原生 ARM64 的 Electron 和 yt-dlp，aria2 和 FFmpeg 通过 Windows 11 的 x64 模拟层运行。macOS 安装包支持 macOS 13 或更新版本，需要配置发布者签名和公证才能获得正式分发体验。当前构建使用临时签名，Windows 构建未做发布者签名。

首次打开时，如 macOS 提示无法验证开发者，确认安装包来源后，可在「系统设置 → 隐私与安全性」中对 Foxdown 选择「仍要打开」。操作步骤见 [Apple 支持](https://support.apple.com/en-euro/guide/mac-help/mh40617/27/mac/27)。

打包后，运行时后端和 Web UI 在应用资源目录 `runtime/` 中。日志和会话位于用户可写目录。安装文件路径与下载路径分开。

## macOS 提示组件将不兼容未来系统

Apple 芯片 Mac 运行 Intel 应用或组件时，系统可能提示未来 macOS 将结束兼容。这与 [Rosetta 支持变化](https://support.apple.com/en-us/102527) 有关。Apple 芯片请安装 `Foxdown-<版本>-mac-arm64.dmg`；`mac-x64.dmg` 供 Intel Mac 使用。

Foxdown 的 ARM64 包包含原生 ARM64 Electron、aria2、FFmpeg、FFprobe 和媒体共享库。打包流程逐一检查 Mach-O 组件架构，发现不匹配就停止构建。关闭旧版后，将 ARM64 版拖入「应用程序」替换已有 Foxdown。
