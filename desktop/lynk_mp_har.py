#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""扫描电脑微信「领克汽车」小程序内存，导出与 ProxyPin 111.har 同结构的 HAR，
或联动小程序「电脑设备同步绑定」自动把凭据绑定到当前微信身份。

原理：
    小程序登录后，mobile-login 的请求体（sessionKey/code/deviceId 等）、
    sweet_security_info 请求头、centerTokenDto 令牌对象及登录响应 JSON
    会明文驻留在 WeChatAppEx.exe 进程内存里。本工具读取可读内存，
    优先恢复完整登录响应；若完整响应已被回收，则用令牌对象 + 提取到的
    账号信息按同一响应结构重组，最后套用 ProxyPin HAR 1.2 模板输出。

联动绑定（--bind）：
    内存读取凭据 → 调用云函数生成 8 位绑定码 → 用户在小程序输入绑定码并同意隐私
    → 电脑端轮询检测确认后自动上传脱敏凭据 → 云端探测并绑定到当前 OpenID，
    之后定时任务按该 OpenID 执行。此模式默认不落明文 HAR 文件。

用法：
    LynkMPHar.exe
    LynkMPHar.exe --out D:\\cap\\lynk.har
    LynkMPHar.exe --wait 90
    LynkMPHar.exe --bind --no-pause
    LynkMPHar.exe --bind --device-key YOUR_KEY --cloud-url https://xxx/lynkApi
"""
from __future__ import annotations

import argparse
import base64
import ctypes
from ctypes import wintypes as w
from dataclasses import dataclass, field
import datetime as dt
import email.utils
import hashlib
import http.client
import json
import os
import platform
import random
import re
import socket
import ssl
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from collections import Counter
from pathlib import Path
from typing import Any, Iterator

LOGIN_URL = "https://lynkco-user-api.geely.com/auth/mp/uc/mobile-login"
DEFAULT_APP_ID = "wx4e8c1172fe132106"
DEFAULT_VERSION = "4.2.1.57"
DEFAULT_DEVICE_MODEL = "microsoft"
UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36 "
    "MicroMessenger/7.0.20.1781(0x6700143B) NetType/WIFI "
    "MiniProgramEnv/Windows WindowsWechat/WMPF WindowsWechat(0x63090a13) "
    "UnifiedPCWindowsWechat(0xf2542139) XWEB/26540"
)
BEIJING_TZ = dt.timezone(dt.timedelta(hours=8))
PAGE_ID = "ProxyPin"
HAR_PAGE_TITLE = "ProxyPin Har Export"
# 云开发 HTTP 网关 lynkApi 地址（需已在网关配置指向 lynkApi 云函数的路由）
DEFAULT_CLOUD_HTTP_URL = (
    "https://your-cloud-env-id.ap-shanghai.app.tcloudbase.com/lynkApi"
)
PRIVACY_POLICY_VERSION = "2026-12-24"
BIND_POLL_SECONDS = 3
STATE_FILENAME = ".lynk_bind_state.json"
CHUNK_SIZE = 4 * 1024 * 1024
CHUNK_OVERLAP = 64 * 1024
MAX_REGION_SIZE = 300 * 1024 * 1024

# 可选事件回调：GUI 模式注入后接收流程进度；命令行模式为 None，行为完全不变
EVENT_HOOK = None


def _emit(event: str, **data: Any) -> None:
    if EVENT_HOOK is None:
        return
    try:
        EVENT_HOOK(event, data)
    except Exception:
        pass

PROCESS_QUERY_INFORMATION = 0x0400
PROCESS_VM_READ = 0x0010
MEM_COMMIT = 0x1000
READABLE_PROTECT = {0x02, 0x04, 0x08, 0x20, 0x40, 0x80}
TH32CS_SNAPPROCESS = 0x00000002

kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
_JSON_DECODER = json.JSONDecoder()
# 账号 ID 字段形态：兼容普通 JSON 与被转义的 JSON 字符串（如 "data":"{\"distinct_id\":\"64…\"}"）
_UID_FIELD_RE = re.compile(
    rb'\\?"(?:id|userId|user_id|uid|accountId|login_id|distinct_id)\\?"\s*:\s*\\?"?(64\d{17})'
)
# 显式 deviceId 字段（兼容 JSON 转义形态），只接受 20 位数字设备指纹
_DEVICE_ID_FIELD_RE = re.compile(rb'\\?"deviceId\\?"\s*:\s*\\?"(\d{20})\\?"')


class MEMORY_BASIC_INFORMATION(ctypes.Structure):
    _fields_ = [
        ("BaseAddress", ctypes.c_void_p),
        ("AllocationBase", ctypes.c_void_p),
        ("AllocationProtect", w.DWORD),
        ("PartitionId", w.WORD),
        ("RegionSize", ctypes.c_size_t),
        ("State", w.DWORD),
        ("Protect", w.DWORD),
        ("Type", w.DWORD),
    ]


class PROCESSENTRY32W(ctypes.Structure):
    _fields_ = [
        ("dwSize", w.DWORD),
        ("cntUsage", w.DWORD),
        ("th32ProcessID", w.DWORD),
        ("th32DefaultHeapID", ctypes.c_size_t),
        ("th32ModuleID", w.DWORD),
        ("cntThreads", w.DWORD),
        ("th32ParentProcessID", w.DWORD),
        ("pcPriClassBase", w.LONG),
        ("dwFlags", w.DWORD),
        ("szExeFile", w.WCHAR * 260),
    ]


def app_dir() -> Path:
    """产物目录：单文件 exe 写到 exe 所在目录，源码运行写到脚本目录。"""
    if getattr(sys, "frozen", False):
        return Path(sys.executable).resolve().parent
    return Path(__file__).resolve().parent


def iter_processes() -> list[tuple[int, str]]:
    """枚举当前系统进程 (pid, exe_name)。"""
    snap = kernel32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
    if snap in (0, -1):
        return []
    result: list[tuple[int, str]] = []
    entry = PROCESSENTRY32W()
    entry.dwSize = ctypes.sizeof(PROCESSENTRY32W)
    try:
        ok = kernel32.Process32FirstW(snap, ctypes.byref(entry))
        while ok:
            result.append((int(entry.th32ProcessID), str(entry.szExeFile)))
            ok = kernel32.Process32NextW(snap, ctypes.byref(entry))
    finally:
        kernel32.CloseHandle(snap)
    return result


def iter_process_chunks(pid: int) -> Iterator[bytes]:
    """按 4MB 分块读取指定进程所有可读已提交内存（带 64KB 重叠）。"""
    handle = kernel32.OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, False, pid)
    if not handle:
        return
    mbi = MEMORY_BASIC_INFORMATION()
    addr = 0
    max_addr = 0x7FFFFFFFFFFF if ctypes.sizeof(ctypes.c_void_p) == 8 else 0x7FFFFFFF
    try:
        while addr < max_addr:
            got = kernel32.VirtualQueryEx(handle, ctypes.c_void_p(addr), ctypes.byref(mbi), ctypes.sizeof(mbi))
            if not got:
                break
            base = int(mbi.BaseAddress or 0)
            size = int(mbi.RegionSize)
            if (
                mbi.State == MEM_COMMIT
                and mbi.Protect in READABLE_PROTECT
                and 0 < size <= MAX_REGION_SIZE
            ):
                pos = 0
                while pos < size:
                    read_len = min(CHUNK_SIZE + CHUNK_OVERLAP, size - pos)
                    buf = ctypes.create_string_buffer(read_len)
                    nread = ctypes.c_size_t(0)
                    if kernel32.ReadProcessMemory(
                        handle,
                        ctypes.c_void_p(base + pos),
                        buf,
                        read_len,
                        ctypes.byref(nread),
                    ):
                        data = buf.raw[: nread.value]
                        if data:
                            yield data
                    pos += CHUNK_SIZE
            nxt = base + size
            if nxt <= addr:
                break
            addr = nxt
    finally:
        kernel32.CloseHandle(handle)


def iter_json_objects(text: str, anchor: str, back: int, forward: int) -> Iterator[dict[str, Any]]:
    """在文本里围绕 anchor 尝试解析所有包含它的 JSON 对象。"""
    pos = 0
    while True:
        idx = text.find(anchor, pos)
        if idx < 0:
            break
        pos = idx + 1
        lo = max(0, idx - back)
        hi = min(len(text), idx + forward)
        window = text[lo:hi]
        rel = idx - lo
        for start in range(0, rel + 1):
            if window[start] != "{":
                continue
            try:
                obj, _end = _JSON_DECODER.raw_decode(window, start)
            except Exception:
                continue
            if isinstance(obj, dict):
                yield obj


def iter_nested_objects(text: str, anchor: str, forward: int = 6000) -> Iterator[dict[str, Any]]:
    """解析键名 anchor（如 centerUserInfoDto）冒号后紧跟的 JSON 对象值。"""
    pos = 0
    while True:
        idx = text.find(anchor, pos)
        if idx < 0:
            break
        pos = idx + 1
        brace = text.find("{", idx + len(anchor), idx + len(anchor) + 24)
        if brace < 0:
            continue
        try:
            obj, _end = _JSON_DECODER.raw_decode(text, brace)
        except Exception:
            continue
        if isinstance(obj, dict):
            yield obj


def normalize_user_info(obj: dict[str, Any]) -> dict[str, Any] | None:
    """规整 centerUserInfoDto 里的账号字段；id/mobile/deviceId 全空返回 None。"""
    if not isinstance(obj, dict):
        return None
    uid = str(obj.get("id") or obj.get("userId") or "").strip()
    mobile = str(obj.get("mobile") or obj.get("phone") or obj.get("mobilePhone") or "").strip()
    device_id = str(obj.get("deviceId") or "").strip()
    display_name = str(obj.get("displayName") or obj.get("nickName") or "").strip()
    if len(mobile) > 20:
        mobile = ""
    if len(device_id) > 64:
        device_id = ""
    if len(uid) > 40:
        uid = ""
    if not uid and not mobile and not device_id:
        return None
    return {"id": uid, "mobile": mobile, "deviceId": device_id, "displayName": display_name}


def _user_info_weight(ui: dict[str, Any]) -> int:
    """字段完整度，用于同 key 去重时保留更完整的一份。"""
    return sum(1 for k in ("id", "mobile", "deviceId", "displayName") if ui.get(k))


def normalize_dto(dto: dict[str, Any]) -> dict[str, Any] | None:
    """规整 centerTokenDto 字段与顺序；字段不足返回 None。"""
    token = str(dto.get("token") or "")
    refresh = str(dto.get("refreshToken") or "")
    if not token or not refresh:
        return None
    device_id = str(dto.get("deviceId") or "").strip()
    if len(device_id) > 64:
        device_id = ""
    return {
        "token": token,
        "cepToken": str(dto.get("cepToken") or token),
        "svcToken": str(dto.get("svcToken") or token),
        "refreshToken": refresh,
        "deviceId": device_id,
        "refreshExpireAt": dto.get("refreshExpireAt"),
        "expireAt": dto.get("expireAt"),
    }


def _collect_nearby_device_hints(chunk: bytes, rt: str, user_hints: Counter,
                                field_hints: Counter, window_bytes: int = 16384) -> None:
    """在孤立令牌对象附近（同一内存区）提取 deviceId，仅作待云端验证候选，不直接拼配。"""
    needle = b'"refreshToken":"' + rt.encode("utf-8", "ignore") + b'"'
    pos = 0
    hits = 0
    while hits < 3:
        idx = chunk.find(needle, pos)
        if idx < 0:
            break
        pos = idx + 1
        hits += 1
        lo = max(0, idx - window_bytes)
        hi = min(len(chunk), idx + window_bytes)
        win = chunk[lo:hi]
        for m in _DEVICE_ID_FIELD_RE.findall(win):
            field_hints[m.decode()] += 1
        try:
            wtext = win.decode("utf-8", "ignore")
            for obj in iter_nested_objects(wtext, "centerUserInfoDto", forward=6000):
                did = str(obj.get("deviceId") or "").strip()
                if re.fullmatch(r"\d{20}", did):
                    user_hints[did] += 4
        except Exception:
            pass


def _expire_int(dto: dict[str, Any]) -> int:
    try:
        return int(dto.get("expireAt") or 0)
    except (TypeError, ValueError):
        return 0


@dataclass
class ScanResult:
    """一次全进程扫描聚合结果。"""

    tokens: dict[str, dict[str, Any]] = field(default_factory=dict)
    responses: dict[str, dict[str, Any]] = field(default_factory=dict)
    requests: dict[tuple[str, str, str], dict[str, Any]] = field(default_factory=dict)
    sec_infos: list[dict[str, Any]] = field(default_factory=list)
    device_ids: Counter = field(default_factory=Counter)
    account_ids: Counter = field(default_factory=Counter)
    mobiles: Counter = field(default_factory=Counter)
    # 与令牌块解耦的用户信息：独立出现的 centerUserInfoDto 对象、以及 "id":"64…" / "userId":"64…" 字段
    user_infos: dict[str, dict[str, Any]] = field(default_factory=dict)
    user_ids: Counter = field(default_factory=Counter)
    # 按 refreshToken 归集的邻近 deviceId 线索（仅作待云端验证候选，绝不直接拼配）
    token_user_hints: dict[str, Counter] = field(default_factory=dict)
    token_device_hints: dict[str, Counter] = field(default_factory=dict)
    scanned_pids: list[int] = field(default_factory=list)
    bytes_read: int = 0


def scan_pid(pid: int, out: ScanResult) -> None:
    """扫描单个进程内存，收集登录响应/令牌/请求体/安全头/账号数字串与解耦的用户信息。"""
    out.scanned_pids.append(pid)
    for chunk in iter_process_chunks(pid):
        out.bytes_read += len(chunk)
        has_resp = b"refreshToken" in chunk or b"centerTokenDto" in chunk
        has_req = b'"sessionKey":"' in chunk
        has_sec = b'"screenResolution":"' in chunk
        # 与令牌对象分开驻留的用户信息（登录响应被回收后仍可能留在内存里）
        has_user = (
            b"centerUserInfoDto" in chunk
            or b"login_id" in chunk
            or b"distinct_id" in chunk
            or b'"userId"' in chunk
            or b'"id":"64' in chunk
            or b'"id": "64' in chunk
            or b'"id":64' in chunk
        )
        if not (has_resp or has_req or has_sec or has_user):
            continue
        text = chunk.decode("utf-8", "ignore")

        if has_resp:
            # 完整登录响应：{"code":"success","data":{"centerTokenDto":...
            for obj in iter_json_objects(text, '"centerTokenDto"', back=800, forward=12000):
                data = obj.get("data")
                if not isinstance(data, dict):
                    continue
                dto_obj = data.get("centerTokenDto")
                if not isinstance(dto_obj, dict):
                    continue
                dto = normalize_dto(dto_obj)
                if not dto:
                    continue
                rt = dto["refreshToken"]
                if rt not in out.tokens or _expire_int(dto) >= _expire_int(out.tokens[rt]):
                    out.tokens[rt] = dto
                out.responses[rt] = obj
                # 完整登录响应附近同样收集 deviceId 线索（仅作待云端实测候选，不直接拼配首选 deviceId）
                _collect_nearby_device_hints(
                    chunk, rt,
                    out.token_user_hints.setdefault(rt, Counter()),
                    out.token_device_hints.setdefault(rt, Counter()),
                )

            # 单独的令牌对象：{"token":"...","cepToken":...}
            for obj in iter_json_objects(text, '"refreshToken":"', back=600, forward=400):
                if "data" in obj or "centerTokenDto" in obj:
                    continue
                dto = normalize_dto(obj)
                if not dto:
                    continue
                rt = dto["refreshToken"]
                if rt not in out.tokens or _expire_int(dto) > _expire_int(out.tokens[rt]):
                    out.tokens[rt] = dto
                if dto.get("deviceId"):
                    out.token_user_hints.setdefault(rt, Counter())[dto["deviceId"]] += 8
                _collect_nearby_device_hints(
                    chunk, rt,
                    out.token_user_hints.setdefault(rt, Counter()),
                    out.token_device_hints.setdefault(rt, Counter()),
                )

            for val in re.findall(rb"(?<!\d)(\d{20})(?!\d)", chunk):
                out.device_ids[val.decode()] += 1
            for val in re.findall(rb"(?<!\d)(64\d{17})(?!\d)", chunk):
                out.account_ids[val.decode()] += 1
            for val in re.findall(rb"(?<!\d)(1[3-9]\d{9})(?!\d)", chunk):
                out.mobiles[val.decode()] += 1

        if has_user:
            # 独立驻留的 centerUserInfoDto 对象（含 id / mobile / deviceId / displayName）
            for obj in iter_nested_objects(text, "centerUserInfoDto", forward=6000):
                ui = normalize_user_info(obj)
                if not ui:
                    continue
                key = ui["id"] or ("%s|%s|%s" % (ui["deviceId"], ui["mobile"], ui["displayName"]))
                old = out.user_infos.get(key)
                if old is None:
                    if len(out.user_infos) < 128:
                        out.user_infos[key] = ui
                elif _user_info_weight(ui) > _user_info_weight(old):
                    out.user_infos[key] = ui
            # 分散在普通对象/埋点事件里的账号 ID 字段：
            # "id":"64…" / "userId":"64…" / "login_id":"64…" / "distinct_id":"64…"（含 JSON 转义形态）
            for val in _UID_FIELD_RE.findall(chunk):
                out.user_ids[val.decode()] += 1
            for val in re.findall(rb"(?<!\d)(64\d{17})(?!\d)", chunk):
                out.account_ids[val.decode()] += 1
            for val in re.findall(rb"(?<!\d)(1[3-9]\d{9})(?!\d)", chunk):
                out.mobiles[val.decode()] += 1

        if has_req:
            for obj in iter_json_objects(text, '"sessionKey":"', back=200, forward=800):
                if not all(k in obj for k in ("sessionKey", "code", "deviceId", "appId")):
                    continue
                key = (str(obj.get("sessionKey")), str(obj.get("code")), str(obj.get("deviceId")))
                out.requests[key] = obj

        if has_sec:
            for obj in iter_json_objects(text, '"screenResolution":"', back=20, forward=3000):
                if "screenResolution" not in obj or "platform" not in obj:
                    continue
                if obj not in out.sec_infos and len(out.sec_infos) < 8:
                    out.sec_infos.append(obj)


def scan_wechat_memory() -> ScanResult:
    """优先扫描 WeChatAppEx.exe；没有任何令牌时再兜底扫描 Weixin/WeChat 主进程。"""
    procs = iter_processes()
    appex = [pid for pid, name in procs if name.lower() == "wechatappex.exe"]
    main_procs = [
        pid for pid, name in procs
        if name.lower() in ("weixin.exe", "wechat.exe") or name.lower().startswith("wechat")
    ]
    result = ScanResult()
    for pid in appex:
        scan_pid(pid, result)
        if result.tokens and result.requests and result.sec_infos and result.bytes_read > 2 * 1024 * 1024 * 1024:
            # 关键信息已齐时允许提前结束，避免无谓读完全部渲染进程
            pass
    if not result.tokens:
        for pid in main_procs:
            if pid in result.scanned_pids:
                continue
            scan_pid(pid, result)
            if result.tokens:
                break
    return result


def mask(value: str, keep: int = 6) -> str:
    """脱敏文本。"""
    s = str(value or "")
    if len(s) <= keep * 2:
        return s[:2] + "***" if s else "(空)"
    return s[:keep] + "..." + s[-4:]


def resolve_server_ip() -> str:
    """解析登录域名 IP（失败留空，不阻塞导出）。"""
    try:
        return socket.gethostbyname("lynkco-user-api.geely.com")
    except Exception:
        return ""


def build_user_info(
    account_id: str,
    device_id: str,
    mobile: str,
    device_model: str,
    display_name: str = "",
) -> dict[str, Any]:
    """按 111.har 的 centerUserInfoDto 字段顺序构造用户信息。"""
    return {
        "id": account_id,
        "account": None,
        "displayName": display_name,
        "avatarUrl": None,
        "identityUrl": None,
        "mobile": mobile,
        "email": None,
        "idCode": None,
        "status": 1,
        "createdAt": None,
        "updatedAt": None,
        "path": None,
        "brandCode": None,
        "channelCode": None,
        "channelName": None,
        "lastLoginAt": None,
        "loginIp": None,
        "firstLogin": None,
        "openId": None,
        "unionId": None,
        "deviceId": device_id,
        "hardwareDeviceId": None,
        "deviceType": None,
        "scopes": None,
        "moduleCode": None,
        "deviceModel": device_model,
        "tenantId": None,
        "eventId": None,
        "decision": None,
        "secureFlag": None,
        "biz": None,
    }


def build_response(
    dto: dict[str, Any],
    full_response: dict[str, Any] | None,
    account_id: str,
    device_id: str,
    mobile: str,
    device_model: str,
) -> dict[str, Any]:
    """优先使用内存里的完整响应；没有则用令牌对象重组同结构响应。"""
    if full_response:
        return full_response
    return {
        "code": "success",
        "data": {
            "centerTokenDto": dto,
            "centerUserInfoDto": build_user_info(account_id, device_id, mobile, device_model),
            "secureFlag": None,
            "decision": None,
            "eventId": None,
        },
        "message": "接口调用成功",
    }


def build_request_body(
    req: dict[str, Any] | None,
    device_id: str,
) -> dict[str, Any]:
    """按 111.har 的 mobile-login 请求体字段顺序组装（内存有则用真实值）。"""
    src = req or {}
    return {
        "sessionKey": str(src.get("sessionKey") or ""),
        "code": str(src.get("code") or ""),
        "deviceModel": str(src.get("deviceModel") or DEFAULT_DEVICE_MODEL),
        "deviceId": str(src.get("deviceId") or device_id or ""),
        "appId": str(src.get("appId") or DEFAULT_APP_ID),
        "version": str(src.get("version") or DEFAULT_VERSION),
        "bindConfirm": bool(src.get("bindConfirm", False)),
    }


def build_security_info(
    candidates: list[dict[str, Any]],
    device_model: str,
) -> tuple[str, bool]:
    """取内存里的 sweet_security_info；没有则按同字段模板兜底。"""
    best = None
    for obj in candidates:
        if obj.get("platform") and obj.get("miniProgramAppId") and obj.get("deviceToken"):
            best = obj
            break
    if best is None and candidates:
        best = candidates[0]
    if best is not None:
        return json.dumps(best, ensure_ascii=False, separators=(",", ":")), True
    fallback = {
        "screenResolution": "414 * 780",
        "appVersion": "3.4.16",
        "platform": "miniProgram",
        "ua": "",
        "deviceToken": "",
        "brand": DEFAULT_DEVICE_MODEL,
        "model": device_model,
        "os": "windows",
        "osVersion": "11",
        "miniPlatformType": "weixin",
        "miniPlatformVersion": "3.18.3",
        "enableDebug": False,
        "miniProgramAppId": DEFAULT_APP_ID,
        "networkType": "wifi",
    }
    return json.dumps(fallback, ensure_ascii=False, separators=(",", ":")), False


def random_sig() -> str:
    """生成与 X-Ca-Signature 形态一致的 44 字符 Base64 签名占位。"""
    return base64.b64encode(os.urandom(32)).decode("ascii")


def build_har(
    response_obj: dict[str, Any],
    request_body: dict[str, Any],
    security_info: str,
    device_model: str,
    server_ip: str,
) -> dict[str, Any]:
    """按 111.har（ProxyPin 1.2 导出）的字段顺序和类型构造完整 HAR。"""
    now = dt.datetime.now(dt.timezone.utc)
    started = now.strftime("%Y-%m-%dT%H:%M:%S.%fZ")
    wait_ms = random.randint(180, 680)
    req_ts_ms = int(now.timestamp() * 1000)

    req_text = json.dumps(request_body, ensure_ascii=False, separators=(",", ":"))
    req_bytes = req_text.encode("utf-8")
    resp_text = json.dumps(response_obj, ensure_ascii=False, separators=(",", ":"))
    resp_bytes = resp_text.encode("utf-8")

    nonce = str(uuid.uuid4())
    request_headers = [
        {"name": "Host", "value": "lynkco-user-api.geely.com"},
        {"name": "Connection", "value": "keep-alive"},
        {"name": "Content-Length", "value": str(len(req_bytes))},
        {"name": "X-Ca-Signature-Headers", "value": "X-Ca-Key,X-Ca-Timestamp,X-Ca-Nonce,X-Ca-Signature-Method"},
        {"name": "sweet_security_info", "value": security_info},
        {"name": "X-Ca-Key", "value": "204644386"},
        {"name": "xweb_xhr", "value": "1"},
        {"name": "X-Ca-Nonce", "value": nonce},
        {"name": "X-Ca-Timestamp", "value": str(req_ts_ms)},
        {"name": "X-Ca-Signature-Method", "value": "HmacSHA256"},
        {"name": "X-Ca-Signature", "value": random_sig()},
        {"name": "User-Agent", "value": UA},
        {"name": "Accept", "value": "*/*"},
        {"name": "Content-Type", "value": "application/json"},
        {"name": "Sec-Fetch-Site", "value": "cross-site"},
        {"name": "Sec-Fetch-Mode", "value": "cors"},
        {"name": "Sec-Fetch-Dest", "value": "empty"},
        {"name": "Referer", "value": f"https://servicewechat.com/{DEFAULT_APP_ID}/197/page-frame.html"},
        {"name": "Accept-Encoding", "value": "gzip, deflate, br"},
        {"name": "Accept-Language", "value": "zh-CN,zh;q=0.9"},
    ]
    response_headers = [
        {"name": "eagleeye-traceid", "value": uuid.uuid4().hex},
        {"name": "content-type", "value": "application/json;charset=UTF-8"},
        {"name": "date", "value": email.utils.formatdate(usegmt=True)},
        {"name": "req-cost-time", "value": str(max(1, wait_ms - 2))},
        {"name": "req-arrive-time", "value": str(req_ts_ms)},
        {"name": "resp-start-time", "value": str(req_ts_ms + max(1, wait_ms - 2))},
        {"name": "x-envoy-upstream-service-time", "value": str(max(1, wait_ms - 4))},
        {"name": "set-cookie", "value": f"acw_tc={uuid.uuid4().hex}0000000000000000;path=/;HttpOnly;Max-Age=1800"},
        {"name": "server", "value": "istio-envoy"},
        {"name": "x-request-id", "value": str(uuid.uuid4())},
        {"name": "Content-Length", "value": str(len(resp_bytes))},
    ]

    entry = {
        "startedDateTime": started,
        "time": wait_ms,
        "pageref": PAGE_ID,
        "_id": "".join(random.choice("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789") for _ in range(16)),
        "_app": None,
        "request": {
            "method": "POST",
            "url": LOGIN_URL,
            "httpVersion": "HTTP/1.1",
            "cookies": [],
            "headers": request_headers,
            "queryString": [],
            "postData": {"mimeType": "application/json", "text": req_text},
            "headersSize": -1,
            "bodySize": len(req_bytes),
        },
        "cache": {},
        "timings": {"send": 0, "wait": wait_ms, "receive": 0},
        "serverIPAddress": server_ip,
        "response": {
            "_responseAvailable": True,
            "_originalContentEncoding": None,
            "status": 200,
            "statusText": "OK",
            "httpVersion": "HTTP/1.1",
            "cookies": [],
            "headers": response_headers,
            "content": {
                "size": len(resp_bytes),
                "mimeType": "application/json",
                "text": resp_text,
            },
            "redirectURL": "",
            "headersSize": -1,
            "bodySize": len(resp_bytes),
        },
    }
    return {
        "log": {
            "version": "1.2",
            "creator": {"name": "ProxyPin", "version": "1.4.1"},
            "pages": [
                {
                    "title": HAR_PAGE_TITLE,
                    "id": PAGE_ID,
                    "startedDateTime": started,
                    "pageTimings": {"onContentLoad": -1, "onLoad": -1},
                }
            ],
            "entries": [entry],
        }
    }


def select_session(scan: ScanResult) -> tuple[dict[str, Any], dict[str, Any] | None] | None:
    """按 expireAt 取最新的令牌对象，并返回其完整响应（若有）。"""
    if not scan.tokens:
        return None
    rt, dto = max(scan.tokens.items(), key=lambda kv: _expire_int(kv[1]))
    return dto, scan.responses.get(rt)


def pick_request(scan: ScanResult, device_id: str) -> dict[str, Any] | None:
    """优先选择 deviceId 匹配的请求体。"""
    if not scan.requests:
        return None
    for req in scan.requests.values():
        if device_id and str(req.get("deviceId")) == device_id:
            return req
    return next(iter(scan.requests.values()))


def format_expire(ts: Any) -> str:
    """毫秒时间戳格式化为北京时间。"""
    try:
        ms = int(ts)
    except (TypeError, ValueError):
        return "?"
    if ms <= 0:
        return "?"
    return dt.datetime.fromtimestamp(ms / 1000, BEIJING_TZ).strftime("%Y-%m-%d %H:%M:%S")


@dataclass
class SessionInfo:
    """从内存恢复的一条完整登录会话，供 HAR 导出与联动绑定共用。"""

    dto: dict[str, Any]
    full_resp: dict[str, Any] | None
    account_id: str
    device_id: str
    mobile: str
    display_name: str
    device_model: str
    req: dict[str, Any] | None
    security_info: str
    sec_from_memory: bool
    scan: ScanResult
    confidence: bool = True
    device_id_candidates: list[str] = field(default_factory=list)

    @property
    def refresh_token(self) -> str:
        return str(self.dto["refreshToken"])


def _device_id_candidates(scan: ScanResult, dto: dict[str, Any], rt: str) -> list[str]:
    """按证据强度排序的待验证 deviceId 列表：同令牌线索 > 结构化用户信息 > 请求体 > 频次。"""
    out: list[str] = []

    def add(value: Any) -> None:
        s = str(value or "").strip()
        if re.fullmatch(r"\d{20}", s) and s not in out and len(out) < 6:
            out.append(s)

    add(dto.get("deviceId"))
    # 与本令牌同会话邻近的证据强度最高（登录响应/登录请求体），其次解耦的结构化用户信息
    user_hints = scan.token_user_hints.get(rt)
    if user_hints:
        for did, _cnt in user_hints.most_common(6):
            add(did)
    field_hints = scan.token_device_hints.get(rt)
    if field_hints:
        for did, _cnt in field_hints.most_common(6):
            add(did)
    for ui in sorted(scan.user_infos.values(), key=_user_info_weight, reverse=True):
        add(ui.get("deviceId"))
    for req in scan.requests.values():
        add(req.get("deviceId"))
    for did, _cnt in scan.device_ids.most_common(4):
        add(did)
    return out


def _score_user_info(ui: dict[str, Any], scan: ScanResult, req_device_ids: set[str]) -> tuple[int, int, str]:
    """给内存里独立出现的 centerUserInfoDto 打分，用于关联到选中的令牌对象。"""
    score = 0
    uid = str(ui.get("id") or "")
    mobile = str(ui.get("mobile") or "")
    device_id = str(ui.get("deviceId") or "")
    if uid:
        if re.fullmatch(r"64\d{17}", uid):
            score += 2
        score += min(6, int(scan.user_ids.get(uid, 0))) * 2
        score += min(6, int(scan.account_ids.get(uid, 0)))
    if mobile:
        score += min(6, int(scan.mobiles.get(mobile, 0))) * 2
    if device_id:
        if device_id in req_device_ids:
            score += 8
        score += min(6, int(scan.device_ids.get(device_id, 0)))
    if ui.get("displayName"):
        score += 1
    return score, int(scan.account_ids.get(uid, 0)), uid


def collect_sessions(scan: ScanResult) -> list[SessionInfo]:
    """收集最多 8 组候选会话。

    配对原则：只信任同一完整登录响应里的 centerTokenDto + centerUserInfoDto，
    绝不把按内存频次猜出的 deviceId / mobile 拼到另一份 token 上（会导致云端续期失败）。
    找不到完整响应时，独立令牌对象也作为候选上传，但账号/设备字段留空交云端探测补全。
    """
    sessions: list[SessionInfo] = []
    used_rt: set[str] = set()
    # 1) 高置信：完整登录响应内 token 与用户信息天然配套
    ordered = sorted(
        scan.responses.items(),
        key=lambda kv: _expire_int((kv[1].get("data") or {}).get("centerTokenDto") or {}),
        reverse=True,
    )
    for rt, resp in ordered:
        if rt in used_rt:
            continue
        data = resp.get("data") if isinstance(resp, dict) else None
        if not isinstance(data, dict):
            continue
        dto = normalize_dto(data.get("centerTokenDto") or {})
        if not dto or dto["refreshToken"] != rt:
            continue
        ui = normalize_user_info(data.get("centerUserInfoDto") or {}) or {}
        device_id = str(ui.get("deviceId") or "").strip()
        mobile = str(ui.get("mobile") or "").strip()
        account_id = str(ui.get("id") or "").strip()
        display_name = str(ui.get("displayName") or "").strip()
        req = pick_request(scan, device_id)
        device_model = str(ui.get("deviceModel") or (req or {}).get("deviceModel") or DEFAULT_DEVICE_MODEL)
        security_info, sec_from_memory = build_security_info(scan.sec_infos, device_model)
        sessions.append(SessionInfo(
            dto=dto, full_resp=resp, account_id=account_id, device_id=device_id,
            mobile=mobile, display_name=display_name, device_model=device_model,
            req=req, security_info=security_info, sec_from_memory=sec_from_memory,
            scan=scan, confidence=True,
            device_id_candidates=_device_id_candidates(scan, dto, rt),
        ))
        used_rt.add(rt)
        if len(sessions) >= 8:
            return sessions
    # 2) 低置信：独立令牌对象。deviceId 仅取令牌自身结构字段，其余作为待验证候选交给云端实测，
    #    绝不把按频次猜出的 deviceId 直接当成配套字段，避免跨会话错配导致续期失败。
    for rt, dto in sorted(scan.tokens.items(), key=lambda kv: _expire_int(kv[1]), reverse=True):
        if rt in used_rt:
            continue
        own_device_id = dto.get("deviceId") or ""
        if not re.fullmatch(r"\d{20}", own_device_id):
            own_device_id = ""
        req = pick_request(scan, own_device_id)
        security_info, sec_from_memory = build_security_info(scan.sec_infos, DEFAULT_DEVICE_MODEL)
        sessions.append(SessionInfo(
            dto=dto, full_resp=None, account_id="", device_id=own_device_id,
            mobile="", display_name="", device_model=DEFAULT_DEVICE_MODEL,
            req=req, security_info=security_info, sec_from_memory=sec_from_memory,
            scan=scan, confidence=False,
            device_id_candidates=_device_id_candidates(scan, dto, rt),
        ))
        used_rt.add(rt)
        if len(sessions) >= 8:
            break
    return sessions


def collect_session(scan: ScanResult) -> SessionInfo | None:
    """HAR 导出用：取最新一组会话（优先完整响应配套信息）。"""
    sessions = collect_sessions(scan)
    return sessions[0] if sessions else None


def stable_device_id() -> str:
    """按本机硬件信息稳定生成设备标识，不随进程重启变化。"""
    seed = "%s|%s" % (uuid.getnode(), platform.node())
    return "pc_" + hashlib.sha256(seed.encode("utf-8")).hexdigest()[:16]


def _system_dns_fast(host: str, wait: float = 1.2) -> list[str]:
    """快速探测系统 DNS：正常网络几十毫秒返回，异常网络最多等 wait 秒。"""
    box: dict[str, Any] = {}

    def _run() -> None:
        try:
            box["ips"] = sorted({ai[4][0] for ai in
                                 socket.getaddrinfo(host, None, socket.AF_INET)})
        except Exception as e:
            box["err"] = str(e)

    th = threading.Thread(target=_run, daemon=True)
    th.start()
    th.join(wait)
    return box.get("ips", [])


def _doh_resolve(host: str, timeout: int = 6) -> list[str]:
    """系统 DNS 解析不了云网关时，通过公共 DoH（IP 直连）获取 A 记录。"""
    # 仅向公共 DNS 查询域名本身，不携带任何凭据；不走系统代理
    ctx = ssl._create_unverified_context()
    opener = urllib.request.build_opener(
        urllib.request.ProxyHandler({}), urllib.request.HTTPSHandler(context=ctx)
    )
    for doh_ip in ("223.5.5.5", "119.29.29.29"):
        try:
            url = "https://%s/resolve?name=%s&type=A" % (doh_ip, urllib.parse.quote(host))
            req = urllib.request.Request(url, headers={"Accept": "application/dns-json"})
            with opener.open(req, timeout=timeout) as resp:
                obj = json.loads(resp.read().decode("utf-8", "ignore"))
            ips = [a.get("data") for a in obj.get("Answer", [])
                   if a.get("type") == 1 and a.get("data")]
            if ips:
                return ips
        except Exception:
            continue
    return []


def _post_via_ip(parsed: urllib.parse.ParseResult, data: bytes, headers: dict[str, str],
                 ip: str, timeout: int) -> str:
    """用已解析 IP 建连，同时保持真实域名的 Host 头、SNI 与证书严格校验。"""
    host = parsed.hostname or ""
    port = parsed.port or (443 if parsed.scheme == "https" else 80)
    ctx = ssl.create_default_context()
    conn = http.client.HTTPSConnection(host, port, timeout=timeout, context=ctx)
    try:
        conn.sock = ctx.wrap_socket(
            socket.create_connection((ip, port), timeout=timeout),
            server_hostname=host,
        )
        path = parsed.path or "/"
        if parsed.query:
            path += "?" + parsed.query
        conn.request("POST", path, body=data, headers=headers)
        return conn.getresponse().read().decode("utf-8", "ignore")
    finally:
        conn.close()


def call_cloud(url: str, payload: dict[str, Any], timeout: int = 20) -> dict[str, Any]:
    """POST 调用云函数 HTTP 访问服务，兼容 {statusCode, body} 与直接返回对象。

    系统 DNS 无法解析云网关域名时，自动改用公共 DoH 解析 + IP+SNI 直连兜底。
    """
    data = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    headers = {"Content-Type": "application/json; charset=utf-8", "User-Agent": "LynkMPHar/1.0"}
    parsed = urllib.parse.urlparse(url)
    host = parsed.hostname or ""
    raw = ""
    # 不走系统代理：避免本机抓包代理拦截凭据或导致 127.0.0.1 联调失败
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    if host and parsed.scheme == "https" and not _system_dns_fast(host):
        # 系统 DNS 无法解析云网关（如 Errno 11001）：公共 DoH 解析 + IP+SNI 直连
        ips = _doh_resolve(host, timeout=min(timeout, 6))
        if not ips:
            return {"ok": False, "code": "CLOUD_NETWORK_ERROR",
                    "msg": "无法解析云网关域名 %s（系统 DNS 与公共 DNS 均失败）" % host}
        last_err: Exception | None = None
        for ip in ips:
            try:
                raw = _post_via_ip(parsed, data, headers, ip, timeout)
                last_err = None
                break
            except Exception as sub:
                last_err = sub
        if last_err is not None:
            return {"ok": False, "code": "CLOUD_NETWORK_ERROR",
                    "msg": "云网关直连失败：%s" % last_err}
    else:
        req = urllib.request.Request(url, data=data, headers=headers, method="POST")
        try:
            with opener.open(req, timeout=timeout) as resp:
                raw = resp.read().decode("utf-8", "ignore")
        except urllib.error.HTTPError as e:
            raw = e.read().decode("utf-8", "ignore")
        except Exception as e:
            return {"ok": False, "code": "CLOUD_NETWORK_ERROR", "msg": str(e)}
    try:
        obj = json.loads(raw)
    except Exception:
        return {"ok": False, "code": "CLOUD_BAD_RESPONSE", "msg": "云端返回不是 JSON：" + raw[:160]}
    if isinstance(obj, dict) and "body" in obj and "statusCode" in obj:
        try:
            obj = json.loads(obj["body"]) if isinstance(obj["body"], str) else obj["body"]
        except Exception:
            return {"ok": False, "code": "CLOUD_BAD_RESPONSE", "msg": "云端响应 body 解析失败"}
    return obj if isinstance(obj, dict) else {"ok": False, "code": "CLOUD_BAD_RESPONSE", "msg": "云端响应格式异常"}


def _credential_item(sess: SessionInfo) -> dict[str, Any]:
    """单组凭据字段：token 与 deviceId/refreshToken 严格来自同一会话。"""
    return {
        "token": sess.dto["token"],
        "refreshToken": sess.refresh_token,
        "deviceId": sess.device_id,
        "deviceIdCandidates": list(sess.device_id_candidates),
        "userId": sess.account_id,
        "mobile": sess.mobile,
        "displayName": sess.display_name,
        "expireAt": int(sess.dto.get("expireAt") or 0),
        "refreshExpireAt": int(sess.dto.get("refreshExpireAt") or 0),
    }


def build_credential(sess: SessionInfo) -> dict[str, Any]:
    """仅提取绑定所需的脱敏凭据字段，不传输整份 HAR/安全头/请求体。"""
    return dict(_credential_item(sess), source="miniprogram-har")


def build_credentials(sessions: list[SessionInfo]) -> dict[str, Any]:
    """多候选凭据：顶层给最新一组，candidates 携带每组各自配套的续期参数。"""
    if not sessions:
        return {"source": "miniprogram-har", "candidates": []}
    top = dict(_credential_item(sessions[0]))
    top["source"] = "miniprogram-har"
    top["candidates"] = [_credential_item(s) for s in sessions[:8]]
    return top


def save_bind_state(data: dict[str, Any]) -> None:
    """记录不含明文凭据的绑定结果，便于排查。"""
    try:
        (app_dir() / STATE_FILENAME).write_text(
            json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8"
        )
    except Exception:
        pass


def write_har(sess: SessionInfo, out_path: Path) -> None:
    req_body = build_request_body(sess.req, sess.device_id)
    response_obj = build_response(
        sess.dto, sess.full_resp, sess.account_id, sess.device_id, sess.mobile, sess.device_model
    )
    har = build_har(response_obj, req_body, sess.security_info, sess.device_model, resolve_server_ip())
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(har, ensure_ascii=False, indent=2), encoding="utf-8")


def run_export(out_path: Path, sess: SessionInfo) -> int:
    """使用已恢复会话写出 HAR；返回进程退出码。"""
    dto = sess.dto
    print("[2/3] 组装 ProxyPin 同结构 HAR ...")
    print(f"  会话来源: {'完整登录响应' if sess.full_resp else '令牌对象重组'}")
    print(f"  请求体  : {'内存命中' if sess.req else '未命中（使用占位值）'}")
    print(f"  安全头  : {'内存命中' if sess.sec_from_memory else '未命中（使用模板）'}")
    print(f"  账号    : {sess.display_name or '(未知)'} | id={mask(sess.account_id, 4)} | deviceId={mask(sess.device_id, 5)}")
    print(f"  token   : {mask(dto['token'])} | refreshToken: {mask(sess.refresh_token)} | 到期: {format_expire(dto.get('expireAt'))}")
    write_har(sess, out_path)
    print("[3/3] 导出完成")
    print(f"  HAR 文件: {out_path}")
    print(f"  大小    : {out_path.stat().st_size} bytes")
    return 0


def run_bind(args: argparse.Namespace, sess: SessionInfo) -> int:
    """联动小程序绑定：生成绑定码 → 等待小程序确认 → 自动上传凭据按 OpenID 落库。"""
    cloud_url = (args.cloud_url or os.environ.get("LYNK_CLOUD_HTTP_URL") or DEFAULT_CLOUD_HTTP_URL).strip()
    device_key = (args.device_key or os.environ.get("LYNK_BIND_DEVICE_KEY") or "").strip()
    device_id = (args.device_id or os.environ.get("LYNK_BIND_DEVICE_ID") or stable_device_id()).strip()
    device_name = (args.device_name or platform.node() or "电脑软件").strip()[:80]
    sessions = collect_sessions(sess.scan) or [sess]
    credential = build_credentials(sessions)
    _emit("bind-prepare", cloudUrl=cloud_url, deviceId=device_id, deviceName=device_name,
          displayName=sess.display_name or "", accountMask=mask(sess.account_id, 4),
          tokenExpire=format_expire(sess.dto.get("expireAt")),
          candidates=len(credential.get("candidates") or []),
          deviceMask=mask(sess.device_id, 5),
          deviceHints=len(sess.device_id_candidates))
    print("[2/3] 准备联动绑定 ...")
    print(f"  云端接口: {cloud_url}")
    print(f"  设备标识: {device_id} | 设备名称: {device_name}")
    print(f"  账号    : {sess.display_name or '(未知)'} | id={mask(sess.account_id, 4)} | token到期: {format_expire(sess.dto.get('expireAt'))}")
    print(f"  配套候选: {len(credential.get('candidates') or [])} 组 | 首选 deviceId={mask(sess.device_id, 5)}"
          f" | 待验证设备指纹 {len(sess.device_id_candidates)} 个")
    # 本地内存未直接恢复 userId 时不提前中止：云端会用上传的 token/refreshToken 探测
    # /auth/user/info 取真实账号 ID 补全；只有云端探测也拿不到时才返回 NO_LYNK_USER_ID。
    if not sess.account_id:
        print("  [提示] 内存中未直接恢复账号 ID，将由云端用登录凭据探测补全。")
        _emit("bind-note", msg="内存中未直接恢复账号 ID，将由云端用登录凭据探测补全")
    print("  桌面端隐私说明：本工具仅在本机读取当前微信小程序的登录态，仅向云端发送领克凭据")
    print("  用于绑定到当前微信身份；电脑端同意仅作审计，不能替代小程序内单独同意。")
    if not args.agree_desktop:
        try:
            ans = input("  是否同意并继续？[y/N] ").strip().lower()
        except (EOFError, KeyboardInterrupt):
            print("已取消绑定。")
            return 0
        if ans not in ("y", "yes"):
            print("已取消绑定。")
            return 0
    base: dict[str, Any] = {"deviceId": device_id, "deviceName": device_name}
    if device_key:
        base["deviceKey"] = device_key
    consent = {
        "policyVersion": PRIVACY_POLICY_VERSION,
        "agreedAt": int(time.time() * 1000),
        "source": "desktop"
    }
    r = call_cloud(cloud_url, dict(base, action="createBindCode", desktopConsent=consent))
    if not r.get("ok"):
        msg = "%s (%s)" % (r.get("msg") or "未知错误", r.get("code") or "-")
        _emit("bind-fail", code=r.get("code") or "CREATE_CODE_FAIL", msg=msg)
        print("[X] 生成绑定码失败：%s" % msg)
        return 5
    info = r.get("data") or {}
    code = str(info.get("code") or "")
    expires_at = int(info.get("expiresAt") or 0)
    if len(code) != 8:
        _emit("bind-fail", code="BAD_BIND_CODE", msg="云端返回的绑定码格式异常，请稍后重试。")
        print("[X] 云端返回的绑定码格式异常，请稍后重试。")
        return 5
    _emit("code-ready", code=code, expiresAt=expires_at, deviceId=device_id,
          deviceName=device_name, pollSeconds=BIND_POLL_SECONDS)
    print(f"  绑定码  : {code}")
    print(f"  有效期至: {format_expire(expires_at)}（15 分钟，一次性）")
    print("  请在手机微信打开助手小程序 →「电脑设备同步绑定」，输入该 8 位绑定码并同意隐私说明。")
    print(f"  本工具每 {BIND_POLL_SECONDS} 秒自动检测，确认后自动上传凭据，无需手工导入 HAR。")
    submit = dict(base, action="submitBoundCredential", code=code, credential=credential)
    deadline = time.time() + max(0, int(args.bind_timeout))
    waiting_emitted = False
    last_rescan = 0.0
    rescan_count = 0
    rescan_notice = False
    while time.time() < deadline:
        if expires_at and time.time() * 1000 > expires_at:
            _emit("bind-fail", code="BIND_CODE_EXPIRED", msg="绑定码已过期，请重新生成新的绑定码。")
            print("[X] 绑定码已过期，请重新运行本工具生成新绑定码。")
            return 4
        r = call_cloud(cloud_url, submit)
        if r.get("ok"):
            d = r.get("data") or {}
            save_bind_state({
                "bound": True,
                "codeMask": code[:2] + "****" + code[-2:],
                "deviceId": device_id,
                "deviceName": device_name,
                "accountHash": d.get("accountHash") or "",
                "mobileMask": mask(credential.get("mobile", ""), 3),
                "boundAt": int(time.time() * 1000),
                "cloudUrl": cloud_url
            })
            _emit("bind-success", accountHash=d.get("accountHash") or "", deviceName=device_name,
                  codeMask=code[:2] + "****" + code[-2:])
            print("[3/3] 绑定成功！")
            print("    领克账号哈希：%s | 绑定设备：%s" % (d.get("accountHash") or "-", device_name))
            print("    凭据已按当前微信身份落库，定时任务将按该身份执行。")
            return 0
        err = str(r.get("code") or "")
        if err == "TOKEN_INVALID":
            # 自我轮回检测：凭据探测失败时重扫电脑微信内存，刷新配套候选并用同一绑定码继续重试
            msg = "%s (%s)" % (r.get("msg") or "凭据无效", err)
            if time.time() - last_rescan >= 15:
                last_rescan = time.time()
                rescan_count += 1
                _emit("bind-rescan", attempt=rescan_count, msg=msg)
                print("    凭据未通过探测，重扫内存刷新候选（第 %d 次）…" % rescan_count)
                try:
                    new_scan = scan_wechat_memory()
                    new_sessions = collect_sessions(new_scan)
                    new_cred = build_credentials(new_sessions)
                    sig_old = [(c.get("token"), c.get("deviceId"), tuple(c.get("deviceIdCandidates") or []))
                               for c in (credential.get("candidates") or [])]
                    sig_new = [(c.get("token"), c.get("deviceId"), tuple(c.get("deviceIdCandidates") or []))
                               for c in (new_cred.get("candidates") or [])]
                    if new_sessions and sig_new != sig_old:
                        credential = new_cred
                        submit["credential"] = credential
                        print("    已刷新 %d 组候选，首选到期: %s | deviceId=%s" % (
                            len(new_sessions), format_expire(new_sessions[0].dto.get("expireAt")),
                            mask(new_sessions[0].device_id, 5)))
                    elif not rescan_notice:
                        rescan_notice = True
                        print("    内存登录态未变化，请在电脑微信重新打开「领克汽车」小程序并登录；绑定码有效期间会持续自动检测。")
                except Exception as e:
                    print("    重扫内存异常：%s" % e)
            time.sleep(BIND_POLL_SECONDS)
            continue
        if err == "BIND_CODE_NOT_CLAIMED":
            if not waiting_emitted:
                waiting_emitted = True
                _emit("bind-waiting", pollSeconds=BIND_POLL_SECONDS)
            print("    等待小程序确认中…")
            time.sleep(BIND_POLL_SECONDS)
            continue
        msg = "%s (%s)" % (r.get("msg") or "未知错误", err or "-")
        _emit("bind-fail", code=err or "BIND_REJECTED", msg=msg)
        print("[X] 云端拒绝绑定：%s" % msg)
        return 5
    _emit("bind-fail", code="BIND_TIMEOUT", msg="等待小程序确认超时，请重新生成绑定码。")
    print("[X] 等待小程序确认超时，请重新运行本工具。")
    return 4


def main(argv: list[str] | None = None) -> int:
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    parser = argparse.ArgumentParser(
        description="扫描电脑微信领克小程序内存，导出与 111.har 同结构的 ProxyPin HAR，或联动绑定当前微信身份",
    )
    parser.add_argument("--out", default="", help="输出 HAR 路径（默认：exe 同目录 lynk_mp_memory.har；--bind 时仅在显式指定时额外导出）")
    parser.add_argument("--wait", type=int, default=0, help="未扫到登录态时最多重试等待 N 秒")
    parser.add_argument("--no-pause", action="store_true", help="结束后不等待回车（自动化调用）")
    parser.add_argument("--bind", action="store_true", help="联动绑定模式：生成绑定码并自动上传凭据到小程序当前微信身份")
    parser.add_argument("--cloud-url", default="", help="云函数 HTTP 访问地址（默认 LYNK_CLOUD_HTTP_URL 或内置地址）")
    parser.add_argument("--device-key", default="", help="电脑设备访问密钥（默认 LYNK_BIND_DEVICE_KEY）")
    parser.add_argument("--device-id", default="", help="设备标识（默认按本机硬件稳定生成）")
    parser.add_argument("--device-name", default="", help="设备名称（默认计算机名）")
    parser.add_argument("--bind-timeout", type=int, default=900, help="等待小程序确认绑定码的秒数（默认 900）")
    parser.add_argument("--agree-desktop", action="store_true", help="桌面端隐私提示直接同意（自动化调用）")
    args = parser.parse_args(argv)

    default_out = app_dir() / "lynk_mp_memory.har"
    out_path = Path(args.out).expanduser() if args.out else default_out
    deadline = time.time() + max(0, args.wait)
    while True:
        t0 = time.time()
        _emit("scan-start")
        print("[1/3] 扫描微信小程序内存（WeChatAppEx.exe）...")
        scan = scan_wechat_memory()
        elapsed = time.time() - t0
        scan_info = {
            "processes": len(scan.scanned_pids),
            "mb": round(scan.bytes_read / 1024 / 1024),
            "elapsed": round(elapsed, 1),
            "tokens": len(scan.tokens),
            "requests": len(scan.requests),
            "secInfos": len(scan.sec_infos),
            "responses": len(scan.responses),
            "userInfos": len(scan.user_infos),
            "userIds": len(scan.user_ids)
        }
        _emit("scan-done", **scan_info)
        print(
            f"  扫描进程 {len(scan.scanned_pids)} 个，读取 {scan.bytes_read / 1024 / 1024:.0f} MB，"
            f"耗时 {elapsed:.1f}s；令牌对象 {len(scan.tokens)} 个，请求体 {len(scan.requests)} 个，"
            f"安全头 {len(scan.sec_infos)} 个，完整响应 {len(scan.responses)} 个，"
            f"用户信息 {len(scan.user_infos)} 个，账号 ID 字段 {len(scan.user_ids)} 个"
        )
        sess = collect_session(scan)
        if sess:
            _emit("session-found", displayName=sess.display_name or "",
                  accountMask=mask(sess.account_id, 4), deviceMask=mask(sess.device_id, 5),
                  tokenExpire=format_expire(sess.dto.get("expireAt")),
                  refreshExpire=format_expire(sess.dto.get("refreshExpireAt")))
            break
        _emit("session-missing")
        print("[X] 未在微信内存中找到领克小程序登录令牌。")
        if time.time() >= deadline:
            print("    请先在电脑微信打开「领克汽车」小程序并完成登录，保持小程序不要退出后重试。")
            return 3
        remain = int(deadline - time.time())
        print(f"    未命中，2 秒后重试（剩余 {remain} 秒）...")
        time.sleep(2)
    if args.bind:
        if args.out:
            write_har(sess, out_path)
            _emit("har-ready", path=str(out_path), size=out_path.stat().st_size)
            print(f"  同步导出 HAR: {out_path} ({out_path.stat().st_size} bytes)")
        return run_bind(args, sess)
    rc = run_export(out_path, sess)
    _emit("har-ready", path=str(out_path), size=out_path.stat().st_size if out_path.exists() else 0)
    return rc


if __name__ == "__main__":
    _rc = main()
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
