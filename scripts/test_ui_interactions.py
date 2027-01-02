# -*- coding: utf-8 -*-
"""桌面绑定窗口交互专项测试：鉴权、按钮互斥、状态、退出与页面关键交互元素。"""
from __future__ import annotations

import json
import re
import subprocess
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
EXE = ROOT / "LynkMPHar-绑定修复版-deviceId补全.exe"
TRACE = ROOT / "lynk_ui_trace.log"
ERRLOG = ROOT / "lynk_ui_error.log"


def get(url: str) -> tuple[int, str]:
    with urllib.request.urlopen(url, timeout=4) as r:
        return r.status, r.read().decode("utf-8", "ignore")


def post(url: str, body: dict | None = None, token: str = "") -> tuple[int, dict]:
    data = json.dumps(body or {}).encode("utf-8") if body is not None else b""
    headers = {"Content-Type": "application/json"}
    if token:
        headers["X-Local-Token"] = token
    req = urllib.request.Request(url, data=data, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=4) as r:
            return r.status, json.loads(r.read().decode("utf-8", "ignore"))
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read().decode("utf-8", "ignore"))


def tail(p: Path, off: int) -> str:
    if not p.exists():
        return ""
    with p.open("rb") as f:
        f.seek(off)
        return f.read().decode("utf-8", "ignore")


def main() -> int:
    t0 = TRACE.stat().st_size if TRACE.exists() else 0
    e0 = ERRLOG.stat().st_size if ERRLOG.exists() else 0
    p = subprocess.Popen([str(EXE)], cwd=str(ROOT))
    try:
        time.sleep(6)
        tr = tail(TRACE, t0)
        m = re.search(r"UI listening 127\.0\.0\.1:(\d+)", tr)
        assert m, "no listening trace: " + tr[-400:]
        base = f"http://127.0.0.1:{m.group(1)}"
        code, html = get(base + "/")
        assert code == 200
        for needle in ('id="btnBind"', 'id="btnHar"', 'visibilitychange', 'id="alertBox"',
                       "$('btnBind').disabled = !!s.busy", "$('btnHar').disabled = !!s.busy"):
            assert needle in html, "missing UI element: " + needle
        ui_src = (ROOT / "desktop" / "lynk_bind_ui.py").read_text(encoding="utf-8")
        assert 'code == "CLOUD_NETWORK_ERROR"' in ui_src, "missing friendly network error"
        assert "last_seen_timeout" not in ui_src.split("HTML = ")[1] and "last_seen_timeout" not in tr
        print("PASS 页面与交互元素（按钮互斥/可见性恢复/网络友好提示/无心跳退出）")

        code, raw_state = get(base + "/api/state")
        state = json.loads(raw_state)
        assert code == 200 and "busy" in state and "phase" in state
        token = re.search(r'const TOKEN = "([0-9a-f]+)";', html).group(1)
        print("PASS 本地状态接口 GET /api/state")

        code, d = post(base + "/api/start", {"mode": "har"}, token="")
        assert code == 403 and d.get("ok") is False
        code, d = post(base + "/api/start", {"mode": "har"}, token="0" * 24)
        assert code == 403 and d.get("ok") is False
        print("PASS 本地接口鉴权（无 token / 错 token 均 403）")

        code, d = post(base + "/api/start", {"mode": "har"}, token=token)
        assert code == 200 and d.get("ok") is True
        code, d = post(base + "/api/start", {"mode": "har"}, token=token)
        assert code == 200 and d.get("ok") is False and "任务进行中" in (d.get("msg") or "")
        time.sleep(1)
        code, raw_state = get(base + "/api/state")
        state = json.loads(raw_state)
        assert state.get("busy") is True
        print("PASS 任务互斥与扫描中状态（busy=True、重复启动被拒绝）")

        code, d = post(base + "/api/exit", token=token)
        assert code == 200 and d.get("ok") is True
        p.wait(timeout=10)
        tr2 = tail(TRACE, t0)
        er2 = tail(ERRLOG, e0)
        assert "exit reason=shutdown" in tr2
        assert not er2.strip()
        print("PASS 退出程序按钮 /api/exit 正常结束、无错误日志")
        return 0
    finally:
        if p.poll() is None:
            p.terminate()
            try:
                p.wait(timeout=5)
            except subprocess.TimeoutExpired:
                p.kill()


if __name__ == "__main__":
    raise SystemExit(main())
