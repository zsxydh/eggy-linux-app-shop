#!/usr/bin/env python3
"""一条命令走完发版：改版本号 → 提交 → 推 main → 打 tag → 轮询产物 → 报构建耗时。

用法：
    python tools/release.py 0.4.9
    python tools/release.py 0.4.9 -m "fix: 说明"
    python tools/release.py 0.4.8 --only-watch     # 版本已发，只盯产物

需要：仓库根目录下的 %TEMP%\\ghtok.txt（GitHub PAT）。
"""

import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone

REPO = "zsxydh/eggy-linux-app-shop"
OWNER_REPO = REPO.split("/")
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

try:
    sys.stdout.reconfigure(encoding="utf-8")
except Exception:
    pass


def say(msg):
    print(msg, flush=True)


def token():
    p = os.path.join(tempfile.gettempdir(), "ghtok.txt")
    with open(p, "r", encoding="utf-8") as f:
        t = f.read().strip()
    if not t:
        sys.exit("ghtok.txt 是空的")
    return t


def run(args, check=True, quiet=False):
    r = subprocess.run(args, cwd=ROOT, capture_output=True, text=True, encoding="utf-8", errors="replace")
    out = (r.stdout or "").strip()
    err = (r.stderr or "").strip()
    if check and r.returncode != 0:
        if not quiet:
            say(out)
            say(err)
        raise SystemExit(f"命令失败：{' '.join(args)}\n{err or out}")
    return out, err, r.returncode


def git(args, tok, check=True, quiet=False):
    return run(["git", "-c", "user.name=zsxydh", "-c", "user.email=zsxydh@users.noreply.github.com"] + args,
               check=check, quiet=quiet)


def remote_url(tok):
    return f"https://zsxydh:{tok}@github.com/{REPO}.git"


def bump_version(version):
    p = os.path.join(ROOT, "package.json")
    with open(p, "r", encoding="utf-8") as f:
        text = f.read()
    cur = json.loads(text)["version"]
    if cur == version:
        say(f"版本已是 {version}")
        return False
    new = re.sub(r'("version"\s*:\s*")[^"]+(")', r"\g<1>%s\g<2>" % version, text, count=1)
    with open(p, "w", encoding="utf-8", newline="\n") as f:
        f.write(new)
    say(f"版本 {cur} → {version}")
    return True


def commit_and_push(version, message, tok):
    status, _, _ = git(["status", "--porcelain"], tok)
    if status:
        git(["add", "-A"], tok)
        git(["commit", "-m", message], tok)
        say("已提交：" + message.splitlines()[0])
    else:
        say("工作区干净，跳过提交")

    git(["fetch", remote_url(tok), "main"], tok, check=False, quiet=True)
    out, err, code = git(["rebase", "FETCH_HEAD"], tok, check=False)
    if code != 0:
        say(out)
        say(err)
        say("!! rebase 冲突，请手动处理后再跑 --only-watch")
        raise SystemExit(2)

    git(["push", remote_url(tok), "main"], tok, check=False)
    say("main 已推送")


def push_tag(version, tok, move=False):
    tag = f"v{version}"
    head, _, _ = git(["rev-parse", "HEAD"], tok)
    existing, _, _ = git(["tag", "-l", tag], tok)
    if existing:
        pointed, _, _ = git(["rev-list", "-n", "1", tag], tok)
        if pointed.strip() != head.strip():
            if not move:
                say(f"!! tag {tag} 已存在且指向 {pointed.strip()[:7]}，不是当前 HEAD {head.strip()[:7]}")
                say("   要重打就加 --move-tag（会先删远端同名 tag）")
                raise SystemExit(3)
            say(f"tag {tag} 原指向 {pointed.strip()[:7]}，先删掉重打")
            git(["push", remote_url(tok), f":refs/tags/{tag}"], tok, check=False)
            git(["tag", "-d", tag], tok)
            existing = ""
        else:
            say(f"tag {tag} 已指向当前 HEAD，直接复用")
    if not existing:
        git(["tag", "-a", tag, "-m", f"{tag}"], tok)
    git(["push", remote_url(tok), tag], tok, check=False)
    say(f"tag {tag} 已推送，构建开始")


def head_code(url, timeout=15):
    req = urllib.request.Request(url, method="HEAD", headers={"User-Agent": "appdock-release"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status
    except urllib.error.HTTPError as e:
        return e.code
    except Exception:
        return 0


def watch(version, interval=1.0, max_minutes=20):
    base = f"https://github.com/{REPO}/releases/download/v{version}"
    files = [f"AppDock-{version}-amd64.deb", f"eggy-downloader-{version}.zip"]
    state = {f: 0 for f in files}
    deadline = time.time() + max_minutes * 60
    i = 0
    t0 = time.time()
    while time.time() < deadline:
        i += 1
        for f in files:
            if state[f] != 200:
                code = head_code(f"{base}/{f}")
                if code:
                    state[f] = code
        if all(v == 200 for v in state.values()):
            say(f"构建成功 v{version}（探测 {i} 次，等待 {int(time.time() - t0)}s）")
            for f in files:
                say(f"  ✓ {f}")
            return True
        if i % 15 == 0:
            short = "  ".join(f"{f.split('-')[-1]}={state[f] or '-'}" for f in files)
            say(f"[{datetime.now().strftime('%H:%M:%S')}] 第 {i} 次  {short}")
        time.sleep(interval)
    say(f"超时：deb={state[files[0]]} zip={state[files[1]]}")
    return False


def report_steps(tok, version):
    h = {"Authorization": f"Bearer {tok}", "User-Agent": "appdock-release",
         "Accept": "application/vnd.github+json"}
    try:
        rel = json.load(urllib.request.urlopen(
            urllib.request.Request(f"https://api.github.com/repos/{REPO}/releases/tags/v{version}", headers=h)))
        tag_time = rel.get("created_at", "")
        runs = json.load(urllib.request.urlopen(
            urllib.request.Request(f"https://api.github.com/repos/{REPO}/actions/runs?per_page=10", headers=h)))
        target = None
        for r in runs.get("workflow_runs", []):
            if r.get("name") != "build-linux":
                continue
            if r.get("created_at", "") >= tag_time[:19]:
                target = r
                break
        if not target:
            return
        jobs = json.load(urllib.request.urlopen(urllib.request.Request(
            f"https://api.github.com/repos/{REPO}/actions/runs/{target['id']}/jobs", headers=h)))
        steps = jobs["jobs"][0]["steps"]
        say("--- 各步骤耗时 ---")
        total = 0
        for s in steps:
            a, b = s.get("started_at"), s.get("completed_at")
            if not a or not b:
                continue
            fmt = "%Y-%m-%dT%H:%M:%SZ"
            d = int((datetime.strptime(b, fmt) - datetime.strptime(a, fmt)).total_seconds())
            total += d
            if d >= 3:
                say(f"{d:5d}s  {s['name']}")
        say(f"{total:5d}s  合计（步骤相加）")
    except Exception as e:
        say(f"（耗时统计跳过：{e}）")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("version")
    ap.add_argument("-m", "--message", default="")
    ap.add_argument("--only-watch", action="store_true")
    ap.add_argument("--max-minutes", type=float, default=20)
    # 构建大概两分钟，先干等一段再探测：少发请求，也不容易撞限流
    ap.add_argument("--warmup", type=float, default=90)
    ap.add_argument("--move-tag", action="store_true", help="同名 tag 指向别处时删掉重打")
    args = ap.parse_args()
    version = args.version.lstrip("v")
    tok = token()

    warmup = args.warmup
    if not args.only_watch:
        bump_version(version)
        msg = args.message or f"chore: 发布 v{version}"
        commit_and_push(version, msg, tok)
        push_tag(version, tok, move=args.move_tag)
    else:
        warmup = 0

    if warmup > 0:
        say(f"先等 {int(warmup)}s 让构建跑到后半程，再开始探测产物")
        time.sleep(warmup)

    ok = watch(version, max_minutes=args.max_minutes)
    if ok:
        report_steps(tok, version)
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
