# AppDock · eggy 应用商店

Linux 桌面应用商店。索引由 GitHub Actions 统一抓取合并后发布成一份成品文件，客户端只下载这一份，本地搜索、分类、安装，运行时不解析大索引。

## 目录

```
src/main/main.js        主进程：窗口、IPC、设置、自更新
src/main/installer.js   安装器：apt / deb / AppImage / tar.xz / snap，含提权与校验
src/main/indexStore.js  索引下载与缓存（多源回退）
src/main/downloader.js  下载入口，按域名决定并发上限
src/main/pyDownloader.js Ghost-Downloader-3 引擎的调用封装
src/main/components.js  可选组件（翻译模型）按需下载
src/main/translate.js   描述翻译（MyMemory / DeepL）
src/preload/preload.js  contextBridge 白名单
src/renderer/           界面（原生 HTML/CSS/JS，无构建步骤）
downloader/             eggy-dl 下载引擎源码与原生产物
index/                  CI 侧抓取与合并脚本
.github/workflows/      Linux 打包、索引刷新、提交处理
```

## 开发

```bash
npm install
npm start          # 启动
npm run dev        # 带 DevTools
```

Windows / macOS 上能预览界面，安装动作只在 Linux 上执行。

## 打包与发版

推 tag 后 Actions 在 ubuntu 上打包，产出 deb 到 Release。本地发版走：

```bash
python tools/release.py 0.5.24 -m "改动说明" -m "第二条"
```

脚本自己升版本号、提交、推送、打 tag，然后等产物出现。

## 索引从哪来

三个源，都由 `.github/workflows/refresh-index.yml` 每天定时跑（也可手动 dispatch）：

| 源 | 抓什么 |
|---|---|
| 星火应用商店 | `applist.json` 里的包名、文件名、图标 |
| GitHub Releases | 只看 latest release 资产，收 `.deb` / `.AppImage` / `.tar.xz` |
| pkgcat.org | Debian 系按新上架分页拉，补 apt 包名 |

GitHub 那边不猜仓库类型：资产里有能装的包才收，`arm`/`i386`/源码包跳过；一个 release 只挑一种，deb 优先，其次 AppImage，最后 tar.xz。

合并时按 AppStream ID → Desktop ID → 别名 → 唯一包名四级匹配，命中就把 offers 合到一条，匹配不上宁可独立成条。产物是 `catalog_merged.json.gz`，发到 Release 的滚动 tag `index`，不进仓库。

人工补仓库：往 `index/extra-repos.txt` 加一行 `owner/repo`，或用应用里的「提交你的应用」走 Issue 表单，workflow 校验完会自动追加并重跑索引。

## 安装方式

按可用性依次尝试：apt → deb 直链 → AppImage → tar.xz → snap。**整段安装只提权一次**。

- apt：优先 `apt-fast`，没装退回 `apt-get`。
- deb：下载到 `~/.eggy/tmp/<包名>-<版本>.deb`，用 `dpkg-deb -c` 真解一遍 data.tar 校验，再从本地装，损坏会重下一次而不是报依赖错。
- AppImage：落到 `~/Applications/<名字>.AppImage`，加执行位并写桌面启动器。
- tar.xz：解到 `~/.local/opt/<包名>`，找包内 `.desktop` 的 `Exec`，没有就挑一个可执行文件，自己写启动器和 `.appdock.json`。卸载删目录即可，打开按记录启动。
- 提权走 `pkexec`，启动前会检查它的属主和 setuid 位；位丢了会直接说清楚原因而不是报「未取得授权」。

## 下载引擎

`downloader/` 里是 Ghost-Downloader-3 的核心，Nuitka 编成单文件 `eggy-dl`，装机器上不需要 python3。并发完全按设置走（默认 256 连接、分片 64 KB），**不按文件大小自动降**；只有星火 CDN（`d.spark-app.store`）单独封顶，默认 32，可在设置里改。

真正卡死时（连续 12 秒零字节）才改成单连接把剩余部分续上，正常下载不动连接数。

## 设置

标题栏 ⚙：

- 超高速下载：总连接数（1–256）、分片阈值、星火单独线程数
- 网络与代理：`socks5://127.0.0.1:40000` 这类地址，留空直连
- 托盘常驻、更新通知、应用自动更新、自身自动更新
- 翻译：可选组件（约 400 MB，按需下载到 `~/.eggy/components`）

## 翻译

详情页「译成中文」只翻描述不动名称，结果按原文 hash 缓存。默认 MyMemory 免费通道，填了 DeepL Free Key 会切过去并提高并发。本地模型是可选组件，在设置里点了才下载。

## 主题

存在 `settings.json` 的 `theme`（`light` / `dark`），渲染层启动时同步读取，不会先闪一下深色。

## 截图

改界面时用离屏截图看效果，不弹窗不抢焦点：

```powershell
cmd /c node_modules\.bin\electron.cmd . --shot shot.png
```

配套开关：`--shot-detail`（详情页）、`--shot-settings`、`--shot-myapps`、`--shot-submit`、`--shot-xz`（tar.xz 假条目）、`--shot-light`、`--shot-en`、`--shot-dock`（假日志）。
