#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""eggy 多线程下载器 — 纯标准库，不依赖任何第三方包。

特性：
  * 多连接分片，线程数 1–256
  * 断点续传：进度写在 <输出文件>.state，中断后重跑从断点继续
  * 线程重分配：某片失败反复重试仍不通时，把剩余区间对半切开塞回队列，
    交给空闲线程接手，不会因为一片卡死拖垮整单

用法：
  python3 eggy_dl.py --url <URL> --out <FILE> --threads <N>

输出：每行一个 JSON 对象，父进程逐行解析
  {"t":"size","size":123,"parts":256,"resume":false}
  {"t":"prog","got":123,"total":456,"speed":3.2,"parts":256}
  {"t":"split","part":[100,200],"at":150}
  {"t":"done","got":456,"seconds":3.1}
  {"t":"err","msg":"..."}
"""

import argparse
import json
import os
import queue
import sys
import threading
import time
import urllib.error
import urllib.request

UA = "AppDock-Downloader/1.0 (+https://github.com/zsxydh/eggy-linux-app-shop)"
CHUNK_MIN = 128 * 1024
MAX_THREADS = 256

_lock = threading.Lock()
_got = [0]
_total = [0]
_stop = [False]
_state = {"parts": []}
_state_path = [""]


def emit(kind, **kw):
    kw["t"] = kind
    try:
        sys.stdout.write(json.dumps(kw, ensure_ascii=False) + "\n")
        sys.stdout.flush()
    except Exception:
        pass


def request(url, start=None, end=None):
    headers = {
        "User-Agent": UA,
        "Accept": "*/*",
        "Accept-Encoding": "identity",
        "Connection": "keep-alive",
    }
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


def load_state(path, size):
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
        if int(data.get("size", -1)) != size:
            return None
        parts = []
        for p in data.get("parts", []):
            start, end, done = int(p[0]), int(p[1]), int(p[2])
            if end < start:
                continue
            parts.append([start, end, done])
        return parts
    except Exception:
        return None


def save_state():
    path = _state_path[0]
    if not path:
        return
    try:
        with _lock:
            snap = {"size": _total[0], "parts": [list(p) for p in _state["parts"]]}
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(snap, f)
        os.replace(tmp, path)
    except Exception:
        pass


def split_parts(size, threads, fh, resume_parts):
    """切分区间；支持从状态文件恢复"""
    if resume_parts:
        parts = []
        for start, end, done in resume_parts:
            tail = max(start, done + 1)
            if tail <= end:
                parts.append([tail, end, tail - 1])
        return parts

    per = max(CHUNK_MIN, size // max(1, threads))
    parts = []
    start = 0
    while start < size:
        end = min(start + per - 1, size - 1)
        # 尾巴太碎就并进最后一段，几 KB 的区间单独请求容易被 CDN 拒
        if 0 < size - 1 - end < CHUNK_MIN:
            end = size - 1
        parts.append([start, end, start - 1])
        start = end + 1
    return parts


def worker(url, part_file, tasks):
    # 每个线程开自己的句柄，避免多线程共用 fd 时 seek/write 互相踩
    fh = open(part_file, "r+b")
    try:
        while not _stop[0]:
            try:
                seg = tasks.get_nowait()
            except queue.Empty:
                return
            start, end, tries = seg
            if tries >= 6:
                # 重试到顶了：对半切开塞回去，交给别的线程
                if end - start > CHUNK_MIN * 2:
                    mid = start + (end - start) // 2
                    emit("split", part=[start, end], at=mid)
                    tasks.put((start, mid, 0))
                    tasks.put((mid + 1, end, 0))
                else:
                    emit("err", msg="区间 %d-%d 反复失败" % (start, end))
                    _stop[0] = True
                continue

            pos = start
            try:
                with urllib.request.urlopen(request(url, start, end), timeout=60) as r:
                    if r.status not in (200, 206):
                        raise RuntimeError("HTTP %d" % r.status)
                    cr = r.headers.get("Content-Range")
                    if cr and "bytes " in cr:
                        head = cr.split(" ", 1)[1].split("/", 1)[0]
                        if "-" in head:
                            real = int(head.split("-")[0])
                            if real != start:
                                raise RuntimeError("RANGE_MISMATCH")
                    while pos <= end and not _stop[0]:
                        buf = r.read(65536)
                        if not buf:
                            break
                        if pos + len(buf) - 1 > end:
                            buf = buf[: end - pos + 1]
                        fh.seek(pos)
                        fh.write(buf)
                        pos += len(buf)
                        with _lock:
                            _got[0] += len(buf)
                            for p in _state["parts"]:
                                if p[0] == start and p[1] == end:
                                    p[2] = pos - 1
                                    break
                if pos <= end and not _stop[0]:
                    raise RuntimeError("连接提前断开 %d/%d" % (pos, end + 1))
            except Exception:
                if _stop[0]:
                    return
                delay = min(0.8 * (tries + 1), 4.0)
                time.sleep(delay)
                # 从已经写到的位置接着拉，别回头重算一遍进度
                pos = max(pos, start)
                with _lock:
                    for p in _state["parts"]:
                        if p[0] == start and p[1] == end:
                            p[0] = pos
                            p[2] = pos - 1
                            break
                if pos > end:
                    continue
                tasks.put((pos, end, tries + 1))
                continue

            with _lock:
                for p in _state["parts"]:
                    if p[0] == start and p[1] == end:
                        p[2] = end
                        break
    finally:
        try:
            fh.close()
        except Exception:
            pass


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--url", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--threads", type=int, default=8)
    ap.add_argument("--no-resume", action="store_true")
    args = ap.parse_args()

    url, size, ranges = probe(args.url)
    if not size:
        emit("err", msg="无法获取文件大小")
        sys.exit(5)
    _total[0] = size

    part_file = args.out + ".part"
    state_file = args.out + ".state"
    _state_path[0] = state_file

    resume_parts = None
    if not args.no_resume:
        resume_parts = load_state(state_file, size)

    threads = max(1, min(args.threads, MAX_THREADS))
    if not ranges:
        threads = 1

    fh = open(part_file, "r+b" if os.path.exists(part_file) else "w+b")
    if os.path.exists(part_file) and os.path.getsize(part_file) != size:
        fh.truncate(size)
    elif not os.path.exists(part_file):
        fh.truncate(size)

    parts = split_parts(size, threads, fh, resume_parts)
    with _lock:
        _state["parts"] = [list(p) for p in parts]

    # 断点续传时把已有进度算进去
    already = 0
    if resume_parts:
        for start, end, done in resume_parts:
            if done > start - 1:
                already += min(done, end) - start + 1
        with _lock:
            _got[0] = already

    emit("size", size=size, parts=len(parts), resume=bool(resume_parts), threads=threads)

    tasks = queue.Queue()
    for p in parts:
        tasks.put((p[0], p[1], 0))

    started = time.time()
    done = threading.Event()

    def ticker():
        last, last_t = _got[0], time.time()
        mark = time.time()
        while not done.wait(0.5):
            with _lock:
                g = _got[0]
            now = time.time()
            speed = (g - last) / 1048576.0 / max(0.001, now - last_t)
            last, last_t = g, now
            emit("prog", got=g, total=size, speed=round(max(0.0, speed), 2), parts=threads)
            # 每 2 秒落一次断点，被 kill -9 也能续
            if now - mark > 2.0:
                mark = now
                save_state()

    th = threading.Thread(target=ticker, daemon=True)
    th.start()

    pool = []
    for _ in range(min(threads, len(parts))):
        t = threading.Thread(target=worker, args=(url, part_file, tasks), daemon=True)
        t.start()
        pool.append(t)

    try:
        while any(t.is_alive() for t in pool) and not _stop[0]:
            for t in pool:
                t.join(0.4)
            if tasks.empty() and not any(t.is_alive() for t in pool):
                break
    except KeyboardInterrupt:
        _stop[0] = True

    done.set()
    time.sleep(0.4)
    save_state()
    fh.close()

    if _stop[0]:
        emit("err", msg="下载中止，进度已保存")
        sys.exit(2)

    with _lock:
        g = _got[0]
    if g != size:
        emit("err", msg="大小不符 %d/%d" % (g, size))
        sys.exit(3)

    try:
        if os.path.exists(args.out):
            os.remove(args.out)
        os.replace(part_file, args.out)
        if os.path.exists(state_file):
            os.remove(state_file)
    except Exception as exc:
        emit("err", msg="落盘失败 %s" % exc)
        sys.exit(4)

    emit("done", got=g, seconds=round(time.time() - started, 2))
    sys.exit(0)


if __name__ == "__main__":
    main()
