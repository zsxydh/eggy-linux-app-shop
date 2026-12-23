"""Ghost-Downloader-3 核心的极简配置替身。

原版 cfg.py 依赖 qfluentwidgets / PySide6 的 QConfig，本目录只跑下载核心，
不加载任何 UI，因此这里提供同名的配置项对象（都带 .value）与三个辅助函数，
字段的默认值与上游 GeneralDownload / Network 分组保持一致。
"""

from __future__ import annotations

from pathlib import Path


class _Item:
    """模拟 qfluentwidgets 的 ConfigItem：只保留 .value 与 set()。"""

    __slots__ = ("value",)

    def __init__(self, value):
        self.value = value

    def set(self, value):
        self.value = value


class _Config:
    def __init__(self) -> None:
        # GeneralDownload
        self.shouldVerifySsl = _Item(False)
        self.preBlockNum = _Item(8)
        self.autoSpeedUp = _Item(True)
        self.shouldPreserveLastModified = _Item(False)
        self.maxReassignSize = _Item(512)
        # Network
        self.clientProfile = _Item("auto")
        self.shouldUseSystemDns = _Item(True)
        self.identityPresets = _Item([])
        self.headersPresets = _Item([{"headers": {}}])
        self.currentHeadersPreset = _Item(0)
        self.proxyServer = _Item("Off")
        # 输出目录
        self.downloadFolder = _Item(str(Path.home() / "Downloads"))
        self.lastOutputFolder = _Item("")
        self.shouldUseLastFolder = _Item(False)

    def set(self, item: _Item, value, save: bool = True, copy: bool = True) -> None:
        item.value = value


cfg = _Config()


def currentOutputFolder() -> Path:
    if cfg.shouldUseLastFolder.value and cfg.lastOutputFolder.value:
        return Path(cfg.lastOutputFolder.value)
    return Path(cfg.downloadFolder.value)


def saveLastOutputFolder(folder: Path) -> None:
    cfg.set(cfg.lastOutputFolder, str(folder))


def currentHeadersPresetIndex() -> int:
    return min(cfg.currentHeadersPreset.value, len(cfg.headersPresets.value) - 1)


def currentHeaders() -> dict:
    preset = cfg.headersPresets.value[currentHeadersPresetIndex()]
    return dict(preset.get("headers") or {})


def proxy(schemes: frozenset[str] | None = None) -> str | None:
    """CLI 场景不自动嗅探系统代理，交给调用方用环境变量控制。"""
    import os

    for key in ("https_proxy", "HTTPS_PROXY", "http_proxy", "HTTP_PROXY"):
        value = os.environ.get(key)
        if value:
            return value
    return None
