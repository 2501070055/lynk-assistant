# -*- coding: utf-8 -*-
"""打包「小程序同风格图形界面」版 LynkMPHar.exe（Win7~Win11 通用，无控制台黑窗）。

输出：dist_bind/LynkMPHar.exe
双击进入图形界面；传 --har / --cli / --no-pause 等参数仍走原命令行逻辑。
"""
from __future__ import annotations

import os
import pathlib
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
ENV = pathlib.Path(__file__).resolve().parent
UCRT = ENV / "ucrt_win7"


def main() -> int:
    env = os.environ.copy()
    env["PATH"] = str(UCRT) + os.pathsep + env.get("PATH", "")
    cmd = [
        sys.executable,
        "-m",
        "PyInstaller",
        "--noconfirm",
        "--clean",
        "--onefile",
        "--noconsole",
        "--paths",
        str(ROOT),
        "--name",
        "LynkMPHar",
        "--distpath",
        str(ROOT / "dist_bind_ui"),
        "--workpath",
        str(ENV / "build_bind_ui"),
        "--specpath",
        str(ENV / "spec_bind_ui"),
        str(ROOT / "lynk_bind_entry.py"),
    ]
    return subprocess.call(cmd, env=env)


if __name__ == "__main__":
    raise SystemExit(main())
