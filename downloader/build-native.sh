#!/usr/bin/env bash
# 把 Ghost 引擎编成一个不依赖 python 的单文件可执行程序。
# 产物：downloader/eggy-dl（Linux x86_64），zip 里和主包一起发。
set -euo pipefail
cd "$(dirname "$0")/ghost"

python -m nuitka \
  --onefile \
  --assume-yes-for-downloads \
  --include-package=app \
  --include-package=features \
  --include-package-data=certifi \
  --nofollow-import-to=tkinter \
  --nofollow-import-to=unittest \
  --nofollow-import-to=pydoc \
  --output-dir=.. \
  --output-filename=eggy-dl \
  --remove-output \
  run.py

chmod +x ../eggy-dl
ls -lh ../eggy-dl
