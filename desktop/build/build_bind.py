# -*- coding: utf-8 -*-
"""用 Python 3.8 + PyInstaller 打包「默认开启 --bind」的 Win7~Win11 通用版 LynkMPHar.exe。

输出目录：dist_bind/LynkMPHar.exe（原 dist / dist_win7 的 HAR 版不受影响）。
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
        "--console",
        "--paths",
        str(ROOT),
        "--name",
        "LynkMPHar",
        "--distpath",
        str(ROOT / "dist_bind"),
        "--workpath",
        str(ENV / "build_bind"),
        "--specpath",
        str(ENV / "spec_bind"),
        str(ROOT / "lynk_bind_entry.py"),
    ]
    return subprocess.call(cmd, env=env)


if __name__ == "__main__":
    raise SystemExit(main())
