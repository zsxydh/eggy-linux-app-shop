# AppDock

Linux 桌面应用商店。界面、数据、安装逻辑全部打包进应用本体，运行时不依赖任何网站。

## 目录

```
src/main/main.js        主进程：窗口、IPC、CSP 隔离
src/main/installer.js   安装器：flatpak / apt / snap / AppImage，含下载与日志流
src/preload/preload.js  contextBridge 白名单
src/renderer/           界面（原生 HTML/CSS/JS，无构建步骤）
src/data/apps.json      应用库，改内容只动这个文件
scripts/verify-data.mjs 数据校验，--online 会核对 Flathub 包名
.github/workflows/      Linux 打包流水线
```

## 开发

```bash
npm install
npm start          # 启动
npm run dev        # 带 DevTools
```

Windows / macOS 上可以正常预览界面，安装动作只会在 Linux 上执行。

## 打包

Linux 二进制不能在 Windows 上交叉编译。推到 GitHub，Actions 会在 ubuntu 上用

```bash
npx electron-builder --linux AppImage deb
```

产出 `AppImage` 和 `deb`，打 tag 时自动发 Release。

## 改内容

- **加应用**：往 `src/data/apps.json` 的 `apps` 数组里追加一条，`install` 至少给一个可用方式。
- **改风格**：`src/renderer/styles.css` 顶部的 CSS 变量块，配色、圆角、间距都在那一段。
- **改分类**：`categories` 数组，`id` 要和应用的 `cats` 对得上。

## 下载源

标题栏 ⚙ 里可以切 Flathub 源，内置三个：

| 源 | 地址 |
|---|---|
| Flathub 官方 | `https://dl.flathub.org/repo/` |
| 上海交大镜像 | `https://mirror.sjtu.edu.cn/flathub` |
| 上海交大 SJTUG | `https://mirrors.sjtug.sjtu.edu.cn/flathub` |

也可以填自定义地址。应用后执行的是 `flatpak remote-modify --user --url=... flathub`，只影响当前用户。

清华 TUNA、中科大、阿里云、腾讯云、北外都没有 Flathub 镜像（实测 404/403），别照网上的帖子乱填。

## Flathub 全库与图标

侧栏底部「同步」按钮会把 Flathub 全库目录拉进本地缓存，只拉新增或超过 7 天没更新的条目：

- 列表：`https://flathub.org/api/v2/appstream`（id 数组，约 93 KB）
- 详情：`https://flathub.org/api/v2/appstream/{id}`（含名称、简介、分类、图标名）
- 图标：`https://dl.flathub.org/media/icons/128x128/{id}.png`

缓存位置 `%APPDATA%\AppDock\flathub\`，索引 `index.json`，图标在 `icons\`。图标经自定义协议 `appdock-icon://` 读取，不走网络。

启动时会静默补一次「内置 60 条应用里还缺图标的那几个」，之后靠侧栏的同步按钮扩到全库。手动补也可以：

```bash
node scripts/ensure-icons.js
```

API 不返回 ETag，所以用「条目不存在」+「`syncedAt` 超过 7 天」两个条件判断是否需要重新拉。首次全量三千余条按 1 MB/s 估算要半小时以上，之后增量基本秒级。

## 下载源测速

「测速」会做两件事：先 `fetch /config` 量延迟并校验是不是真的 flatpak 仓库（要同时匹配 `[core]` 和 `repo_version`），再用 `Range` 请求拉 1 MB 量真实带宽。结果按**延迟升序**排列，自定义项固定垫底。

实测（不同网络结果会差很多）：

| 源 | 延迟 | 带宽 | 说明 |
|---|---|---|---|
| Flathub 官方 | 212 ms | 1.16 MB/s | `/summary` 13 MB 可直连 |
| 上海交大 | 344 ms | 0.22 MB/s | `/summary` 302 跳回官方，多一跳 |
| 交大 SJTUG | 408 ms | 0.12 MB/s | 同上 |

上海交大那两个域名不是真正带带宽的镜像，只是把请求 302 回 `dl.flathub.org`，所以换过去只会更慢。

## 自建反代（可选）

`worker/flathub-proxy.js` 是 Cloudflare Worker，`/api/*` 转 flathub.org、`/media/*` 转 dl.flathub.org，只允许 GET/HEAD，带 CORS 和 cache-control。

```bash
cd worker
npx wrangler deploy
```

部署后把域名填进「下载源」弹窗里的目录接口代理输入框，存在 `settings.json` 的 `apiBase` / `iconBase`。不填就直连官方。

Worker 只代理目录和图标，**不代理安装包下载**（那是 flatpak 客户端自己连仓库），所以解决不了大包掉速。

## 图标

把图标 png 放到项目根目录，然后：

```powershell
powershell -ExecutionPolicy Bypass -File scripts\make-icon.ps1
```

脚本会自动找根目录第一张非 `preview` 的 png，裁成 512×512、22% 圆角透明，输出 `build/icon.png`。也可以 `-Source 文件名 -RadiusRatio 0.25` 手动指定。

注意这个脚本要存成 UTF-8 with BOM，否则 PowerShell 5.1 解析中文会报错。

## 下载加速

`src/main/fetcher.js` 是分片多连接下载器，AppImage 走它。实测同一条跨境链路：

| 连接数 | 吞吐 |
|---|---|
| 1 | 0.05 MB/s |
| 8 | 0.56 MB/s |
| 32 | 1.64 MB/s |
| 64 | 3.94 MB/s |
| 128 | 10.83 MB/s |
| 256 | 10.58 MB/s |

单流被限到几十 KB/s 时，多连接能直接吃满带宽；128 条已经饱和，再多只是多开 socket。小文件不划算——握手开销大于收益，所以按体积自适应：<4 MB 单流、<16 MB 八条、<64 MB 三十二条、更大 128 条。

设置里可以打开「超高速下载」，打开后手动指定预分配线程数（1–256），关掉就回到自适应。默认 128：实测 128 条在这条线路上已经跑到 46 MB/s 平均、116 MB/s 峰值，接近千兆线速；256 条主要多的是握手开销和被 CDN 误判成爬虫的风险。

验证：

```bash
node scripts/test-fetcher.js                       # 默认拉 flathub summary
node scripts/bench-multi.js <url> 1 8 32 64 128     # 对比不同并发
```

注意 flatpak 安装不受这个影响：`flatpak install` 内部是 ostree 在拉对象，并发数由 ostree 的 `max-outstanding-fetcher-requests` 控制，默认 8 条，flatpak 命令行没暴露这个参数。这也解释了为什么装 flatpak 应用会觉得特别慢。

## 数据说明

Flatpak 包名按 Flathub 规范填写，`npm run verify:data -- --online` 会联网核对哪些包名不存在。

## 代理与 WARP

设置里「网络与代理」填 `socks5://127.0.0.1:40000`（WARP proxy 模式默认端口），保存后目录同步和文件下载全部走它，留空直连。

底层把 `fetcher.js` / `catalog.js` 的请求从 Node `fetch` / `https.get` 换成了 Electron `net.fetch`，这样才会遵循 `session.setProxy` 的设置——Node 原生请求不认系统代理。

同一块面板里四个按钮直接调 `warp-cli`（走白名单，只会执行 status / connect / disconnect / reconnect / registration / mode / tunnel stats 这些），输出原样回显。Windows 上没有 warp-cli，会显示`未检测`。

## 描述翻译

Flathub 的 `?locale=zh_CN` 实测无效，接口只给英文，所以翻译放在客户端做：

- 详情页有「译成中文」按钮，**只翻描述，不动名称**；再点切回原文
- 结果按原文 hash 存 `%APPDATA%\AppDock\translate.json`，同一段只翻一次
- 默认走 MyMemory 免费通道（匿名约 5000 字符/天），实测：

  `Blender is the free and open source 3D creation suite.` → `Blender 是一款免费的开源 3D 创作套件。`

- 想让全库 3400 条都翻，在设置里填 DeepL Free Key（50 万字符/月），会切到 DeepL 通道并提高并发

按需翻译而不是全量预翻：全库英文描述约 30 万字符，任何免费额度都扛不住一次性拉完。

## 主题

主题存在 `settings.json` 的 `theme` 字段（`light` / `dark`），渲染层启动时同步读取，不会先闪一下深色。切主题会同时写回 settings 与 localStorage。

截图脚本（`--shot`）只改 `documentElement.dataset.theme`，**不写 localStorage**--早期版本写过，会把用户选的主题覆盖成深色。要出浅色图加 `--shot-light`。
