# -*- coding: utf-8 -*-
"""LynkMPHar 打包入口。

- 双击 exe（不带参数）：启动与小程序同风格的图形界面（默认绑定模式）。
- 带 --har / --cli / --bind 等命令行参数：保持原有命令行逻辑不变。
"""
from __future__ import annotations

import sys

from lynk_mp_har import DEFAULT_CLOUD_HTTP_URL, main  # noqa: F401 (确保同模块打包)
from lynk_bind_ui import BIND_DEVICE_KEY


def run() -> int:
    argv = list(sys.argv[1:])
    if "--har" in argv:
        return main([a for a in argv if a != "--har"])
    if not argv:
        from lynk_bind_ui import main as ui_main
        return ui_main()

    argv = [a for a in argv if a != "--cli"]
    extra: list[str] = []
    has_bind = any(a == "--bind" or a.startswith("--bind=") for a in argv)
    if not has_bind:
        extra.extend(["--bind", "--agree-desktop"])
    has_key = any(a == "--device-key" or a.startswith("--device-key=") for a in argv)
    if not has_key and BIND_DEVICE_KEY:
        extra.extend(["--device-key", BIND_DEVICE_KEY])
    return main(extra + argv)


if __name__ == "__main__":
    _rc = run()
    # 无控制台（--noconsole）打包时 sys.stdin 为 None，不能调用 input()，
    # 否则退出阶段会抛出 RuntimeError: input(): lost sys.stdin。
    if (
        getattr(sys, "frozen", False)
        and "--no-pause" not in sys.argv
        and sys.stdin is not None
    ):
        try:
            input("\n按回车键退出 ...")
        except (EOFError, KeyboardInterrupt, RuntimeError):
            pass
    raise SystemExit(_rc)
