# -*- coding: utf-8 -*-
"""LynkMPHar 图形界面：按 Ly-ZR 助手小程序的设计系统制作桌面绑定窗口。

本模块只在「图形界面模式」下使用；不加参数双击 exe 时启动本地 HTTP 服务，
用系统浏览器独立窗口呈现与小程序一致深墨蓝卡片 UI，后台线程调用 lynk_mp_har
的现有扫描/绑定逻辑。命令行模式（--har / --cli / --no-pause）完全不受影响。
"""
from __future__ import annotations

import json
import os
import secrets
import subprocess
import sys
import threading
import time
import urllib.parse
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import lynk_mp_har as core

BIND_DEVICE_KEY = ""

LOCK = threading.RLock()
STATE: dict[str, Any] = {
    "phase": "idle",
    "busy": False,
    "code": "",
    "expiresAt": 0,
    "deviceId": "",
    "deviceName": "",
    "accountHash": "",
    "deviceTail": "",
    "boundAtText": "",
    "scan": {},
    "session": {},
    "logs": [],
    "errorCode": "",
    "message": "点击「开始绑定」生成 8 位绑定码，随后在手机小程序中确认。",
    "updatedAt": int(time.time() * 1000),
}
LAST_SEEN = [time.time()]
SHUTDOWN = threading.Event()
TOKEN = secrets.token_hex(12)


def app_dir() -> Path:
    if getattr(sys, "frozen", False):
        return Path(sys.executable).resolve().parent
    return Path(__file__).resolve().parent


def trace(msg: str) -> None:
    try:
        import datetime as _dt
        with (app_dir() / "lynk_ui_trace.log").open("a", encoding="utf-8") as f:
            f.write("[%s pid=%s] UI %s\n" % (_dt.datetime.now().strftime("%H:%M:%S"), os.getpid(), msg))
    except Exception:
        pass


def fmt_time(ms: int) -> str:
    if not ms:
        return "-"
    try:
        import datetime as dt
        return dt.datetime.fromtimestamp(ms / 1000, core.BEIJING_TZ).strftime("%Y-%m-%d %H:%M")
    except Exception:
        return "-"


def load_bind_status() -> dict[str, Any]:
    p = app_dir() / core.STATE_FILENAME
    try:
        d = json.loads(p.read_text(encoding="utf-8"))
    except Exception:
        d = {}
    if not isinstance(d, dict) or not d.get("bound"):
        return {}
    return {
        "bound": True,
        "deviceId": str(d.get("deviceId") or "")[-4:],
        "deviceName": str(d.get("deviceName") or ""),
        "accountHash": str(d.get("accountHash") or ""),
        "boundAtText": fmt_time(int(d.get("boundAt") or 0)),
    }


def set_state(**patch: Any) -> None:
    with LOCK:
        STATE.update(patch)
        STATE["updatedAt"] = int(time.time() * 1000)


def add_log(text: str) -> None:
    import datetime as dt
    stamp = dt.datetime.now().strftime("%H:%M:%S")
    with LOCK:
        STATE["logs"].append({"t": stamp, "text": text})
        STATE["logs"] = STATE["logs"][-30:]
        STATE["updatedAt"] = int(time.time() * 1000)


def on_event(event: str, data: dict[str, Any]) -> None:
    """接收 lynk_mp_har 流程事件，更新界面状态。"""
    if event == "scan-start":
        set_state(phase="scanning", code="", errorCode="",
                  message="正在扫描电脑微信内存中的领克小程序登录态…")
        add_log("扫描微信内存（WeChatAppEx.exe）…")
    elif event == "scan-done":
        set_state(scan=data)
        add_log("扫描进程 %(processes)s 个 / %(mb)s MB / %(elapsed)s s，令牌对象 %(tokens)s 个" % data)
    elif event == "session-found":
        set_state(session=data)
        add_log("已恢复登录态：%(displayName)s · id=%(accountMask)s · token到期 %(tokenExpire)s" % data)
    elif event == "session-missing":
        add_log("未找到领克小程序登录令牌，请确认电脑微信已打开「领克汽车」小程序")
        set_state(message="未找到登录态，请在电脑微信打开「领克汽车」小程序保持登录后再试。")
    elif event == "bind-note":
        add_log(str(data.get("msg") or ""))
    elif event == "bind-prepare":
        set_state(phase="preparing", deviceId=data.get("deviceId", ""),
                  deviceName=data.get("deviceName", ""),
                  message="正在向云端申请一次性 8 位绑定码…")
        add_log("设备标识 %s · 云端接口已连接" % data.get("deviceId", ""))
        add_log("配套候选 %s 组 · 首选到期 %s · deviceId %s" % (
            data.get("candidates", "-"), data.get("tokenExpire", "-"), data.get("deviceMask", "-")))
    elif event == "bind-rescan":
        add_log("凭据探测未通过，自动重扫内存刷新候选（第 %s 次）…" % data.get("attempt", "-"))
        add_log(str(data.get("msg") or ""))
    elif event == "code-ready":
        set_state(
            phase="waiting",
            code=str(data.get("code") or ""),
            expiresAt=int(data.get("expiresAt") or 0),
            errorCode="",
            message="请在手机微信打开助手小程序 →「电脑设备同步绑定」，输入该 8 位绑定码并同意隐私说明。",
        )
        add_log("绑定码已生成，有效期 15 分钟（一次性）")
    elif event == "bind-waiting":
        add_log("等待小程序确认中…（每 %s 秒自动检测）" % data.get("pollSeconds", 3))
    elif event == "bind-success":
        status = load_bind_status()
        set_state(
            phase="success",
            busy=False,
            code="",
            accountHash=data.get("accountHash", ""),
            deviceTail=status.get("deviceId", ""),
            boundAtText=status.get("boundAtText", ""),
            message="绑定成功，凭据已按当前微信身份落库，定时任务将按该身份执行。",
        )
        add_log("绑定成功：账号哈希 %s" % (data.get("accountHash") or "-"))
    elif event == "bind-fail":
        msg = str(data.get("msg") or "绑定失败，请重试")
        code = str(data.get("code") or "")
        ui_msg = ("暂时连不上云端服务（网络或 DNS 异常），请检查网络后重新点「开始绑定」"
                  if code == "CLOUD_NETWORK_ERROR" else msg)
        set_state(phase="error", busy=False, code="", errorCode=code, message=ui_msg)
        add_log("失败（%s）：%s" % (code or "-", msg))
    elif event == "har-ready":
        set_state(phase="har", busy=False,
                  message="HAR 已导出：%s（%s bytes）" % (data.get("path", ""), data.get("size", 0)))
        add_log("HAR 导出完成：%s" % data.get("path", ""))


def run_job(mode: str) -> None:
    with LOCK:
        if STATE["busy"]:
            return
        STATE["busy"] = True
        STATE["logs"] = []
        STATE["errorCode"] = ""
        STATE["code"] = ""
        STATE["expiresAt"] = 0
    if mode == "har":
        set_state(phase="scanning", message="正在扫描并导出 HAR 文件…")
        argv = ["--no-pause"]
    else:
        set_state(phase="scanning", message="正在扫描电脑微信内存中的领克小程序登录态…")
        key = os.environ.get("LYNK_BIND_DEVICE_KEY", "").strip() or BIND_DEVICE_KEY
        if not key:
            set_state(phase="error", busy=False, errorCode="NO_DEVICE_KEY",
                      message="未配置电脑设备访问密钥：请设置环境变量 LYNK_BIND_DEVICE_KEY 后重新打开本程序。")
            add_log("未配置 LYNK_BIND_DEVICE_KEY，无法申请绑定码")
            return
        argv = [
            "--bind", "--agree-desktop", "--no-pause",
            "--device-key", key, "--bind-timeout", "900",
        ]
    try:
        core.EVENT_HOOK = on_event
        rc = core.main(argv)
        add_log("流程结束，返回码 %s" % rc)
        with LOCK:
            if STATE["busy"] and STATE["phase"] not in ("success", "error", "har"):
                STATE["busy"] = False
                if rc == 3:
                    set_state(phase="error", errorCode="NO_SESSION",
                              message="未找到领克小程序登录态，请先在电脑微信打开并登录「领克汽车」小程序。")
                elif rc != 0:
                    set_state(phase="error", errorCode="EXIT_%s" % rc,
                              message="流程未完成（返回码 %s），可查看下方日志后重试。" % rc)
                else:
                    set_state(phase="idle", message="流程已完成。")
    except Exception as e:
        set_state(phase="error", busy=False, errorCode="EXCEPTION",
                  message="运行出错：%s" % (e and str(e)))
        add_log("异常：%s" % e)
    finally:
        core.EVENT_HOOK = None


HTML = r"""<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Ly-ZR助手 · 电脑同步绑定</title>
<style>
:root{
  --brand:#1f3a5f; --brand-deep:#152c4a; --brand-soft:#eef2f7; --brand-line:#cdd9e8;
  --ink:#16243a; --ink-2:#3b4a60; --sub:#5f6b7d; --faint:#667085;
  --line:#eceff4; --line-strong:#dde3ec; --bg:#f2f4f7; --surface:#ffffff;
  --success:#2e7d5b; --success-bg:#eaf4ef; --success-line:#c6e4d6;
  --warning:#8c5d15; --warning-bg:#fbf5e8; --warning-line:#ecdcb6;
  --danger:#b4483d; --danger-bg:#fbedeb; --danger-line:#ecc9c4;
  --r-card:14px; --r-inner:10px; --r-ctrl:6px;
  --font-sans:"Microsoft YaHei","PingFang SC","Hiragino Sans GB","Helvetica Neue",Arial,sans-serif;
  --font-num:"Consolas","SF Mono","Menlo","Courier New",monospace;
}
*{box-sizing:border-box}
html,body{margin:0;padding:0}
body{
  background:var(--bg); color:var(--ink); font-family:var(--font-sans);
  font-size:13px; line-height:1.5; -webkit-font-smoothing:antialiased;
  background-image:radial-gradient(60% 240px at 30% 0%, rgba(31,58,95,.07), rgba(31,58,95,0) 70%);
  background-repeat:no-repeat;
}
.wrap{max-width:476px;margin:0 auto;padding:16px 14px 26px}
.hero{
  position:relative;overflow:hidden;border-radius:var(--r-card);
  padding:22px 20px 20px;margin-bottom:12px;color:#fff;
  background:linear-gradient(155deg,var(--brand) 0%,var(--brand-deep) 100%);
  box-shadow:0 9px 24px -12px rgba(31,58,95,.28),0 2px 6px -3px rgba(31,58,95,.10);
}
.hero::after{
  content:'';position:absolute;right:-28px;top:-64px;width:170px;height:170px;border-radius:50%;
  background:radial-gradient(circle,rgba(255,255,255,.16),rgba(255,255,255,0) 68%);pointer-events:none;
}
.hero::before{
  content:'';position:absolute;right:-20px;bottom:-30px;width:190px;height:190px;border-radius:50%;
  border:1px solid rgba(255,255,255,.10);box-shadow:0 0 0 24px rgba(255,255,255,.03);pointer-events:none;
}
.hero-eyebrow{font-size:10px;letter-spacing:2.6px;text-transform:uppercase;color:rgba(255,255,255,.6);font-weight:500}
.hero-title{font-size:23px;font-weight:600;margin-top:5px;letter-spacing:.5px}
.hero-sub{font-size:12px;color:rgba(255,255,255,.82);margin-top:3px}
.hero-meta{font-family:var(--font-num);font-size:10px;color:rgba(255,255,255,.62);margin-top:11px;letter-spacing:.4px}
.card{
  background:rgba(255,255,255,.86);border-radius:var(--r-card);padding:16px;margin-bottom:12px;
  box-shadow:inset 0 1px 0 rgba(255,255,255,.9),inset 0 -1px 0 rgba(31,58,95,.05),
             0 9px 24px -12px rgba(31,58,95,.28),0 2px 6px -3px rgba(31,58,95,.10);
}
.row-between{display:flex;align-items:flex-start;justify-content:space-between;gap:10px}
.card-title{font-size:15px;font-weight:600;color:var(--ink);line-height:1.25}
.card-sub{font-size:12px;color:var(--sub);margin-top:5px;line-height:1.6}
.tag{font-size:11px;padding:3px 10px;border-radius:999px;background:var(--brand-soft);color:var(--ink-2);white-space:nowrap;font-weight:500}
.tag.success{background:var(--success-bg);color:var(--success)}
.tag.warning{background:var(--warning-bg);color:var(--warning)}
.tag.default{background:var(--brand-soft);color:var(--ink-2)}
.kv{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:7px 0;border-bottom:1px solid var(--line);font-size:12px}
.kv:last-child{border-bottom:none}
.kv-k{color:var(--sub);flex-shrink:0}
.kv-v{color:var(--ink);text-align:right;font-family:var(--font-num);word-break:break-all}
.code-panel{
  margin-top:12px;padding:16px 12px;border-radius:var(--r-inner);
  background:var(--brand-soft);border:1px solid var(--brand-line);text-align:center;
}
.code-label{font-size:11px;color:var(--sub);letter-spacing:1px}
.code-value{
  font-family:var(--font-num);font-size:34px;font-weight:700;color:var(--brand);
  letter-spacing:9px;margin:8px 0 6px;padding-left:9px;line-height:1.1;
}
.code-value.empty{font-size:16px;letter-spacing:1px;padding-left:0;color:var(--faint);font-weight:500}
.code-expire{font-family:var(--font-num);font-size:11px;color:var(--sub)}
.code-hint{font-size:12px;color:var(--ink-2);margin-top:11px;line-height:1.6}
.alert{margin-top:12px;padding:10px 12px;border-radius:var(--r-inner);font-size:12px;line-height:1.6;border:1px solid transparent}
.alert.info{background:var(--info-bg,#eef2f7);border-color:var(--brand-line);color:var(--ink-2)}
.alert.success{background:var(--success-bg);border-color:var(--success-line);color:var(--success)}
.alert.danger{background:var(--danger-bg);border-color:var(--danger-line);color:var(--danger)}
.alert.warning{background:var(--warning-bg);border-color:var(--warning-line);color:var(--warning)}
.btn-row{display:flex;gap:8px;margin-top:14px}
.btn{
  flex:1;display:flex;align-items:center;justify-content:center;min-height:40px;
  padding:0 14px;border-radius:var(--r-ctrl);border:1px solid transparent;
  font-family:var(--font-sans);font-size:13px;font-weight:600;cursor:pointer;
  transition:transform .18s cubic-bezier(.22,.8,.3,1),background .18s,opacity .18s;
  white-space:nowrap;
}
.btn:active:not(:disabled){transform:scale(.97)}
.btn:disabled{opacity:.45;cursor:default}
.btn-primary{background:var(--brand);color:#fff}
.btn-primary:hover:not(:disabled){background:var(--brand-deep)}
.btn-default{background:#fff;color:var(--ink-2);border-color:var(--line-strong)}
.btn-default:hover:not(:disabled){background:var(--brand-soft);color:var(--brand)}
.btn-done{background:var(--success-bg);color:var(--success);border-color:var(--success-line)}
.btn-done:disabled{opacity:1}
.dot{display:inline-block;width:7px;height:7px;border-radius:50%;background:var(--brand);margin-right:6px;animation:pulse 1.4s ease-in-out infinite}
@keyframes pulse{0%,100%{opacity:.35;transform:scale(.85)}50%{opacity:1;transform:scale(1.15)}}
.logs{margin-top:10px;padding:9px 11px;border-radius:var(--r-inner);background:#f7f9fc;border:1px solid var(--line);max-height:118px;overflow:auto;font-family:var(--font-num);font-size:11px;color:var(--sub)}
.log-line{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;padding:1px 0}
.log-t{color:#95a1b3;margin-right:7px}
.foot{text-align:center;font-size:11px;color:var(--faint);margin-top:14px;padding:0 10px;line-height:1.7}
.privacy{font-size:11px;color:var(--sub);margin-top:10px;line-height:1.6}
</style>
</head>
<body>
<div class="wrap">
  <div class="hero">
    <div class="hero-eyebrow">DEVICE · SYNC</div>
    <div class="hero-title">电脑同步绑定</div>
    <div class="hero-sub">按微信身份接收领克凭据</div>
    <div class="hero-meta">OPENID BINDING · ONE-TIME CODE</div>
  </div>

  <div class="card">
    <div class="row-between">
      <div class="card-title">当前绑定状态</div>
      <span id="bindTag" class="tag default">未绑定</span>
    </div>
    <div id="bindRows"></div>
  </div>

  <div class="card">
    <div class="row-between">
      <div class="card-title">8 位绑定码</div>
      <span id="phaseTag" class="tag default">待开始</span>
    </div>
    <div class="code-panel">
      <div class="code-label">ONE-TIME BIND CODE</div>
      <div id="codeValue" class="code-value empty">点击「开始绑定」生成</div>
      <div id="codeExpire" class="code-expire">有效期 15 分钟 · 仅可使用一次</div>
      <div id="codeHint" class="code-hint">在手机微信打开助手小程序 →「电脑设备同步绑定」，输入该 8 位绑定码并同意隐私说明。</div>
    </div>
    <div id="alertBox" class="alert info"></div>
    <div class="btn-row">
      <button id="btnBind" class="btn btn-primary" onclick="start('bind')">开始绑定</button>
      <button id="btnHar" class="btn btn-default" onclick="start('har')">仅导出 HAR</button>
    </div>
    <div id="logBox" class="logs" style="display:none"></div>
    <div class="privacy">桌面端隐私说明：本工具仅在本机读取当前微信小程序的登录态，仅向云端发送领克凭据用于绑定到当前微信身份；电脑端同意仅作审计记录，不能替代小程序内单独同意。</div>
  </div>

  <div class="card">
    <div class="card-title">同步流程</div>
    <div class="kv"><span class="kv-k">第 1 步</span><span class="kv-v" style="font-family:var(--font-sans)">电脑软件本地读取登录态，生成一次性绑定码</span></div>
    <div class="kv"><span class="kv-k">第 2 步</span><span class="kv-v" style="font-family:var(--font-sans)">在小程序输入绑定码并同意隐私说明</span></div>
    <div class="kv"><span class="kv-k">第 3 步</span><span class="kv-v" style="font-family:var(--font-sans)">电脑软件上传脱敏凭据，云端探测后绑定到当前微信身份</span></div>
    <div class="kv"><span class="kv-k">第 4 步</span><span class="kv-v" style="font-family:var(--font-sans)">后续定时任务按当前微信身份自动执行</span></div>
    <div class="btn-row">
      <button class="btn btn-default" onclick="quit()">退出程序</button>
    </div>
  </div>

  <div class="foot">绑定码 15 分钟有效且仅可使用一次 · 凭据按微信身份隔离存储</div>
</div>
<script>
const TOKEN = "__TOKEN__";
const H = {"Content-Type":"application/json","X-Local-Token":TOKEN};
const $ = id => document.getElementById(id);
const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
let viewedBind = null, lastState = null;

function kv(k, v, mono){ return '<div class="kv"><span class="kv-k">'+esc(k)+'</span><span class="kv-v"'+(mono===false?' style="font-family:var(--font-sans)"':'')+'>'+esc(v)+'</span></div>'; }

function renderBind(s){
  const bound = !!(s.accountHash || viewedBind);
  const hash = s.accountHash || (viewedBind && viewedBind.accountHash) || '-';
  const tail = s.deviceTail || (viewedBind && viewedBind.deviceId) || '-';
  const at = s.boundAtText || (viewedBind && viewedBind.boundAtText) || '-';
  let tag = $('bindTag');
  if(s.phase === 'success'){ tag.className='tag success'; tag.textContent='已绑定'; }
  else if(bound){ tag.className='tag success'; tag.textContent='已绑定'; }
  else { tag.className='tag default'; tag.textContent='未绑定'; }
  let rows = '';
  if(bound){
    rows = kv('设备尾号', tail || '-') + kv('领克账号指纹', hash || '-') + kv('绑定时间', at || '-');
  } else {
    rows = '<div class="card-sub" style="margin-top:8px">尚未绑定电脑设备，点击下方「开始绑定」生成绑定码。</div>';
  }
  if($('bindRows').innerHTML !== rows) $('bindRows').innerHTML = rows;
}

function render(s){
  if(!s) return;
  if(s.phase === 'success' && !viewedBind){
    viewedBind = {accountHash:s.accountHash, deviceId:s.deviceTail, boundAtText:s.boundAtText};
  }
  if(s.accountHash && viewedBind && s.phase !== 'success') viewedBind.accountHash = s.accountHash;
  renderBind(s);

  const phaseMap = {
    idle:['待开始','default'], scanning:['扫描登录态','warning'], preparing:['申请绑定码','warning'],
    waiting:['等待确认','warning'], success:['绑定成功','success'], error:['未完成','default'], har:['导出完成','success']
  };
  const p = phaseMap[s.phase] || ['待开始','default'];
  $('phaseTag').className = 'tag ' + p[1];
  $('phaseTag').textContent = p[0];

  const cv = $('codeValue');
  if(s.code){
    cv.className = 'code-value'; cv.textContent = s.code;
  } else {
    cv.className = 'code-value empty';
    cv.textContent = s.phase === 'waiting' ? '等待绑定码…' : '点击「开始绑定」生成';
  }
  let exp = '有效期 15 分钟 · 仅可使用一次';
  if(s.expiresAt){
    const left = Math.max(0, Math.ceil((s.expiresAt - Date.now())/1000));
    const mm = String(Math.floor(left/60)).padStart(2,'0'), ss = String(left%60).padStart(2,'0');
    const d = new Date(s.expiresAt);
    exp = '有效期至 ' + d.toLocaleString('zh-CN',{hour12:false}) + '（剩 ' + mm + ':' + ss + '）';
  }
  $('codeExpire').textContent = exp;

  let hint = '在手机微信打开助手小程序 →「电脑设备同步绑定」，输入该 8 位绑定码并同意隐私说明。';
  if(s.phase === 'scanning') hint = '正在读取电脑微信内存中的领克登录态，约需 10–15 秒…';
  else if(s.phase === 'preparing') hint = '正在向云端申请一次性绑定码…';
  else if(s.phase === 'waiting') hint = '<span class="dot"></span>每 3 秒自动检测小程序确认状态，确认后将自动上传凭据，无需手工导入 HAR。';
  else if(s.phase === 'success') hint = '凭据已按当前微信身份落库，定时任务将按该身份执行。';
  else if(s.phase === 'har') hint = 'HAR 文件已导出到程序同目录。';
  $('codeHint').innerHTML = hint;

  const a = $('alertBox');
  if(s.phase === 'success'){ a.className='alert success'; a.textContent = s.message || '绑定成功'; }
  else if(s.phase === 'error'){ a.className='alert danger'; a.textContent = s.message || '操作未完成'; }
  else if(s.phase === 'waiting'){ a.className='alert info'; a.textContent = '提示：电脑端的隐私同意仅作审计记录，确认绑定码前小程序会再次征得单独同意。'; }
  else if(s.phase === 'scanning' || s.phase === 'preparing'){ a.className='alert warning'; a.textContent = s.message || '处理中…'; }
  else { a.className='alert info'; a.textContent = s.message || ''; }

  $('btnBind').disabled = !!s.busy;
  $('btnHar').disabled = !!s.busy;
  $('btnBind').className = 'btn ' + (s.phase === 'success' ? 'btn-done' : 'btn-primary');
  $('btnBind').textContent = s.busy ? '处理中…' : (s.phase === 'success' ? '重新生成绑定码' : '开始绑定');

  const box = $('logBox');
  if(s.logs && s.logs.length){
    box.style.display = 'block';
    const html = s.logs.map(l => '<div class="log-line"><span class="log-t">'+esc(l.t)+'</span>'+esc(l.text)+'</div>').join('');
    if(box.innerHTML !== html) box.innerHTML = html;
    box.scrollTop = box.scrollHeight;
  } else if(!s.busy){ box.style.display = 'none'; }
  lastState = s;
}

function start(mode){
  fetch('/api/start',{method:'POST',headers:H,body:JSON.stringify({mode:mode})})
    .then(r=>r.json()).then(d=>{ if(!d.ok) alert(d.msg || '启动失败'); poll(); })
    .catch(e=>alert('无法连接本地服务：'+e));
}
function quit(){
  fetch('/api/exit',{method:'POST',headers:H}).then(()=>{
    document.body.innerHTML='<div class="wrap"><div class="card"><div class="card-title">已安全退出</div><div class="card-sub">本地服务已关闭，可以直接关闭此窗口。</div></div></div>';
  }).catch(()=>{});
}
function poll(){
  fetch('/api/state',{headers:H}).then(r=>r.json()).then(render).catch(()=>{});
}
poll();
setInterval(poll, 1200);
document.addEventListener('visibilitychange', function(){ if(!document.hidden) poll(); });
</script>
</body>
</html>
""".replace("__TOKEN__", TOKEN)


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt: str, *args: Any) -> None:
        pass

    def _send(self, code: int, content: str | bytes, ctype: str = "application/json; charset=utf-8") -> None:
        body = content.encode("utf-8") if isinstance(content, str) else content
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _auth(self) -> bool:
        return self.headers.get("X-Local-Token") == TOKEN

    def do_GET(self) -> None:
        LAST_SEEN[0] = time.time()
        path = urllib.parse.urlparse(self.path).path
        if path == "/" or path == "/index.html":
            return self._send(200, HTML, "text/html; charset=utf-8")
        if path == "/api/state":
            with LOCK:
                snap = dict(STATE)
                snap["bindStatus"] = load_bind_status()
            return self._send(200, json.dumps(snap, ensure_ascii=False))
        return self._send(404, json.dumps({"ok": False, "msg": "not found"}))

    def do_POST(self) -> None:
        LAST_SEEN[0] = time.time()
        if not self._auth():
            return self._send(403, json.dumps({"ok": False, "msg": "forbidden"}))
        path = urllib.parse.urlparse(self.path).path
        if path == "/api/start":
            try:
                n = int(self.headers.get("Content-Length") or 0)
                body = json.loads(self.rfile.read(n).decode("utf-8")) if n else {}
            except Exception:
                body = {}
            mode = "har" if body.get("mode") == "har" else "bind"
            with LOCK:
                busy = STATE["busy"]
            if busy:
                return self._send(200, json.dumps({"ok": False, "msg": "任务进行中，请稍候"}))
            threading.Thread(target=run_job, args=(mode,), daemon=True).start()
            return self._send(200, json.dumps({"ok": True}))
        if path == "/api/exit":
            threading.Thread(target=lambda: (time.sleep(0.4), SHUTDOWN.set()), daemon=True).start()
            return self._send(200, json.dumps({"ok": True}))
        return self._send(404, json.dumps({"ok": False, "msg": "not found"}))


def _visible_binding_window(raise_window: bool = False) -> bool:
    """确认绑定界面窗口是否真的出现在当前桌面；必要时置顶，避免被全屏程序挡住。"""
    try:
        import ctypes
        from ctypes import wintypes

        u = ctypes.windll.user32
        WNDENUMPROC = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
        found = [0]

        def cb(h: int, _l: int) -> bool:
            if u.IsWindowVisible(h):
                n = u.GetWindowTextLengthW(h)
                if n:
                    b = ctypes.create_unicode_buffer(n + 1)
                    u.GetWindowTextW(h, b, n + 1)
                    if "电脑同步绑定" in b.value:
                        found[0] = h
                        return False
            return True

        u.EnumWindows(WNDENUMPROC(cb), 0)
        if found[0] and raise_window:
            h = found[0]
            u.ShowWindow(h, 9)  # SW_RESTORE
            u.SetWindowPos(h, -1, 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0040)  # HWND_TOPMOST
            u.SetForegroundWindow(h)
            # 保持置顶直到用户关闭窗口：避免被全屏应用挡住而误以为「闪退」
        return bool(found[0])
    except Exception:
        return False


def open_window(url: str) -> None:
    """用独立浏览器配置启动无地址栏窗口，并确认窗口真的可见，避免被已有浏览器实例吞掉。"""
    candidates = []
    for rel in (
        r"Microsoft\Edge\Application\msedge.exe",
        r"Google\Chrome\Application\chrome.exe",
        r"Google\Chrome Beta\Application\chrome.exe",
    ):
        for base in (
            os.environ.get("ProgramFiles(x86)", ""),
            os.environ.get("ProgramFiles", ""),
            os.environ.get("LOCALAPPDATA", ""),
        ):
            if not base:
                continue
            p = os.path.join(base, rel)
            if os.path.isfile(p):
                candidates.append(p)
                break
    profile = os.path.join(
        os.environ.get("LOCALAPPDATA", "") or str(app_dir()),
        "LynkMPHar",
        "browser_profile",
    )
    trace("open_window candidates=%d profile=%s" % (len(candidates), profile))
    for exe in candidates:
        try:
            subprocess.Popen(
                [exe, "--app=" + url, "--new-window", "--user-data-dir=" + profile,
                 "--window-size=520,860", "--window-position=center,center",
                 "--disable-features=TranslateUI", "--no-first-run"],
                close_fds=True,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            visible = False
            for _ in range(10):
                time.sleep(0.5)
                if _visible_binding_window():
                    visible = True
                    break
            if visible:
                _visible_binding_window(raise_window=True)
            trace("open_window launched=%s visible=%s raised=%s" % (Path(exe).name, visible, visible))
            if visible:
                return
        except Exception as e:
            trace("open_window failed=%s %s" % (Path(exe).name, type(e).__name__))
            continue
    try:
        webbrowser.open(url)
        trace("open_window fallback webbrowser.open visible=%s" % _visible_binding_window())
    except Exception as e:
        trace("open_window webbrowser failed %s" % type(e).__name__)


def main() -> int:
    trace("main enter")
    status = load_bind_status()
    if status:
        set_state(accountHash=status["accountHash"], deviceTail=status["deviceId"],
                  boundAtText=status["boundAtText"])
    srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    port = srv.server_address[1]
    url = "http://127.0.0.1:%d/?t=%s" % (port, TOKEN)
    # 宽限期要远大于浏览器后台标签的定时器节流周期（Chrome 后台可降频到 60s），
    # 否则窗口失焦/最小化 25 秒就会被误判为「窗口已关闭」而自动退出，看起来像闪退。
    LAST_SEEN[0] = time.time() + 600
    threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.3}, daemon=True).start()
    add_log("桌面窗口已就绪（仅监听本机 127.0.0.1:%d）" % port)
    trace("listening 127.0.0.1:%d" % port)
    open_window(url)
    print("LynkMPHar UI:", url)
    print("关闭窗口或点击「退出程序」即可结束。")
    # 不再用「N 秒无 HTTP 请求」判定窗口关闭：Chrome 对后台/失焦标签的定时器
    # 会节流到 60s 以上，心跳断流就会把仍在使用的程序误杀（表现为双击后自己退出）。
    # 现在只由界面「退出程序」按钮、系统关闭进程或 Ctrl+C 结束。
    reason = "shutdown"
    try:
        while not SHUTDOWN.is_set():
            time.sleep(0.5)
    except KeyboardInterrupt:
        reason = "keyboard_interrupt"
    except Exception as e:
        trace("loop exception %s: %s" % (type(e).__name__, e))
        raise
    trace("exit reason=%s" % reason)
    srv.shutdown()
    srv.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
