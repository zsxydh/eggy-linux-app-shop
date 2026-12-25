"""Ghost 引擎命令行入口。

输出协议与同目录上一层 eggy_dl.py 保持一致，逐行 JSON：
  {"type":"size","total":N}
  {"type":"prog","got":N,"total":N,"speed":X,"parts":N}
  {"type":"done","size":N,"path":"..."}
  {"type":"err","message":"..."}
  {"type":"stop"}                 收到 --stop-file 时置位

断点续传由引擎自己的 <输出文件>.ghd 记录完成，重复执行同一条命令即续传。
"""

from __future__ import annotations

import argparse
import asyncio
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from loguru import logger  # noqa: E402

logger.remove()

from time import monotonic as loop_time  # noqa: E402

from app.config.cfg import cfg  # noqa: E402
from app.models.task import TaskOptions, TaskStatus  # noqa: E402
from features.http_pack import ghost_pack  # noqa: E402


def emit(**payload) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


async def download(url: str, out: Path, threads: int, resume: bool, stopFile: Path | None) -> int:
    out = out.expanduser().resolve()
    out.parent.mkdir(parents=True, exist_ok=True)
    if not resume:
        for suffix in (".ghd",):
            side = Path(str(out) + suffix)
            if side.exists():
                side.unlink()

    threads = max(1, min(256, int(threads)))
    opts = TaskOptions(url=url, outputFolder=out.parent, subworkerCount=threads)
    remote = await ghost_pack.probe(opts)
    total = int(remote.fileSize) if remote.fileSize and remote.fileSize > 0 else 0
    emit(t="size", size=total, threads=threads, resume=resume, range=bool(remote.canUseRangeRequests))

    if not remote.canUseRangeRequests and threads > 1:
        emit(t="note", msg="服务器不支持 Range，已按单连接下载")

    task = ghost_pack.buildTask(
        TaskOptions(
            url=url,
            outputFolder=out.parent,
            subworkerCount=threads if remote.canUseRangeRequests else 1,
            file=remote,
        )
    )
    task.name = out.name
    step = task.steps[0]
    step.fileSize = total or step.fileSize

    lastSpeed = 0
    stopping = asyncio.Event()

    def reportSpeed(value: int) -> None:
        nonlocal lastSpeed
        lastSpeed = value

    async def waitForSpeedLimit() -> None:
        return None

    async def watch() -> None:
        lastGot = -1
        lastTime = 0.0
        while not stopping.is_set():
            await asyncio.sleep(0.3)
            subworkers = getattr(step, "subworkers", None) or []
            got = int(sum(sw.receivedBytes for sw in subworkers)) or int(step.receivedBytes or 0)
            now = loop_time()
            if got == lastGot:
                continue
            if lastTime and got > lastGot >= 0:
                speed = (got - lastGot) / max(1e-6, now - lastTime) / 1048576.0
            else:
                speed = 0.0
            lastGot, lastTime = got, now
            emit(
                t="prog",
                got=got,
                total=total,
                speed=round(max(0.0, speed), 2),
                parts=max(1, len(subworkers)),
            )

    async def watchStop() -> None:
        if stopFile is None:
            return
        while not stopping.is_set():
            await asyncio.sleep(0.3)
            if stopFile.exists():
                emit(t="stop")
                runner.cancel()
                return

    task.setStatus(TaskStatus.RUNNING)
    runner = asyncio.create_task(task.run(reportSpeed, waitForSpeedLimit))
    watcher = asyncio.create_task(watch())
    stopper = asyncio.create_task(watchStop())
    try:
        await runner
    except asyncio.CancelledError:
        stopping.set()
        watcher.cancel()
        stopper.cancel()
        return 3
    finally:
        stopping.set()
        for t in (watcher, stopper):
            t.cancel()

    if task.status == TaskStatus.COMPLETED or out.exists():
        emit(t="done", size=out.stat().st_size if out.exists() else total, path=str(out))
        return 0

    emit(t="err", msg=str(task.lastError or "下载未完成"))
    return 1


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="ghost_dl")
    parser.add_argument("--url", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--threads", type=int, default=cfg.preBlockNum.value)
    parser.add_argument("--no-resume", action="store_true")
    parser.add_argument("--stop-file", default="")
    parser.add_argument("--split-kb", type=int, default=64, help="分片切分阈值（KB），下限 64")
    parser.add_argument("--profile", default="", help="TLS/HTTP2 指纹，如 raw / chrome136")
    parser.add_argument("--no-accel", action="store_true", help="关闭上游的自动提速（默认开启）")
    parser.add_argument(
        "--log-level",
        default="",
        help="把引擎自身日志打到 stderr，级别 trace/debug/info/warning/error；不填则完全静默",
    )
    args = parser.parse_args(argv)

    if args.log_level:
        from loguru import logger as _lg

        _lg.add(
            sys.stderr,
            level=args.log_level.upper(),
            format="{time:HH:mm:ss} | {level: <7} | {message}",
            backtrace=False,
            diagnose=False,
        )

    if args.split_kb > 0:
        cfg.maxReassignSize.set(max(64, args.split_kb))
    if args.profile:
        cfg.clientProfile.set(args.profile)
    if args.no_accel:
        cfg.autoSpeedUp.set(False)

    stopFile = Path(args.stop_file) if args.stop_file else None
    try:
        return asyncio.run(
            download(args.url, Path(args.out), args.threads, not args.no_resume, stopFile)
        )
    except Exception as exc:  # noqa: BLE001
        emit(t="err", msg=f"{type(exc).__name__}: {exc}")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
