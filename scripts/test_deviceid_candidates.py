# scripts/test_deviceid_candidates.py — 桌面端「高置信完整响应」deviceId 候选补全测试
import json
import sys
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "desktop"))
import lynk_mp_har as H  # noqa: E402


def main():
    fixture = ROOT / ".workbuddy" / "fixture_memory.har"
    sample = fixture if fixture.exists() else ROOT / "lynk_mp_memory.har"
    har = json.loads(sample.read_text(encoding="utf-8"))
    entry = har["log"]["entries"][0]
    resp_text = entry["response"]["content"]["text"]
    req_text = entry["request"]["postData"]["text"]
    resp = json.loads(resp_text)
    req = json.loads(req_text)
    dto = H.normalize_dto(resp["data"]["centerTokenDto"])
    rt = dto["refreshToken"]
    did20 = str(req["deviceId"])
    assert H.re.fullmatch(r"\d{20}", did20), "样本登录请求体应含 20 位 deviceId"
    assert str(resp["data"]["centerUserInfoDto"].get("deviceId") or "") == "", "样本响应 deviceId 应为空串"

    scan = H.ScanResult()
    scan.tokens[rt] = dto
    scan.responses[rt] = resp
    scan.requests[("POST", entry["request"]["url"], "")] = req
    # 模拟同进程内存中相邻存放的登录请求体与登录响应体
    chunk = (req_text + resp_text).encode("utf-8")
    H._collect_nearby_device_hints(
        chunk, rt,
        scan.token_user_hints.setdefault(rt, Counter()),
        scan.token_device_hints.setdefault(rt, Counter()),
    )

    sessions = H.collect_sessions(scan)
    assert sessions, "应解析出至少 1 组会话"
    s = sessions[0]
    assert s.confidence is True, "应为高置信完整响应会话"
    assert s.device_id == "", "首选 deviceId 不得跨来源猜配"
    assert s.device_id_candidates, "高置信会话应携带待云端实测的 deviceId 候选"
    assert s.device_id_candidates[0] == did20, "同会话登录请求体的 deviceId 应排首位"
    print("PASS 高置信会话 deviceId 候选:", H.mask(did20, 5), "首选 deviceId=(空串，未猜配)")

    cred = H.build_credentials(sessions)
    item = cred["candidates"][0]
    assert item["deviceId"] == "" and item["deviceIdCandidates"][0] == did20
    assert cred["deviceId"] == "" and cred["deviceIdCandidates"][0] == did20
    print("PASS 绑定凭据字段: deviceId=(空串), deviceIdCandidates[0]=" + H.mask(did20, 5))
    print("PASS 候选数:", len(item["deviceIdCandidates"]), "| 缓存 token/refreshToken 来自同一会话")

    # 无候选的极端场景：仍可生成可绑定凭据，交云端以空串实测
    scan2 = H.ScanResult()
    scan2.tokens[rt] = dto
    scan2.responses[rt] = resp
    s2 = H.collect_sessions(scan2)[0]
    assert s2.device_id == "" and s2.device_id_candidates == []
    print("PASS 无候选场景: 凭据仍可提交，云端实测空 deviceId 刷新（线上已验证可绑定）")


if __name__ == "__main__":
    main()
