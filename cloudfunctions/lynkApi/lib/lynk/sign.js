// lib/lynk/sign.js — lynk.js 按域拆分模块（sign）
const C = require('./core.js')

function signOkBody(body) {
  if (!body) return false
  if (C.isOk(body)) return true
  const d = body.data
  return !!(d && typeof d === 'object' && (d.todayFirstSign === true || d.messageTip))
}

async function fetchSignSecret(token, opts) {
  const resp = await C.androidNativeCall('GET', C.EP_SIGN_SECRET, token, null,
    { 'X-Scene-Code': C.SIGN_IN_SCENE_CODE }, 15000, null, { bareToken: !!(opts && opts.mini) })
  const body = resp && resp.data
  if (C.isOk(body) && body.data && body.data.secret) return String(body.data.secret)
  return ''
}

// 参考 run_daily_sign：
// 1) 先查 /up/api/v1/user/sign/day/info 幂等
// 2) GET /app/signature/secret（X-Scene-Code: SIGN_IN）取动态密钥
// 3) POST /up/api/v1/user/sign/upgrade/secured（原生签名 + X-Signature + use_security: true）
// 4) code=40002 动态密钥轮转 → 重新取密钥重试一次
// 5) 仍失败则依次降级 POST /up/api/v1/user/sign/upgrade 与 /up/api/v1/user/sign
async function doSignRaw(token, deviceId, opts) {
  const scene = { code: C.SIGN_IN_SCENE_CODE, params: C.SIGN_IN_SCENE_PARAMS }
  const nopts = { bareToken: !!(opts && opts.mini) }
  let resp = null
  const secret1 = await fetchSignSecret(token, opts)
  if (secret1) {
    resp = await C.androidNativeCall('POST', C.EP_SIGN_SECURED, token, '{}',
      { 'use_security': 'true' }, C.HTTP_TIMEOUT_MS, Object.assign({ secret: secret1 }, scene), nopts)
    if (String(resp && resp.data && resp.data.code) === '40002') {
      const secret2 = await fetchSignSecret(token, opts)
      if (secret2) {
        resp = await C.androidNativeCall('POST', C.EP_SIGN_SECURED, token, '{}',
          { 'use_security': 'true' }, C.HTTP_TIMEOUT_MS, Object.assign({ secret: secret2 }, scene), nopts)
      }
    }
    if (signOkBody(resp && resp.data)) return { ok: true, raw: resp.data, ep: C.EP_SIGN_SECURED }
    if (C.isTokenError(resp && resp.data)) return { ok: false, raw: resp.data, ep: C.EP_SIGN_SECURED, tokenError: true }
  }
  // 旧版兜底：upgrade 与 /up/api/v1/user/sign
  for (const legacyPath of [C.EP_SIGN_LEGACY_UPGRADE, C.EP_SIGN_LEGACY]) {
    resp = await C.androidNativeCall('POST', legacyPath, token, '{}',
      { 'use_security': 'true' }, C.HTTP_TIMEOUT_MS, null, nopts)
    if (signOkBody(resp && resp.data)) return { ok: true, raw: resp.data, ep: legacyPath }
    if (C.isTokenError(resp && resp.data)) return { ok: false, raw: resp.data, ep: legacyPath, tokenError: true }
  }
  return { ok: false, raw: (resp && resp.data) || {}, ep: C.EP_SIGN_LEGACY }
}

// 完整签到流程：确保 token → 查状态（幂等）→ 安全签到（40002 重试 + 旧版降级）→ 复核状态
async function signFlow(cred) {
  const t = await C.ensureToken(cred)
  if (!t.token) return { ok: false, code: 'NO_TOKEN', msg: t.error, cred: t.cred }
  const token = t.token, did = cred.deviceId || '', mini = !!t.mini
  const before = await C.querySignStatus(token, did, { mini: mini })
  if (before.status === 1) {
    return { ok: true, already: true, status: 1, msg: '今天已签到，无需重复', cred: t.cred, via: before.via }
  }
  // 提交 → 复查签到状态 → 未到账则重新执行（最多 WRITE_REPLAY_MAX 次），凭据被拒立即停止
  const rr = await C.writeReplay(
    function () { return doSignRaw(token, did, { mini: mini }) },
    function () {
      return C.pollUntil(
        function () { return C.querySignStatus(token, did, { mini: mini }) },
        function (v) { return !!(v && v.status === 1) }
      ).then(function (v) { return { landed: !!(v && v.status === 1), value: v || {} } })
    },
    { shouldStop: function (s) { return !!(s && s.tokenError) } }
  )
  const sr = rr.result || { raw: {} }
  const after = (rr.verify && rr.verify.value) || {}
  if (sr.tokenError) {
    return { ok: false, code: 'TOKEN_REJECT', msg: '签到接口拒绝了登录凭据（可能已失效或凭据形态不匹配），请重新登录或重新导入',
      cred: t.cred, attempts: rr.attempts, replayed: rr.replayed }
  }
  const rawBody = sr.raw || {}
  const d = (rawBody && rawBody.data) || {}
  const rewards = []
  if (d.rewardEnergyNumber) rewards.push('能量体+' + d.rewardEnergyNumber)
  if (d.rewardPointNumber) rewards.push('Co积分+' + d.rewardPointNumber)
  if (d.rewardSignCardNumber) rewards.push('补签卡+' + d.rewardSignCardNumber)
  if (after.status === 1 || sr.ok) {
    const tip = d.todayFirstSign === false ? '今日已签到' : (d.messageTip || '签到成功')
    return {
      ok: true, already: false, status: after.status,
      msg: tip + (rewards.length ? '（' + rewards.join('，') + '）' : '') + (after.status === 1 ? ' · 已复核' : ''),
      reward: d, cred: t.cred, via: sr.ep, attempts: rr.attempts, replayed: rr.replayed
    }
  }
  const rawMsg = (rawBody && (rawBody.message || rawBody.msg)) || ''
  return { ok: false, code: 'SIGN_FAIL', msg: rawMsg || ('签到失败（复查状态=' + after.status + '）'),
    raw: rawBody || before.raw, cred: t.cred, via: sr.ep, attempts: rr.attempts, replayed: rr.replayed }
}

// =========================================================================
// 月度签到日历 / 补签 / 补签卡 / 领券中心（参照 STlxx-lin/lynkco-assistant）
// =========================================================================

function parseDateParts(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || '').trim())
  if (!m) return null
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3])
  const dt = new Date(Date.UTC(y, mo - 1, d))
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null
  return { year: y, month: mo, day: d }
}

// 补签指定日期：POST /up/api/v1/user/sign/supplementSign { date: 北京时间当天 00:00 毫秒时间戳 }
// 原生 Android 签名 + use_security: true；成功后回查补签卡余量与连续天数。
async function supplementFlow(cred, dateStr) {
  const p = parseDateParts(dateStr)
  if (!p) return { ok: false, code: 'BAD_DATE', msg: '补签日期格式应为 YYYY-MM-DD' }
  const t = await C.ensureToken(cred)
  if (!t.token) return { ok: false, code: 'TOKEN_INVALID', msg: t.error, cred: t.cred }
  const dateMs = Date.UTC(p.year, p.month - 1, p.day) - 8 * 3600000
  const mini = !!t.mini
  // 提交 → 以服务端返回确认落地，网络异常/超时未确认则重新执行；明确业务拒绝不重发
  const rr = await C.writeReplay(
    function () {
      return C.androidNativeCall('POST', C.EP_SIGN_SUPPLEMENT, t.token,
        JSON.stringify({ date: dateMs }), { 'use_security': 'true' }, C.HTTP_TIMEOUT_MS, null, { bareToken: mini })
    },
    function (resp) { return { landed: C.isOk(resp && resp.data) } },
    { shouldStop: function (resp) { return !C.isTransientBiz(resp) } }
  )
  const resp = rr.result
  const body = resp && resp.data
  if (!C.isOk(body)) {
    if (C.isTokenError(body) || C.looksAuthFailed(body)) {
      return { ok: false, code: 'TOKEN_INVALID', msg: '登录凭据已失效，请重新登录', raw: body, cred: t.cred,
        attempts: rr.attempts, replayed: rr.replayed }
    }
    const msg = (body && (body.message || body.msg || body.data && body.data.messageTip)) ||
      ('补签失败' + (body && body.code ? '（' + body.code + '）' : ''))
    return { ok: false, code: String((body && body.code) || 'SUPPLEMENT_FAIL'), msg: msg, raw: body, cred: t.cred,
      attempts: rr.attempts, replayed: rr.replayed }
  }
  // 补签成功：回查最新补签卡与连续天数
  let cont = null
  try { cont = await C.queryContinueInfo({ token: t.cred.token || t.token, refreshToken: t.cred.refreshToken || cred.refreshToken, deviceId: cred.deviceId, expireAt: t.cred.expireAt || cred.expireAt, source: t.cred.source || cred.source }) } catch (e) {}
  const msg = (body && (body.message || body.data && body.data.messageTip)) || ('补签 ' + dateStr + ' 成功')
  return {
    ok: true, date: dateStr, dateMs: dateMs, msg: msg, raw: body,
    signCards: cont && cont.ok ? cont.signCards : null,
    continueDays: cont && cont.ok ? cont.continueDays : null,
    cred: (cont && cont.cred) || t.cred, refreshed: !!t.refreshed,
    attempts: rr.attempts, replayed: rr.replayed
  }
}

Object.assign(C, {
  doSignRaw,
  fetchSignSecret,
  parseDateParts,
  signFlow,
  signOkBody,
  supplementFlow
})
