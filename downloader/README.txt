eggy 下载模块 v2.0
==================

这是 eggy 应用商店的可选下载加速模块。v2.0 起下载核心换成 Ghost 引擎
（取自 Ghost-Downloader-3 的 HTTP 多连接实现），才有断点续传、动态分片切分
和失败区间重新分配。不装就只能是单线程，慢是正常的。

装法（任选其一）
----------------
1. 商店 → 设置 → 多线程下载模块 → 「安装或修复模块」，自动铺目录并补依赖。
2. 商店 → 设置 → 多线程下载模块 → 「从 zip 安装」，选这个压缩包。
3. 命令行：
     mkdir -p ~/.config/AppDock/downloader
     unzip -o eggy-downloader-*.zip -d ~/.config/AppDock/downloader

目录结构
--------
  ~/.config/AppDock/downloader/
    ghost/          引擎源码，run.py 是入口
    eggy_dl.py      上一代脚本，保留但不再使用
    README.txt      本文件

依赖
----
python3 3.10 以上，以及 pip 包 wreq / loguru / certifi。
「安装或修复模块」会自动 pip 装；遇到 PEP 668 的 externally-managed 环境
会加 --break-system-packages 重试。手动装：

  python3 -m pip install --user wreq loguru certifi

装了之后
--------
* 连接数从单线程放开，支持断点续传与动态分片
* 分片失败会自动对半切开重新分配，不会一片卡死拖垮整单
* 中断后重跑同一条命令即从 <输出文件>.ghd 继续

手动跑
------
  python3 ghost/run.py --url <下载地址> --out <保存路径> --threads 16

输出是逐行 JSON（t=size / prog / done / err），供上层解析进度。

可选参数
--------
  --split-mb 8     分片切分阈值，默认 8MB。调小会频繁重连，实测更慢。
  --profile raw    TLS/HTTP2 指纹，默认 auto（跟随浏览器指纹）。
  --accel          打开上游的自动加速，默认关闭，对限速站点反而更慢。
  --no-resume      不读 .ghd 记录，从头下。
