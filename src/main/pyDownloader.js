'use strict';

/**
 * 可选下载模块：一段纯标准库的 Python 分片下载器。
 *
 * 内置 fetcher 用 Node 的 undici 打 256 连接时，遇到 CDN 限流或者丢连接，
 * 会让整单失败。这个 Python 版本用线程池 + 独立文件句柄，每片自己重试，
 * 一片挂了不牵连别片，所以上限放到 256。
 *
 * 模块不存在或者系统没有 python3 时，内置引擎最多 8 连接。
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');

const SCRIPT = String.raw`#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""eggy 多线程分片下载器 - 纯 Python 标准库实现，不依赖任何第三方包。

用法：
  python3 eggy_dl.py --url <URL> --out <FILE> --threads <N>

输出：每行一个 JSON 对象，父进程按行解析。
  {"t":"size","size":123,"ranges":true}
  {"t":"prog","got":123,"total":456,"speed":3.2,"parts":256}
  {"t":"done","got":456,"seconds":3.1}
  {"t":"err","msg":"..."}
"""

import argparse
import json
import os
import sys
import threading
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor

UA = "AppDock/0.5 (+https://github.com/zsxydh/eggy-linux-app-shop)"
CHUNK_MIN = 256 * 1024

_lock = threading.Lock()
_got = [0]
_stop = [False]


def emit(kind, **kw):
    kw["t"] = kind
    try:
        sys.stdout.write(json.dumps(kw, ensure_ascii=False) + "\n")
        sys.stdout.flush()
    except Exception:
        pass


def request(url, start=None, end=None):
    headers = {"User-Agent": UA, "Accept": "*/*", "Accept-Encoding": "identity"}
    if start is not None:
        headers["Range"] = "bytes=%d-%d" % (start, end)
    return urllib.request.Request(url, headers=headers)


def probe(url):
    size = 0
    ranges = False
    final = url
    try:
        with urllib.request.urlopen(request(url), timeout=30) as r:
            final = r.geturl()
            raw = r.headers.get("Content-Length")
            size = int(raw) if raw else 0
            ranges = (r.headers.get("Accept-Ranges", "").lower() == "bytes")
    except Exception:
        pass

    if not size:
        try:
            req = urllib.request.Request(
                url, headers={"User-Agent": UA, "Range": "bytes=0-0"}
            )
            with urllib.request.urlopen(req, timeout=30) as r:
                cr = r.headers.get("Content-Range", "")
                if "/" in cr:
                    tail = cr.rsplit("/", 1)[-1].strip()
                    if tail.isdigit():
                        size = int(tail)
                        ranges = True
        except Exception:
            pass
    return final, size, ranges


def pull(url, fh, start, end, attempts=8):
    pos = start
    tries = 0
    while pos <= end and not _stop[0]:
        tries += 1
        if tries > attempts:
            raise RuntimeError("分片 %d-%d 重试 %d 次仍失败" % (start, end, attempts))
        try:
            with urllib.request.urlopen(request(url, pos, end), timeout=60) as r:
                if r.status not in (200, 206):
                    raise RuntimeError("HTTP %d" % r.status)
                cr = r.headers.get("Content-Range")
                if cr and "bytes " in cr:
                    head = cr.split(" ", 1)[1].split("/", 1)[0]
                    if "-" in head:
                        real_start = int(head.split("-")[0])
                        if real_start != pos:
                            raise RuntimeError("RANGE_MISMATCH")
                while pos <= end and not _stop[0]:
                    buf = r.read(65536)
                    if not buf:
                        break
                    if pos + len(buf) - 1 > end:
                        buf = buf[: end - pos + 1]
                    fh.seek(pos)
                    fh.write(buf)
                    fh.flush()
                    pos += len(buf)
                    with _lock:
                        _got[0] += len(buf)
                tries = 0
        except Exception as exc:
            if _stop[0]:
                return
            delay = min(1.2 * tries, 5.0)
            emit("retry", part=[start, end], at=pos, err=str(exc), wait=delay)
            time.sleep(delay)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--url", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--threads", type=int, default=8)
    args = ap.parse_args()

    url, size, ranges = probe(args.url)
    emit("size", size=size, ranges=ranges)

    part_file = args.out + ".part"
    if size and ranges:
        threads = max(1, min(args.threads, 256))
        per = size // threads
        if per < CHUNK_MIN:
            threads = max(1, size // CHUNK_MIN)
        parts = []
        for i in range(threads):
            start = i * (size // threads)
            end = (size - 1) if i == threads - 1 else (start + (size // threads) - 1)
            parts.append((start, end))
    else:
        parts = [(0, -1)]

    emit("size", size=size, ranges=ranges, parts=len(parts))

    started = time.time()
    done = threading.Event()

    def ticker():
        last_got = 0
        last_t = time.time()
        while not done.wait(0.5):
            with _lock:
                g = _got[0]
            now = time.time()
            speed = (g - last_got) / 1048576.0 / max(0.001, now - last_t)
            last_got, last_t = g, now
            emit("prog", got=g, total=size, speed=round(max(0.0, speed), 2), parts=len(parts))

    th = threading.Thread(target=ticker, daemon=True)
    th.start()

    fh = open(part_file, "wb")
    if size:
        fh.truncate(size)
    fh.close()

    fh = open(part_file, "r+b")

    def worker(seg):
        try:
            pull(url, fh, seg[0], seg[1] if seg[1] >= 0 else (size - 1 if size else 0))
        except Exception as exc:
            emit("err", msg=str(exc))
            _stop[0] = True

    try:
        with ThreadPoolExecutor(max_workers=len(parts)) as pool:
            list(pool.map(worker, parts))
    finally:
        done.set()
        time.sleep(0.6)
        fh.close()

    if _stop[0]:
        emit("err", msg="下载中止")
        sys.exit(2)

    with _lock:
        g = _got[0]
    if size and g != size:
        emit("err", msg="大小不符 %d/%d" % (g, size))
        sys.exit(3)

    try:
        if os.path.exists(args.out):
            os.remove(args.out)
        os.rename(part_file, args.out)
    except Exception as exc:
        emit("err", msg="落盘失败 %s" % exc)
        sys.exit(4)

    emit("done", got=g, seconds=round(time.time() - started, 2))
    sys.exit(0)


if __name__ == "__main__":
    main()
`;

function scriptPath(userDataDir) {
  const dir = path.join(userDataDir, 'module');
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (_) {}
  const p = path.join(dir, 'eggy_dl.py');
  try {
    const cur = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
    if (cur !== SCRIPT) fs.writeFileSync(p, SCRIPT, 'utf8');
  } catch (_) {}
  return p;
}

let cached = null;

function findPython() {
  for (const bin of ['python3', 'python']) {
    try {
      const out = execFileSync(bin, ['-c', 'import sys;print(sys.version_info[0])'], {
        timeout: 5000,
        encoding: 'utf8'
      });
      if (String(out).trim() === '3') return bin;
    } catch (_) {}
  }
  return '';
}

/**
 * @param {string} userDataDir
 * @returns {{available:boolean, python:string, script:string, cap:number, reason:string}}
 */
function status(userDataDir) {
  if (cached && cached.userDataDir === userDataDir) return cached.info;
  const python = process.platform === 'linux' ? findPython() : '';
  const script = userDataDir ? scriptPath(userDataDir) : '';
  const info = {
    userDataDir,
    available: Boolean(python),
    python,
    script,
    cap: python ? 256 : 8,
    reason: python ? '' : '缺少 python3'
  };
  cached = { userDataDir, info };
  return info;
}

function refresh(userDataDir) {
  cached = null;
  return status(userDataDir);
}

/**
 * 用 Python 模块下载，onProgress 回调格式与 fetcher 一致。
 */
function download(url, dest, opts = {}) {
  const { threads = 8, onProgress, signal, userDataDir } = opts;
  const info = status(userDataDir);
  if (!info.available) {
    return Promise.reject(new Error('下载模块未就绪：' + (info.reason || '未知')));
  }

  return new Promise((resolve, reject) => {
    const args = [info.script, '--url', url, '--out', dest, '--threads', String(threads)];
    let child;
    try {
      child = spawn(info.python, args, { env: { ...process.env, PYTHONUNBUFFERED: '1', LC_ALL: 'C.UTF-8' } });
    } catch (e) {
      reject(e);
      return;
    }

    let buf = '';
    let lastParts = threads;
    let total = 0;
    let got = 0;
    let failed = '';

    const onAbort = () => {
      try { child.kill('SIGTERM'); } catch (_) {}
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout.on('data', (chunk) => {
      buf += chunk.toString();
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        let evt;
        try { evt = JSON.parse(line); } catch (_) { continue; }
        if (evt.t === 'size') {
          total = evt.size || 0;
          if (evt.parts) lastParts = evt.parts;
        } else if (evt.t === 'prog') {
          got = evt.got || 0;
          total = evt.total || total;
          lastParts = evt.parts || lastParts;
          if (onProgress) onProgress({ got, total, speed: Math.max(0, evt.speed || 0), parts: lastParts });
        } else if (evt.t === 'err') {
          failed = evt.msg || '下载出错';
        }
      }
    });

    child.stderr.on('data', (chunk) => {
      const s = chunk.toString().trim();
      if (s) failed = failed || s;
    });

    child.on('error', (e) => reject(e));
    child.on('close', (code) => {
      if (signal) signal.removeEventListener('abort', onAbort);
      if (code === 0) {
        if (onProgress) onProgress({ got, total: total || got, speed: 0, parts: lastParts, done: true });
        resolve({ bytes: got || total, parts: lastParts, engine: 'python' });
      } else {
        reject(new Error(failed || ('下载模块退出码 ' + code)));
      }
    });
  });
}

module.exports = { status, refresh, download, scriptPath };
