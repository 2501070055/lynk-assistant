# -*- coding: utf-8 -*-
"""领克 refreshToken 保活脚本（支持到期前 4 天自动续期与常驻监听）。

不扫描微信内存：只使用已经导出的登录凭据，直接调用领克接口链式续期。

凭据来源：
  1. --har PATH       : 从已导出的 HAR 的 mobile-login 响应读取初始会话
  2. 已有 session.json: 使用上次刷新保存的会话，链式续期

两种运行层次：
  - 单次刷新（默认）：直接续期一次，兼容原有每 2 周任务计划
  - 登录凭据保活（--keep-alive / --watch）：每天只读取小程序留取的凭据到期时间
    （refreshToken / token），未进入到期前 4 天窗口时不访问领克接口；
    只有进入窗口才复用 refresh_session + verify_token 续期，避免频繁刷新轮转失效。

刷新流程：
  GET /auth/login/refresh -> 新 token/refreshToken/expireAt/refreshExpireAt
  -> 用签到状态接口校验新 token 在业务通道可用 -> 覆盖保存 session.json

仅使用 Python 标准库，无需微信或小程序在线。
"""
from __future__ import annotations

import argparse
import base64
import datetime as dt
import hashlib
import hmac
import json
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from pathlib import Path
from typing import Any, Dict, Optional, Tuple

HOST_APP_SERVICES = "https://app-services.lynkco.com.cn"
HOST_API_GW_TOC = "https://app-api-gw-toc.lynkco.com"
REFRESH_PATH = "/auth/login/refresh"
USER_INFO_PATH = "/auth/user/info"
SIGN_INFO_PATH = "/up/api/v1/user/sign/day/info"

UAA_APP_KEY = "204644386"
UAA_APP_SECRET = b"QCl7udM3PB9cOIOwquwPglikFQnzJRsX"
UAA_SIG_METHOD = "HmacSHA256"
UAA_SIGN_ORDER = (
    "X-Ca-Key",
    "X-Ca-Nonce",
    "X-Ca-Signature-Method",
    "X-Ca-Timestamp",
)
UAA_SIG_HEADERS_VALUE = "X-Ca-Key,X-Ca-Timestamp,X-Ca-Nonce,X-Ca-Signature-Method"

BEIJING_TZ = dt.timezone(dt.timedelta(hours=8))
DEFAULT_SESSION = Path(__file__).resolve().parent / "session.json"
RENEW_BEFORE_DAYS = 4
DEFAULT_CHECK_INTERVAL_SEC = 6 * 3600


def now_ms() -> int:
    """返回当前毫秒时间戳。"""
    return int(time.time() * 1000)


def fmt_ts(value: Any) -> str:
    """毫秒时间戳格式化为北京时间；非法值返回 '?'。"""
    try:
        ms = int(value)
    except (TypeError, ValueError):
        return "?"
    if ms <= 0:
        return "?"
    return dt.datetime.fromtimestamp(ms / 1000, BEIJING_TZ).strftime("%Y-%m-%d %H:%M:%S")


def mask(value: Any, keep: int = 6) -> str:
    """脱敏显示令牌。"""
    s = str(value or "")
    if not s:
        return "(空)"
    return s[:keep] + "…" if len(s) > keep * 2 else s


def normalize_token(value: Any) -> str:
    """剥掉 APP 网关的 bearer 前缀（不误伤 bearer-xxx）。"""
    s = str(value or "").strip()
    if s[:6].lower() == "bearer" and (len(s) == 6 or s[6] != "-"):
        s = s[6:].strip()
    return s


def build_h5_headers(method: str, path: str) -> Dict[str, str]:
    """构造领克 H5 网关签名头（app-services.lynkco.com.cn）。"""
    ts = str(now_ms())
    nonce = str(uuid.uuid4())
    hdr_map = {
        "X-Ca-Key": UAA_APP_KEY,
        "X-Ca-Nonce": nonce,
        "X-Ca-Signature-Method": UAA_SIG_METHOD,
        "X-Ca-Timestamp": ts,
    }
    parsed = urllib.parse.urlsplit(path)
    if parsed.query:
        kv = urllib.parse.parse_qs(parsed.query, keep_blank_values=True)
        pairs = []
        for k in sorted(kv):
            for v in kv[k]:
                pairs.append(f"{k}={v}" if v != "" else k)
        signed_path = f"{parsed.path}?{'&'.join(pairs)}"
    else:
        signed_path = parsed.path

    lines = [method.upper(), "*/*", "", "application/json", ""]
    for k in UAA_SIGN_ORDER:
        lines.append(f"{k}:{hdr_map[k]}")
    lines.append(signed_path)
    sts = "\n".join(lines)
    sig = base64.b64encode(
        hmac.new(UAA_APP_SECRET, sts.encode("utf-8"), hashlib.sha256).digest()
    ).decode("ascii")
    return {
        "Accept": "*/*",
        "Content-Type": "application/json",
        "User-Agent": (
            "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 "
            "(KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36"
        ),
        "Origin": "https://h5.lynkco.com",
        "Referer": "https://h5.lynkco.com/lynkco3-cordova/index.html",
        "X-Ca-Key": UAA_APP_KEY,
        "X-Ca-Timestamp": ts,
        "X-Ca-Nonce": nonce,
        "X-Ca-Signature-Method": UAA_SIG_METHOD,
        "X-Ca-Signature-Headers": UAA_SIG_HEADERS_VALUE,
        "X-Ca-Signature": sig,
    }


def http_json(method: str, url: str, headers: Dict[str, str], timeout: int = 25) -> Dict[str, Any]:
    """发送 JSON 请求并返回解析后的 dict，网络异常返回 error code。"""
    req = urllib.request.Request(url, headers=headers, method=method.upper())
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", "replace")
        try:
            data = json.loads(raw)
            if isinstance(data, dict):
                data.setdefault("code", f"http_{exc.code}")
                return data
        except Exception:
            pass
        return {"code": f"http_{exc.code}", "message": raw[:200]}
    except (urllib.error.URLError, OSError) as exc:
        return {"code": "network_error", "message": str(exc)}
    try:
        data = json.loads(raw) if raw else {}
        return data if isinstance(data, dict) else {"code": "invalid_response"}
    except Exception:
        return {"code": "invalid_response", "message": raw[:200]}


def session_from_dto(dto: Dict[str, Any], ui: Optional[Dict[str, Any]] = None,
                     device_id: str = "") -> Dict[str, Any]:
    """从 centerTokenDto + centerUserInfoDto 构造会话字典。"""
    ui = ui or {}
    return {
        "uaa_token": str(dto.get("token") or ""),
        "uaa_refresh_token": str(dto.get("refreshToken") or ""),
        "uaa_expire_at": int(dto.get("expireAt") or 0),
        "uaa_refresh_expire_at": int(dto.get("refreshExpireAt") or 0),
        "uaa_device_id": str(ui.get("deviceId") or device_id or ""),
        "account_id": str(ui.get("id") or ""),
    }


def load_har_session(path: Path) -> Dict[str, Any]:
    """从 ProxyPin 导出的 HAR 中读取 mobile-login 响应里的会话。"""
    har = json.loads(path.read_text(encoding="utf-8"))
    entries = har.get("log", {}).get("entries", [])
    for entry in entries:
        text = entry.get("response", {}).get("content", {}).get("text", "")
        try:
            resp = json.loads(text)
        except Exception:
            continue
        data = resp.get("data")
        if not isinstance(data, dict):
            continue
        dto = data.get("centerTokenDto")
        if isinstance(dto, dict) and dto.get("refreshToken"):
            ui = data.get("centerUserInfoDto") if isinstance(data.get("centerUserInfoDto"), dict) else {}
            try:
                req = json.loads(entry.get("request", {}).get("postData", {}).get("text", "{}"))
            except Exception:
                req = {}
            return session_from_dto(dto, ui, str(req.get("deviceId") or ""))
    raise RuntimeError(f"HAR 中没有找到 centerTokenDto.refreshToken: {path}")


def load_session(path: Path) -> Optional[Dict[str, Any]]:
    """读取已保存的会话文件。"""
    if not path.exists():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except Exception:
        return None


def save_session(path: Path, sess: Dict[str, Any]) -> None:
    """保存会话，字段兼容 lynkco_ql.py / lynkauto。"""
    out = dict(sess)
    out["updated_at"] = dt.datetime.now(BEIJING_TZ).strftime("%Y-%m-%d %H:%M:%S")
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(out, ensure_ascii=False, indent=2), encoding="utf-8")


def verify_token(token: str) -> Tuple[bool, Optional[Dict[str, Any]], str]:
    """用签到状态接口校验新 token 在业务通道可用（必须保留签发时的原始形态）。"""
    variants = [token]
    bare = normalize_token(token)
    if bare and bare not in variants:
        variants.append(bare)
    if token.lower().startswith("bearer") and f"bearer{bare}" not in variants:
        variants.append(f"bearer{bare}")
    last = ""
    for cand in variants:
        # 业务接口在 app-api-gw-toc，用 H5 签名 + 原样 token 校验
        headers = build_h5_headers("GET", SIGN_INFO_PATH)
        headers["token"] = cand
        resp = http_json("GET", HOST_API_GW_TOC + SIGN_INFO_PATH, headers)
        data = resp.get("data") if isinstance(resp.get("data"), dict) else {}
        if str(resp.get("code")) in ("200", "success") and data:
            return True, data, ""
        last = f"{resp.get('code')} / {resp.get('message') or ''}"
    return False, None, last


def refresh_session(sess: Dict[str, Any]) -> Tuple[bool, Dict[str, Any], str]:
    """调用 /auth/login/refresh 并校验新 token，返回 (成功, 新会话, 说明)。"""
    rt = str(sess.get("uaa_refresh_token") or "").strip()
    device_id = str(sess.get("uaa_device_id") or sess.get("account_id") or "").strip()
    if not rt:
        return False, sess, "缺少 refreshToken"
    if not device_id:
        return False, sess, "缺少 deviceId（无法调用刷新接口）"

    path = REFRESH_PATH + "?" + urllib.parse.urlencode(
        {"refreshToken": rt, "deviceId": device_id}
    )
    headers = build_h5_headers("GET", path)
    headers["OAUTH"] = "false"
    headers["x-requireToken"] = "false"
    headers["gl_dev_id"] = device_id
    resp = http_json("GET", HOST_APP_SERVICES + path, headers)
    if str(resp.get("code")) != "success":
        return False, sess, f"刷新失败: {resp.get('code')} / {resp.get('message') or ''}"

    data = resp.get("data") if isinstance(resp.get("data"), dict) else {}
    dto = data.get("centerTokenDto") if isinstance(data.get("centerTokenDto"), dict) else {}
    new_token = str(dto.get("token") or "").strip()
    if not new_token:
        return False, sess, "刷新响应缺少 token"

    candidate = session_from_dto(dto, {}, device_id)
    if not candidate["account_id"]:
        candidate["account_id"] = str(sess.get("account_id") or "")
    ok, user_info, err = verify_token(new_token)
    if not ok:
        return False, sess, f"新 token 校验失败，未覆盖原会话: {err}"
    if isinstance(user_info, dict):
        uid = user_info.get("userId") or user_info.get("id")
        if uid:
            candidate["account_id"] = str(uid)
    if candidate["account_id"] and sess.get("account_id") and str(candidate["account_id"]) != str(sess["account_id"]):
        return False, sess, "刷新返回账号与原会话不一致，未覆盖"

    rotated = candidate["uaa_refresh_token"] != rt
    return True, candidate, f"刷新成功（refreshToken {'已轮转' if rotated else '未变化'}，新 token 校验通过）"


def need_renew(sess: Dict[str, Any], before_days: int = RENEW_BEFORE_DAYS,
               at_ms: Optional[int] = None) -> Tuple[bool, str]:
    """读取小程序留取的 refreshToken 过期时间，判断是否进入续期窗口（<= before_days 天）。

    只看保存的到期时间，不扫微信内存、不访问领克接口。
    """
    at = now_ms() if at_ms is None else int(at_ms)
    threshold = max(0, int(before_days)) * 24 * 60 * 60 * 1000
    try:
        exp = int(sess.get("uaa_refresh_expire_at") or 0)
    except (TypeError, ValueError):
        exp = 0
    remain = exp - at
    if remain <= 0:
        return False, "refreshToken 已过期，需重新获取凭据（未访问领克接口）"
    if remain <= threshold:
        days = remain / 86400000.0
        return True, f"距 refreshToken 到期仅 {days:.1f} 天（<= {before_days} 天保活窗口）"
    days = remain / 86400000.0
    return False, f"距 refreshToken 到期 {days:.1f} 天，未进入 {before_days} 天保活窗口（未访问领克接口）"


def keep_alive_once(path: Path, sess: Dict[str, Any], before_days: int = RENEW_BEFORE_DAYS,
                    dry_run: bool = False) -> Tuple[int, Dict[str, Any]]:
    """登录凭据保活：按保存的到期时间判断，仅在到期前 before_days 天内访问领克接口续期并写回。"""
    need, reason = need_renew(sess, before_days)
    print(f"[保活] {reason}")
    if not need:
        return 0, sess
    if dry_run:
        print("[dry-run] 已进入续期窗口，未调用刷新接口")
        return 0, sess
    ok, updated, msg = refresh_session(sess)
    if not ok:
        print(f"[X] 保活续期失败: {msg}")
        print("    已导出凭据可能已过期或被其他端轮转；请重新导出 HAR 后用 --har 初始化。")
        return 1, sess
    save_session(path, updated)
    print(f"[保活] {msg}")
    print(
        f"新 token 到期: {fmt_ts(updated.get('uaa_expire_at'))} | "
        f"新 refreshToken 到期: {fmt_ts(updated.get('uaa_refresh_expire_at'))}"
    )
    print(f"已保存: {path}")
    return 0, updated


def main() -> int:
    parser = argparse.ArgumentParser(
        description="领克 refreshToken 保活（仅用已导出凭据调用领克接口，不扫描微信内存；建议每 2 周运行一次）"
    )
    parser.add_argument("--session", type=Path, default=DEFAULT_SESSION, help="会话文件路径")
    parser.add_argument("--har", type=Path, help="从已导出的 HAR 提取初始会话（优先于已有会话文件）")
    parser.add_argument("--refresh-token", help="直接传入已导出的 refreshToken（需配合 --device-id）")
    parser.add_argument("--device-id", help="已导出的 deviceId（配合 --refresh-token）")
    parser.add_argument("--token", help="已导出的 token（可选，配合 --refresh-token）")
    parser.add_argument("--dry-run", action="store_true", help="只读取凭据，不调用刷新接口")
    parser.add_argument("--keep-alive", action="store_true",
                        help="登录凭据保活：仅在 refreshToken 到期前 N 天内续期一次，其余时间跳过")
    parser.add_argument("--watch", action="store_true",
                        help="常驻监听模式（隐含 --keep-alive），按 --check-interval 周期检查")
    parser.add_argument("--renew-before-days", type=int, default=RENEW_BEFORE_DAYS,
                        help=f"提前续期天数（默认 {RENEW_BEFORE_DAYS} 天）")
    parser.add_argument("--check-interval", type=int, default=DEFAULT_CHECK_INTERVAL_SEC,
                        help=f"常驻监听检查间隔秒数（默认 {DEFAULT_CHECK_INTERVAL_SEC} 秒 / 6 小时）")
    parser.add_argument("--max-cycles", type=int, default=0, help="常驻监听最多检查次数（0=无限，用于测试）")
    args = parser.parse_args()

    sess: Optional[Dict[str, Any]] = None
    source = ""
    if args.refresh_token:
        if not args.device_id:
            print("[X] 使用 --refresh-token 时必须同时传 --device-id")
            return 2
        sess = {
            "uaa_token": str(args.token or ""),
            "uaa_refresh_token": args.refresh_token.strip(),
            "uaa_device_id": args.device_id.strip(),
            "uaa_expire_at": 0,
            "uaa_refresh_expire_at": 0,
            "account_id": "",
        }
        source = "命令行凭据"
    elif args.har:
        try:
            sess = load_har_session(args.har)
            source = "HAR"
        except Exception as exc:
            print(f"[!] 读取 HAR 失败: {exc}")
    if sess is None:
        sess = load_session(args.session)
        if sess:
            source = "会话文件"
    if sess is None:
        print("[X] 没有可用凭据（本脚本不扫描微信内存）")
        print("    方式一：python refresh_token.py --har <已导出的HAR路径>")
        print("    方式二：python refresh_token.py --refresh-token <refreshToken> --device-id <deviceId>")
        return 2

    print(f"凭据来源: {source}")
    print(
        f"token 到期: {fmt_ts(sess.get('uaa_expire_at'))} | "
        f"refreshToken 到期: {fmt_ts(sess.get('uaa_refresh_expire_at'))} | "
        f"accountId={mask(sess.get('account_id'), 4)}"
    )
    if args.keep_alive or args.watch:
        before_days = max(0, int(args.renew_before_days))
        if not args.watch:
            rc, _ = keep_alive_once(args.session, sess, before_days, args.dry_run)
            return rc
        interval = max(60, int(args.check_interval))
        print(f"[监听] 登录凭据保活已启动：提前 {before_days} 天续期，每 {interval} 秒检查一次（Ctrl+C 退出）")
        cycles = 0
        try:
            while True:
                cycles += 1
                current = load_session(args.session) or sess
                rc, sess = keep_alive_once(args.session, current, before_days, args.dry_run)
                if args.max_cycles and cycles >= args.max_cycles:
                    return rc
                time.sleep(interval)
        except KeyboardInterrupt:
            print("\n[监听] 已停止")
            return 0

    if args.dry_run:
        print("[dry-run] 未调用刷新接口")
        return 0

    ok, updated, msg = refresh_session(sess)
    if not ok:
        print(f"[X] {msg}")
        print("    已导出凭据可能已过期或被其他端轮转；请重新导出 HAR 后用 --har 初始化。")
        return 1

    save_session(args.session, updated)
    print(msg)
    print(
        f"新 token 到期: {fmt_ts(updated.get('uaa_expire_at'))} | "
        f"新 refreshToken 到期: {fmt_ts(updated.get('uaa_refresh_expire_at'))}"
    )
    print(f"已保存: {args.session}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
