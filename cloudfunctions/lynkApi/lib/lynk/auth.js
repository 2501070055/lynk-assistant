// lib/lynk/auth.js — lynk.js 按域拆分模块（auth）
const C = require('./core.js')

// ---------- 凭证解析 ----------
function parseTokens(data) {
  let token = '', refresh = '', device = '', expire = null, refreshExpire = null
  function walk(o, depth) {
    if (!o || typeof o !== 'object' || depth > 12) return
    Object.keys(o).forEach(function (k) {
      const kl = String(k).toLowerCase()
      const v = o[k]
      if ((kl === 'token' || kl === 'accesstoken') && typeof v === 'string' && v.length > 20 && !token) token = v
      else if (kl === 'refreshtoken' && typeof v === 'string' && v.length > 20 && !refresh) refresh = v
      else if (kl === 'deviceid' && !device) device = v
      else if (kl === 'expireat' && expire == null) expire = v
      // 兼容 refreshExpireAt / refreshTokenExpireAt / refreshExpireTime 等命名
      else if ((kl === 'refreshexpireat' || kl === 'refreshtokenexpireat' || kl === 'refreshexpiretime') && refreshExpire == null) refreshExpire = v
      walk(v, depth + 1)
    })
  }
  walk(data, 0)
  return { token: token, refreshToken: refresh, deviceId: device, expireAt: expire, refreshExpireAt: refreshExpire }
}

// =========================================================================
// 登录链路：极验配置 → 校验 → 发短信 → 验证码换 token
// =========================================================================

// [1] 获取极验滑块配置
async function getSecurityConfig(deviceId) {
  const query = { type: 'GEE_TEST_V4' }
  const headers = C.nativeSign('GET', C.EP_SECURITY_CONFIG, '', null, query,
    'application/json; charset=utf-8', 'application/x-www-form-urlencoded; charset=utf-8')
  Object.assign(headers, C.deviceHeaders(deviceId))
  Object.assign(headers, { 'ca_version': '1', 'tenantid': C.TENANT_ID, 'x-refresh-token': 'true' })
  const r = await C.request(C.NATIVE_BASE, C.EP_SECURITY_CONFIG + '?type=GEE_TEST_V4', 'GET', headers, null)
  return r.data
}

// 生成极验滑块辅助页 HTML（个人主体小程序不支持 web-view，改为外部浏览器打开）。
// 滑块成功后：结果 JSON 显示在页面并复制到剪贴板，用户回到小程序点「粘贴滑块结果」回填。
function buildCaptchaHtml(config) {
  const d = config.data || {}
  const captchaId = d.captchaId
  const apiServer = d.apiServer || 'https://captcha4.geely.com'
  const apiHost = String(apiServer).replace(/^https?:\/\//i, '').replace(/\/$/, '')
  const sdkUrl = 'https://' + apiHost + '/www/gt4.js'
  if (!captchaId) throw new Error('极验配置缺少 captchaId')
  const S = [
    '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"/>',
    '<meta name="viewport" content="width=device-width,initial-scale=1"/>',
    '<title>领克登录 · 安全验证</title>',
    '<script src="', sdkUrl, '"></script>',
    '<style>',
    'body{font-family:-apple-system,"PingFang SC",sans-serif;background:#f4f4f6;color:#1c1c1e;padding:24px;box-sizing:border-box;}',
    'h2{font-size:18px;margin:0 0 6px;} .hint{color:#8a8a8e;font-size:13px;line-height:1.6;margin-bottom:18px;}',
    '#box{margin:16px 0;} #result{display:none;}',
    'textarea{width:100%;height:110px;box-sizing:border-box;background:#fff;border:1px solid #ececf0;border-radius:10px;padding:12px;font-size:12px;color:#1c1c1e;}',
    'button{padding:10px 18px;border:none;border-radius:8px;background:#f5a623;color:#fff;font-size:14px;margin-top:12px;}',
    '#err{color:#d70015;font-size:13px;display:none;} #status{color:#248a3d;font-size:13px;display:none;margin-top:10px;}',
    '</style></head><body>',
    '<h2>安全验证</h2><p class="hint">请完成下方滑块验证。成功后结果会自动复制到剪贴板；请返回小程序，点「粘贴滑块结果」填入。</p>',
    '<div id="box"></div>',
    '<div id="result"><textarea id="txt" readonly></textarea><br/><button onclick="cp()">复制验证结果</button></div>',
    '<div id="status"></div>',
    '<div id="err">验证组件加载失败，请检查网络后重试。</div>',
    '<script>',
    'var cfg={captchaId:"', captchaId, '",apiServers:["', apiHost, '"],protocol:"https://"};',
    'function got(payload){',
    '  var s=JSON.stringify(payload); window.__geetestResult=s;',
    '  var t=document.getElementById("txt"); t.value=s;',
    '  document.getElementById("result").style.display="block";',
    '  copyResult(s);',
    '}',
    'function copyResult(s){',
    '  var tip=function(){var el=document.getElementById("status");el.textContent="已复制验证结果，请返回小程序点「粘贴滑块结果」。";el.style.display="block";};',
    '  if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(s).then(tip).catch(function(){fallbackCopy(s);tip();});}else{fallbackCopy(s);tip();}',
    '}',
    'function fallbackCopy(s){var t=document.getElementById("txt");t.value=s;t.select();try{document.execCommand("copy");}catch(e){}}',
    'function ready(c){',
    '  c.onSuccess(function(){var r=c.getValidate();',
    '    got({lotNumber:r.lot_number,captchaOutput:r.captcha_output,passToken:r.pass_token,genTime:r.gen_time,scene:"', C.SCENE_SEND_SMS, '"});',
    '  });',
    '  c.onError(function(){document.getElementById("err").style.display="block";});',
    '  c.onClose(function(){c.showBox();});',
    '  c.appendTo("#box"); c.showBox();',
    '}',
    'if(typeof initGeetest==="function"){initGeetest(cfg,ready);}else{document.getElementById("err").style.display="block";}',
    'function cp(){var s=window.__geetestResult;if(!s){alert("请先完成滑块验证");return;}copyResult(s);}',
    '</script></body></html>'
  ]
  return S.join('')
}

// [2] 极验校验（滑块结果 → certifyId）
async function validateGeetest(deviceId, g) {
  const body = JSON.stringify({
    passToken: g.passToken, lotNumber: g.lotNumber, genTime: g.genTime,
    captchaOutput: g.captchaOutput, scene: g.scene || C.SCENE_SEND_SMS
  })
  const headers = C.nativeSign('POST', C.EP_GEETEST_VALIDATE, '', body, null,
    'application/json; charset=utf-8', 'application/json; charset=utf-8')
  Object.assign(headers, C.deviceHeaders(deviceId))
  Object.assign(headers, { 'ca_version': '1', 'tenantid': C.TENANT_ID, 'x-refresh-token': 'true' })
  const r = await C.request(C.NATIVE_BASE, C.EP_GEETEST_VALIDATE, 'POST', headers, Buffer.from(body, 'utf8'))
  const data = r.data || {}
  const dd = data.data
  const certifyId = dd && typeof dd === 'object' ? dd.certifyId : null
  return { ok: data.code === 'success' && !!certifyId, raw: data, certifyId: certifyId }
}

// [3] 发短信
async function sendLoginSms(deviceId, mobile, certifyId) {
  const body = JSON.stringify({ mobile: mobile, challenge: certifyId })
  const headers = C.nativeSign('POST', C.EP_SEND_SMS, '', body)
  Object.assign(headers, C.deviceHeaders(deviceId))
  headers['ca_version'] = '1'
  const r = await C.request(C.NATIVE_BASE, C.EP_SEND_SMS, 'POST', headers, Buffer.from(body, 'utf8'))
  const data = r.data || {}
  const ok = data.code === 'success' || (data.data && typeof data.data === 'object' && !!data.data)
  return { ok: ok, raw: data }
}

// [4] 验证码换 token
async function loginByCode(mobile, code, deviceId) {
  const query = {
    deviceType: 'IOS', appVersion: C.APP_VERSION, hardwareDeviceId: deviceId,
    mobile: mobile, deviceModel: C.DEVICE_MODEL, verificationCode: code
  }
  const body = '{}'
  const headers = C.nativeSign('POST', C.EP_MOBILE_LOGIN, '', body, query)
  Object.assign(headers, { 'certifyid': '', 'ca_version': '1' })
  Object.assign(headers, C.deviceHeaders(deviceId))
  let fullPath = C.EP_MOBILE_LOGIN
  const qs = Object.keys(query).map(function (k) { return encodeURIComponent(k) + '=' + encodeURIComponent(query[k]) }).join('&')
  fullPath += '?' + qs
  const r = await C.request(C.NATIVE_BASE, fullPath, 'POST', headers, Buffer.from(body, 'utf8'))
  const data = r.data || {}
  const ok = data.code === 'success' || (data.data && typeof data.data === 'object' &&
    (data.data.token || data.data.centerTokenDto))
  return { ok: ok, raw: data, data: data.data || data }
}

// =========================================================================
// refresh：APPCODE 鉴权（不是 HMAC！）
// =========================================================================
async function refreshToken(rt, deviceId) {
  if (!rt) return { ok: false, raw: {}, token: null }
  const params = { refreshToken: rt, deviceId: deviceId || '', deviceType: 'IOS', appVersion: C.APP_VERSION }
  const qs = Object.keys(params).map(function (k) { return encodeURIComponent(k) + '=' + encodeURIComponent(params[k]) }).join('&')
  const headers = {
    'Authorization': 'APPCODE ' + C.APP_CODE,
    'accept': 'application/json',
    'content-type': 'application/json; charset=UTF-8',
    'User-Agent': C.UA,
    'publicPlatform': 'iOS'
  }
  // refresh 失败即判凭据不可用，关闭 GET 自动重试，避免等待翻倍拖垮整轮定时任务
  let r = await C.request(C.NATIVE_BASE, C.REFRESH_URL + '?' + qs, 'GET', headers, null,
    C.HTTP_TIMEOUT_MS, C.REFRESH_HTTP_RETRY_MAX)
  let data = r.data || {}
  // APPCODE 通道失败（小程序凭据常见）时回退参考仓库的 H5 签名刷新通道
  if (data.code !== 'success') {
    try {
      const h5 = await C.uaaH5Request('GET', C.REFRESH_URL + '?' + qs, null, null,
        { 'OAUTH': 'false', 'x-requireToken': 'false' }, C.REFRESH_H5_TIMEOUT_MS,
        { tokenStyle: 'none', host: C.NATIVE_BASE, retryMax: C.REFRESH_HTTP_RETRY_MAX })
      if (h5 && h5.code === 'success') data = h5
    } catch (e) {}
  }
  if (data.code !== 'success') return { ok: false, raw: data, token: null }
  const parsed = parseTokens(data)
  return { ok: !!parsed.token, raw: data, token: parsed.token, refreshToken: parsed.refreshToken,
    expireAt: parsed.expireAt, refreshExpireAt: parsed.refreshExpireAt }
}

// 小程序凭据探测：对齐参考仓库 ensure_uaa_token（app-services /auth/user/info raw）。
// 只用严格校验 oauthAccessToken 的接口，且按 token 签发形态原样发送：
// 1) /auth/user/info raw（用户信息，最可靠）
// 2) /app/setUp/all/count（资产汇总）
// 3) /up/api/v1/userReward/getContinueDaysAndSignCard（连续签到/补签卡）
// 4) /up/api/v1/user/sign/day/info（仅 bare，不用 bearer 兜底：该接口 bearer 形态对失效 token 也会宽松返回 200）
async function probeMiniToken(raw) {
  const tries = [
    { host: C.NATIVE_BASE, path: C.EP_USER_INFO, style: 'raw' },
    { host: C.API_BASE, path: C.EP_USER_COUNT, style: 'bare' },
    { host: C.API_BASE, path: C.EP_CONTINUE_CARDS, style: 'bare' },
    { host: C.API_BASE, path: C.EP_SIGN_DAY_INFO, style: 'bare' }
  ]
  let last = null
  for (let i = 0; i < tries.length; i++) {
    const t = tries[i]
    let res = null
    try {
      res = await C.uaaH5Request('GET', t.path, raw, null, null, C.PROBE_MINI_TIMEOUT_MS,
        { tokenStyle: t.style, host: t.host, retryMax: C.PROBE_HTTP_RETRY_MAX })
    } catch (e) { continue }
    if (!res) continue
    if (C.isOk(res) || C.extractStatus(res, C.todayIso()) != null) {
      return { ok: true, tokenInvalid: false, code: res.code, message: res.message || '', raw: res,
        style: t.style, host: t.host, path: t.path }
    }
    if (C.isTokenError(res) || C.looksAuthFailed(res)) last = res
  }
  if (last) return { ok: false, tokenInvalid: true, code: last.code, message: last.message || '', raw: last }
  return { ok: false, tokenInvalid: false, code: '', message: '探测无明确结论', raw: null }
}

// 失效提示文案：把网关原始英文码转成可操作的中文指引
function friendlyTokenMessage(code, message, mini) {
  const blob = String((code || '') + ' ' + (message || '')).toLowerCase()
  const raw = String(message || code || '凭据无效').trim()
  if (blob.indexOf('oauthaccesstoken.not.exist') >= 0 || blob.indexOf('user-login-invalid-expired') >= 0 ||
      blob.indexOf('invalid_expired') >= 0 || blob.indexOf('401') >= 0) {
    return mini
      ? ('小程序登录凭据已失效（' + raw + '），请在领克小程序重新登录并立即重新抓包导入')
      : ('登录凭据已失效（' + raw + '），请重新短信登录或导入最新 HAR')
  }
  return raw
}

// =========================================================================
// token 探测：先按当前 token 的签发形态分派（裸 token → 小程序路径；bearer → APP 路径），
// 返回 style / mini，供 ensureToken 与所有任务、查询函数决定执行方式。
// =========================================================================
async function probeToken(token, opts) {
  const raw = C.bareToken(token)
  if (!raw) return { ok: false, tokenInvalid: true, code: 'NO_TOKEN', message: '凭证中没有 token', style: 'none', mini: false }
  const style = C.tokenStyleOf(raw)
  const mini = style === 'bare'
  // 裸 token（小程序签发）：严格 H5 裸 token 通道探测
  if (mini) {
    const pr = await probeMiniToken(raw)
    return Object.assign({}, pr, { style: 'bare', mini: true })
  }
  // bearer 签发（APP 凭据）：H5 bearer 通道 + native 签名兜底
  let res = null
  try {
    res = await C.uaaH5Request('GET', C.EP_SIGN_DAY_INFO, raw, null, null, C.PROBE_BEARER_TIMEOUT_MS,
      { tokenStyle: 'bearer', retryMax: C.PROBE_HTTP_RETRY_MAX })
  } catch (e) { res = null }
  if (res && (C.isOk(res) || C.extractStatus(res, C.todayIso()) != null)) {
    return { ok: true, tokenInvalid: false, code: res.code, message: res.message || '', raw: res, style: 'bearer', mini: false }
  }
  if (res && (C.isTokenError(res) || C.looksAuthFailed(res))) {
    return { ok: false, tokenInvalid: true, code: res.code, message: res.message || '', raw: res, style: 'bearer', mini: false }
  }
  try {
    const probe = await C.nativeCall('GET', C.EP_CONTINUE_CARDS, raw, null, '', null, null,
      C.PROBE_MINI_TIMEOUT_MS, C.PROBE_HTTP_RETRY_MAX)
    const body = probe && probe.data
    if (body && C.isOk(body)) return { ok: true, tokenInvalid: false, code: body.code, message: '', raw: body, style: 'bearer', mini: false }
    if (body && C.isTokenError(body)) {
      return { ok: false, tokenInvalid: true, code: body.code, message: body.message || '', raw: body, style: 'bearer', mini: false }
    }
  } catch (e) {}
  return { ok: false, tokenInvalid: false, code: res && res.code, message: (res && res.message) || '探测无明确结论', raw: res, style: 'bearer', mini: false }
}

async function ensureToken(cred) {
  cred = cred || {}
  let cur = Object.assign({}, cred)
  let token = C.bareToken(cur.token)
  if (!token && cur.refreshToken) {
    const rr = await refreshToken(cur.refreshToken, cur.deviceId || '')
    if (rr.ok) {
      cur.token = rr.token
      if (rr.refreshToken) cur.refreshToken = rr.refreshToken
      if (rr.expireAt) cur.expireAt = rr.expireAt
      // 被动续期同步写回服务端新签的 refreshExpireAt，与服务端真实有效期保持一致；
      // 已取消独立的定时保活 checkTokenValid，凭据续期统一由业务链路完成。
      if (rr.refreshExpireAt) cur.refreshExpireAt = rr.refreshExpireAt
      const style = C.tokenStyleOf(rr.token)
      return { token: rr.token, cred: cur, refreshed: true, style: style, mini: style === 'bare' }
    }
  }
  if (!token) return { token: '', error: '凭证中没有 token', cred: cur, mini: false, style: 'none' }
  // 每次执行任务/查询前先探测当前签发形态与有效性，按形态决定后续执行路径
  const pr = await probeToken(token)
  const style = pr.style || C.tokenStyleOf(token)
  const mini = style === 'bare'
  if (pr.ok || !pr.tokenInvalid) {
    return { token: token, cred: cur, mini: mini, style: style, warn: pr.ok ? null : pr }
  }
  const rt = cur.refreshToken || '', did = cur.deviceId || ''
  // 有 refreshToken 就尝试续期：deviceId 为空时由服务端校验是否允许（绑定时已实测空串可用的场景需要放行）
  if (rt) {
    const rr = await refreshToken(rt, did)
    if (!rr.ok) {
      const why = (rr.raw && (rr.raw.message || rr.raw.code)) || ''
      return { token: '', cred: cur, mini: mini, style: style,
        error: mini
          ? ('小程序登录凭据已失效且 refreshToken 续期失败' + (why ? '（' + why + '）' : '') + '，请重新获取并导入')
          : ('token 已失效且续期失败(' + why + ')，请重新短信登录') }
    }
    const newCred = Object.assign({}, cur, { token: rr.token })
    if (rr.refreshToken) newCred.refreshToken = rr.refreshToken
    if (rr.expireAt) newCred.expireAt = rr.expireAt
    // 同步写回服务端新签的 refreshExpireAt，与服务端真实有效期保持一致
    if (rr.refreshExpireAt) newCred.refreshExpireAt = rr.refreshExpireAt
    // 续期后可能改变签发形态（如小程序 refresh 签发 bearer），重新确认再分派
    const pr2 = await probeToken(rr.token)
    const style2 = pr2.style || C.tokenStyleOf(rr.token)
    return { token: rr.token, cred: newCred, refreshed: true,
      style: style2, mini: style2 === 'bare', warn: pr2.ok ? null : pr2 }
  }
  return {
    token: '', cred: cur, mini: mini, style: style,
    error: friendlyTokenMessage(pr.code, pr.message, mini)
  }
}

// 导入前校验小程序登录凭据：token 失效时若有 refreshToken+deviceId 自动续期；
// 续期也失败才判 tokenInvalid。
async function probeCredential(token, opts) {
  opts = opts || {}
  const rt = String(opts.refreshToken || '').trim()
  const did = String(opts.deviceId || '').trim()
  const didCands = Array.isArray(opts.deviceIdCandidates) ? opts.deviceIdCandidates : []
  let raw = C.bareToken(token)
  if (!raw) return { ok: false, tokenInvalid: true, code: 'NO_TOKEN', message: '缺少 token' }
  if (raw.length < 8 || raw.length > 4096) return { ok: false, tokenInvalid: true, code: 'BAD_TOKEN', message: 'token 长度异常' }
  let pr = await probeToken(raw)
  let refreshed = null
  let matchedDid = did
  // token 失效必须续期；token 仍有效但 deviceId 缺失时，也用 refreshToken 实测验证一条配套设备指纹，
  // 避免落库后定时续期因 deviceId 为空而失效。候选按证据强度排序，命中即停，绝不做跨会话猜测落库。
  if (rt && (pr.tokenInvalid || !did)) {
    const tryDids = []
    function pushDid(v) {
      const s = String(v || '').trim()
      if (!s || s.length > 64 || tryDids.indexOf(s) >= 0 || tryDids.length >= 5) return
      tryDids.push(s)
    }
    if (pr.tokenInvalid) pushDid(did)
    didCands.forEach(pushDid)
    if (pr.tokenInvalid && !did && tryDids.length < 6) tryDids.push('') // 最后才试空 deviceId
    for (let i = 0; i < tryDids.length; i++) {
      const candDid = tryDids[i]
      const rr = await refreshToken(rt, candDid)
      if (!rr.ok || !rr.token) continue
      const nextRaw = C.bareToken(rr.token)
      const pr2 = await probeToken(nextRaw)
      if (pr2.ok || !pr2.tokenInvalid) {
        refreshed = rr
        matchedDid = candDid
        raw = nextRaw
        pr = pr2
        console.log('[probeCredential] token 已用 refreshToken 续期成功，deviceId尾号=' +
          String(candDid || '').slice(-4) + '，签发形态=' + (pr.style || C.tokenStyleOf(raw)))
        break
      }
    }
  }
  if (pr.tokenInvalid) {
    const extra = refreshed ? '' : (rt ? '，且 refreshToken 续期失败' : '')
    return { ok: false, tokenInvalid: true, code: pr.code || 'TOKEN_INVALID',
      message: friendlyTokenMessage(pr.code, pr.message, true) + extra }
  }
  let info = {}
  const probeData = pr.raw && pr.raw.data
  if (probeData && typeof probeData === 'object' && (probeData.id || probeData.mobile)) {
    info = {
      id: String(probeData.id || ''),
      mobile: String(probeData.mobile || probeData.phone || probeData.mobilePhone || ''),
      displayName: String(probeData.displayName || probeData.nickName || probeData.nickname || probeData.name || '')
    }
  } else {
    try {
      const r = await C.uaaH5Request('GET', C.EP_USER_INFO, raw, null, null, C.PROBE_BEARER_TIMEOUT_MS,
        { tokenStyle: 'raw', host: C.NATIVE_BASE, retryMax: C.PROBE_HTTP_RETRY_MAX })
      const d = r && r.data
      if (d && typeof d === 'object') {
        info = {
          id: String(d.id || ''),
          mobile: String(d.mobile || d.phone || d.mobilePhone || ''),
          displayName: String(d.displayName || d.nickName || d.nickname || d.name || '')
        }
      }
    } catch (e) {}
  }
  const style = pr.style || C.tokenStyleOf(raw)
  return {
    ok: true, tokenInvalid: false, code: pr.code || '', message: pr.message || '',
    warning: pr.ok ? '' : (pr.message || ''), info: info,
    style: style, mini: style === 'bare', tokenKind: style === 'bare' ? 'miniprogram' : 'app',
    token: raw, refreshed: !!refreshed, deviceId: refreshed ? matchedDid : did,
    refreshToken: (refreshed && refreshed.refreshToken) || rt,
    expireAt: refreshed && refreshed.expireAt,
    refreshExpireAt: refreshed && refreshed.refreshExpireAt
  }
}

// 粘贴 token 时按签发形态识别执行类型：裸 token → 小程序路径；bearer → APP 路径。
async function detectCredentialKind(token, opts) {
  opts = opts || {}
  const raw = C.bareToken(token)
  if (!raw) return 'none'
  const pr = await probeToken(raw)
  if (pr.ok) return pr.mini ? 'miniprogram' : 'app'
  if (pr.tokenInvalid) return opts.hintMini ? 'miniprogram' : 'app'
  return C.tokenStyleOf(raw) === 'bare' ? 'miniprogram' : 'app'
}

Object.assign(C, {
  buildCaptchaHtml,
  detectCredentialKind,
  ensureToken,
  friendlyTokenMessage,
  getSecurityConfig,
  loginByCode,
  parseTokens,
  probeCredential,
  probeMiniToken,
  probeToken,
  refreshToken,
  sendLoginSms,
  validateGeetest
})
