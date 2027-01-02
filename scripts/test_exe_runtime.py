# -*- coding: utf-8 -*-
"""EXE 实机多轮运行测试：常驻、端口、页面响应、窗口可见、无错误日志。"""
from __future__ import annotations

import os
import re
import subprocess
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
EXE = ROOT / "LynkMPHar-绑定修复版-deviceId补全.exe"
TRACE = ROOT / "lynk_ui_trace.log"
ERRLOG = ROOT / "lynk_ui_error.log"


def tail_text(p: Path, offset: int) -> str:
    if not p.exists():
        return ""
    with p.open("rb") as f:
        f.seek(offset)
        return f.read().decode("utf-8", "ignore")


def main() -> int:
    rounds = int(os.environ.get("ROUNDS", "3"))
    for rnd in range(1, rounds + 1):
        t0 = TRACE.stat().st_size if TRACE.exists() else 0
        e0 = ERRLOG.stat().st_size if ERRLOG.exists() else 0
        p = subprocess.Popen([str(EXE)], cwd=str(ROOT))
        try:
            time.sleep(6)
            alive = p.poll() is None
            tr = tail_text(TRACE, t0)
            er = tail_text(ERRLOG, e0)
            m = re.search(r"UI listening 127\.0\.0\.1:(\d+)", tr)
            port = int(m.group(1)) if m else None
            http_ok = False
            if port:
                try:
                    with urllib.request.urlopen(f"http://127.0.0.1:{port}/", timeout=3) as resp:
                        http_ok = resp.status == 200
                    with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/state", timeout=3) as resp:
                        http_ok = http_ok and resp.status == 200
                except Exception:
                    http_ok = False
            visible = ("launched=msedge.exe" in tr and "visible=True" in tr and "raised=True" in tr)
            ok = alive and http_ok and visible and not er.strip() and "exit reason" not in tr
            print(f"ROUND {rnd}: alive={alive} http={http_ok} window={visible} no_err={not er.strip()} -> {'PASS' if ok else 'FAIL'}")
            if not ok:
                print("  trace:", tr.strip()[-600:])
                if er.strip():
                    print("  errlog:", er.strip()[-400:])
                return 1
        finally:
            if p.poll() is None:
                p.terminate()
                try:
                    p.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    p.kill()
            time.sleep(1)
    print("EXE_RUNTIME_%d_ROUNDS_PASS=True" % rounds)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
