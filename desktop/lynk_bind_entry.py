# -*- coding: utf-8 -*-
"""LynkMPHar 打包入口。

- 双击 exe（不带参数）：启动与小程序同风格的图形界面（默认绑定模式）。
- 带 --har / --cli / --bind 等命令行参数：保持原有命令行逻辑不变。
- 带 --diag：主动分配控制台，实时打印启动轨迹与所有输出，并停留等待回车，
  用于排查「双击闪退」；同时仍写 lynk_ui_trace.log 与 lynk_ui_error.log。
- 无控制台（--noconsole）模式下任何异常都会落盘 lynk_ui_error.log 并弹窗提示，避免静默闪退。
"""
from __future__ import annotations

import datetime as _dt
import os as _os
import sys
import time
import traceback
from pathlib import Path

DIAG = "--diag" in sys.argv


def _app_dir() -> Path:
    if getattr(sys, "frozen", False):
        return Path(sys.executable).resolve().parent
    return Path(__file__).resolve().parent


def _print(msg: str) -> None:
    if not DIAG:
        return
    try:
        print(msg, flush=True)
    except Exception:
        pass


def _alloc_console() -> None:
    """GUI 子系统程序主动申请控制台，并把 stdout/stderr/stdin 接上。"""
    try:
        import ctypes
        import io
        import msvcrt

        k = ctypes.windll.kernel32
        if k.GetConsoleWindow():
            _print("[diag] 已有控制台")
            return
        if not k.AllocConsole():
            _print("[diag] AllocConsole 失败 err=%s" % ctypes.get_last_error())
            return
        k.SetConsoleOutputCP(65001)
        k.SetConsoleTitleW("LynkMPHar 诊断控制台")
        for handle_id, mode, attr in ((-11, "w", os.O_WRONLY), (-12, "w", os.O_WRONLY), (-10, "r", os.O_RDONLY)):
            h = k.GetStdHandle(handle_id)
            if not h or h == -1:
                continue
            fd = msvcrt.open_osfhandle(h, attr)
            stream = io.TextIOWrapper(
                os.fdopen(fd, mode, encoding="utf-8", errors="replace", closefd=False),
                write_through=True,
            )
            if handle_id == -11:
                sys.stdout = stream
            elif handle_id == -12:
                sys.stderr = stream
            else:
                sys.stdin = stream
        _print("[diag] 控制台已就绪")
    except Exception as e:
        try:
            print("[diag] 控制台初始化异常 %s: %s" % (type(e).__name__, e))
        except Exception:
            pass


if DIAG:
    _alloc_console()


def _trace(msg: str) -> None:
    """记录启动轨迹，便于定位双击闪退（不记录任何凭据）。"""
    line = "[%s pid=%s] %s" % (_dt.datetime.now().strftime("%H:%M:%S"), _os.getpid(), msg)
    _print("[trace] " + line)
    try:
        with (_app_dir() / "lynk_ui_trace.log").open("a", encoding="utf-8") as f:
            f.write(line + "\n")
    except Exception:
        pass


_trace(
    "ENTRY frozen=%s argv=%r cwd=%r exe=%r py=%s"
    % (
        getattr(sys, "frozen", False),
        sys.argv,
        _os.getcwd(),
        sys.executable,
        sys.version.split()[0],
    )
)


def _fatal(exc_text: str) -> int:
    """无控制台模式下展示并保存致命错误，定位闪退原因。"""
    _trace("FATAL " + exc_text.replace("\n", " | ")[:800])
    text = "LynkMPHar 启动失败：\n\n" + exc_text
    try:
        (_app_dir() / "lynk_ui_error.log").write_text(text, encoding="utf-8")
    except Exception:
        pass
    try:
        import ctypes

        ctypes.windll.user32.MessageBoxW(0, text[:1500], "LynkMPHar 启动失败", 0x10)
    except Exception:
        pass
    _print(text)
    return 1


def run() -> int:
    argv = [a for a in sys.argv[1:] if a != "--diag"]
    if "--har" in argv:
        _trace("BRANCH har")
        from lynk_mp_har import main

        return main([a for a in argv if a != "--har"])
    if not argv:
        _trace("BRANCH ui")
        from lynk_bind_ui import main as ui_main

        return ui_main()

    _trace("BRANCH cli")
    from lynk_mp_har import main
    from lynk_bind_ui import BIND_DEVICE_KEY

    argv = [a for a in argv if a != "--cli"]
    extra: list[str] = []
    has_bind = any(a == "--bind" or a.startswith("--bind=") for a in argv)
    if not has_bind:
        extra.extend(["--bind", "--agree-desktop"])
    has_key = any(a == "--device-key" or a.startswith("--device-key=") for a in argv)
    if not has_key:
        extra.extend(["--device-key", BIND_DEVICE_KEY])
    return main(extra + argv)


def _pause_diag(rc: int) -> None:
    if not DIAG:
        return
    _print("\n[diag] 运行结束，退出码=%s；按回车键关闭诊断窗口 ..." % rc)
    try:
        if sys.stdin is not None:
            sys.stdin.readline()
        else:
            time.sleep(30)
    except Exception:
        time.sleep(30)


if __name__ == "__main__":
    try:
        _rc = run()
    except Exception:
        _rc = _fatal(traceback.format_exc())
    _pause_diag(_rc)
    # 无控制台（--noconsole）打包时 sys.stdin 为 None，不能调用 input()，
    # 否则退出阶段会抛出 RuntimeError: input(): lost sys.stdin。
    if (
        getattr(sys, "frozen", False)
        and not DIAG
        and "--no-pause" not in sys.argv
        and sys.stdin is not None
    ):
        try:
            input("\n按回车键退出 ...")
        except (EOFError, KeyboardInterrupt, RuntimeError):
            pass
    raise SystemExit(_rc)
