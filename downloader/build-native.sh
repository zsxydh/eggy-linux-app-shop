#!/usr/bin/env bash
# 把 Ghost 引擎编成一个不依赖 python 的单文件可执行程序。
# 产物：downloader/eggy-dl（Linux x86_64），zip 里和主包一起发。
#
# ccache：Nuitka 每次都会重新生成海量 C 代码，但其中大头（Python 运行时、scons 生成的
# 公共头、未改动的第三方模块）内容是稳定的，走 ccache 能直接复用 .o，CI 里能省掉一半
# 以上的 C 编译时间。没有 ccache 时自动跳过，本地构建照常能跑。
set -euo pipefail
cd "$(dirname "$0")/ghost"

ARGS=(
  --onefile
  --assume-yes-for-downloads
  --include-package=app
  --include-package=features
  --include-package-data=certifi
  --nofollow-import-to=tkinter
  --nofollow-import-to=unittest
  --nofollow-import-to=pydoc
  --output-dir=..
  --output-filename=eggy-dl
  --remove-output
)

if [ "${EGGY_NO_CCACHE:-0}" != "1" ] && command -v ccache >/dev/null 2>&1; then
  echo "ccache: $(ccache --version | head -1)"
  ARGS+=(--enable-ccache)
else
  echo "ccache: 未启用（${EGGY_NO_CCACHE:+EGGY_NO_CCACHE=1 }没有 ccache）"
fi

# Nuitka 的 python 入口在部分发行版上只有 python3
PY=python
command -v "$PY" >/dev/null 2>&1 || PY=python3

"$PY" -m nuitka "${ARGS[@]}" run.py

chmod +x ../eggy-dl
ls -lh ../eggy-dl
