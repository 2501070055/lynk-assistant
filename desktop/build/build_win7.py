# -*- coding: utf-8 -*-
"""用 Python 3.8 + PyInstaller 5.13.2 打包 Win7~Win11 通用版 LynkMPHar.exe。

将 Win7 兼容的 UCRT（ucrtbase 10.0.14393.795 + api-ms-win-crt/api-ms-win-core 转发器）
放在 PATH 最前面，让 PyInstaller 依赖分析优先解析到这些旧版 DLL，而不是 Win11 系统目录里的版本。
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
        "--name",
        "LynkMPHar",
        "--distpath",
        str(ROOT / "dist_win7"),
        "--workpath",
        str(ENV / "build_win7"),
        "--specpath",
        str(ENV / "spec"),
        str(ROOT / "lynk_mp_har.py"),
    ]
    return subprocess.call(cmd, env=env)


if __name__ == "__main__":
    raise SystemExit(main())
