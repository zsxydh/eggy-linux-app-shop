eggy 下载模块 v1.0
==================

这是 eggy 应用商店的可选下载加速模块，纯 Python 标准库实现，不需要装任何第三方包。

装法（任选其一）
----------------
1. 打开商店 → 设置 → 多线程下载模块 → 「从 zip 安装」，选这个压缩包。
2. 命令行：
     mkdir -p ~/.config/AppDock/downloader
     unzip -o eggy-downloader-*.zip -d ~/.config/AppDock/downloader
     chmod +x ~/.config/AppDock/downloader/eggy_dl.py

依赖
----
只要 python3（Debian/Ubuntu 桌面自带；没有就 `sudo apt install python3`）。
商店里的「安装或修复模块」会自动处理这一步。

装了之后
--------
* 连接数从单线程放开到 1–256
* 断点续传：中断后重跑从断点继续，进度存在 <文件>.state
* 线程重分配：某段反复连不上时自动对半切开交给空闲线程，不会一片卡死拖垮整单

不装也能用，只是单线程慢慢下。

手动跑
------
  python3 eggy_dl.py --url <下载地址> --out <保存路径> --threads 64

输出是逐行 JSON，方便被别的程序解析。
