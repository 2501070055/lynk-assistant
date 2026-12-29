// miniprogram/utils/har.js — 手机领克APP 登录 HAR 解析
// 移植自 lynk_all_in_one.py 的 parse_login_har / parse_tokens / _is_mobile_app_entry。
var util = require('./util.js')
// 只认手机领克APP导出的 HAR：APP 原生网关域名 + CA_*SDK UA + 原生 X-Ca-Key(203760416)。

var APP_GATEWAY_HOSTS = [
  'app-services.lynkco.com.cn',
  'app-services.lynkco.com',
  'app-api-gw-toc.lynkco.com',
  'app-api-gw-toc.lynkco.com.cn'
]
var NATIVE_KEY = '203760416'
var LOGIN_URL_RE = /mobileCodeLogin|passwordLogin|sliding\/login|smsLogin|loginByMobile|\/auth\/login|\/auth\/mp\/uc\/mp-login/i

// base64 → UTF-8 字符串（小程序无 Buffer/atob，手动实现）
function base64DecodeUtf8(input) {
  var str = String(input || '').replace(/\s/g, '')
  var chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  var bytes = []
  var buf = 0
  var bits = 0
  for (var i = 0; i < str.length; i++) {
    var idx = chars.indexOf(str.charAt(i))
    if (idx === -1) {
      if (str.charAt(i) === '=') break
      continue
    }
    buf = (buf << 6) | idx
    bits += 6
    if (bits >= 8) {
      bits -= 8
      bytes.push((buf >> bits) & 0xff)
    }
  }
  var out = ''
  var j = 0
  while (j < bytes.length) {
    var b = bytes[j]
    if (b < 0x80) { out += String.fromCharCode(b); j += 1 }
    else if (b >= 0xc0 && b < 0xe0 && j + 1 < bytes.length) {
      out += String.fromCharCode(((b & 0x1f) << 6) | (bytes[j + 1] & 0x3f)); j += 2
    } else if (b >= 0xe0 && b < 0xf0 && j + 2 < bytes.length) {
      out += String.fromCharCode(((b & 0x0f) << 12) | ((bytes[j + 1] & 0x3f) << 6) | (bytes[j + 2] & 0x3f)); j += 3
    } else if (b >= 0xf0 && j + 3 < bytes.length) {
      var cp = ((b & 0x07) << 18) | ((bytes[j + 1] & 0x3f) << 12) | ((bytes[j + 2] & 0x3f) << 6) | (bytes[j + 3] & 0x3f)
      var c = cp - 0x10000
      out += String.fromCharCode(0xd800 + (c >> 10), 0xdc00 + (c & 0x3ff)); j += 4
    } else { out += String.fromCharCode(b); j += 1 }
  }
  return out
}

function hostOf(url) {
  try {
    var rest = String(url).split('://')[1] || ''
    return rest.split('/')[0].split(':')[0].toLowerCase()
  } catch (e) { return '' }
}

// 判断条目是否由手机领克APP发出
function isMobileAppEntry(entry) {
  var req = entry.request || {}
  var host = hostOf(req.url || '')
  var headers = {}
  ;(req.headers || []).forEach(function (h) {
    if (h && h.name) headers[String(h.name).toLowerCase()] = String(h.value || '')
  })
  var ua = headers['user-agent'] || ''
  var xca = headers['x-ca-key'] || ''
  var hostOk = APP_GATEWAY_HOSTS.some(function (h) { return host === h || host.indexOf('.' + h) >= 0 })
  if (!hostOk) return { ok: false, reason: '域名非APP网关(' + (host || '未知') + ')' }
  var uaU = ua.toUpperCase()
  if (!(uaU.indexOf('CA_') === 0 && uaU.indexOf('SDK') >= 0)) return { ok: false, reason: 'UA非APP SDK(' + ua.slice(0, 36) + ')' }
  if (xca && xca !== NATIVE_KEY) return { ok: false, reason: 'X-Ca-Key非APP原生(' + xca + ')' }
  return { ok: true, reason: '' }
}

// 解析 HAR entry 的响应体 JSON（支持 base64）
function responseJson(entry) {
  var resp = entry.response || {}
  if (resp.status !== 200) return null
  var content = resp.content || {}
  var text = content.text
  if (typeof text !== 'string' || text.length > 2000000) return null
  try {
    if (content.encoding === 'base64') text = base64DecodeUtf8(text)
    else if (content.encoding) return null
    var v = JSON.parse(text)
    return (v && typeof v === 'object') ? v : null
  } catch (e) { return null }
}

// 递归提取 token / refreshToken / deviceId / expireAt / refreshExpireAt
function extractTokens(data) {
  var token = '', refresh = '', device = '', expire = null, refreshExpire = null
  function walk(o, depth) {
    if (!o || typeof o !== 'object' || depth > 12) return
    Object.keys(o).forEach(function (k) {
      var kl = String(k).toLowerCase()
      var v = o[k]
      if ((kl === 'token' || kl === 'accesstoken') && typeof v === 'string' && v.length > 20 && !token) token = v
      else if (kl === 'refreshtoken' && typeof v === 'string' && v.length > 20 && !refresh) refresh = v
      else if (kl === 'deviceid' && !device) {
        if (v != null && String(v).trim().toLowerCase() !== '' && String(v).trim().toLowerCase() !== 'none' && String(v).trim().toLowerCase() !== 'null') device = String(v)
      } else if (kl === 'expireat' && expire == null) expire = v
      else if ((kl === 'refreshexpireat' || kl === 'refreshtokenexpireat' || kl === 'refreshexpiretime') && refreshExpire == null) refreshExpire = v
      walk(v, depth + 1)
    })
  }
  walk(data, 0)
  return {
    token: token, refreshToken: refresh, deviceId: device,
    expireAt: expire, refreshExpireAt: refreshExpire
  }
}

function uniq(arr) {
  var out = []
  arr.forEach(function (x) { if (out.indexOf(x) < 0) out.push(x) })
  return out
}

// 到期时间统一转毫秒（兼容秒/毫秒时间戳）
function toMs(v) {
  if (v == null || v === '') return 0
  var n = Number(v)
  if (!n) return 0
  return n < 1e12 ? n * 1000 : n
}

// 一份凭据的有效期：优先 refreshToken 到期时间，其次 accessToken 到期时间
function expiryOf(tks) {
  return Math.max(toMs(tks && tks.refreshExpireAt), toMs(tks && tks.expireAt))
}

// 主入口：解析 HAR 文本
// 返回 { ok, tokens, loginUrl, entries, candidates, usedRefresh }，失败抛 Error
function parseLoginHar(text) {
  if (typeof text !== 'string' || !text.trim()) throw new Error('HAR 内容为空')
  if (text.length > 20 * 1024 * 1024) throw new Error('HAR 文件过大（超过 20MB）')
  var data
  try { data = JSON.parse(text) } catch (e) { throw new Error('HAR 不是合法的 JSON 文件') }
  var logObj = data.log || data
  var entries = (logObj && logObj.entries) || []
  if (!entries.length) throw new Error('HAR 里没有任何请求条目')

  var loginCands = [], refreshCands = [], rejected = []
  entries.forEach(function (e) {
    var req = e.request || {}
    var url = String(req.url || '')
    var body = responseJson(e)
    if (!body) return
    if (LOGIN_URL_RE.test(url) || /\/refresh/i.test(url)) {
      var chk = isMobileAppEntry(e)
      if (!chk.ok) { rejected.push(chk.reason); return }
      var tks = extractTokens(body)
      if (!tks.token) return
      var rec = { url: url, tokens: tks, raw: body }
      if (/\/refresh/i.test(url)) refreshCands.push(rec)
      else loginCands.push(rec)
    }
  })

  if (!loginCands.length && !refreshCands.length) {
    if (rejected.length) {
      throw new Error('该 HAR 不是【手机领克APP】导出的登录过程，已拒绝导入。（识别到的非APP来源：' + uniq(rejected).join('；') + '）请用手机领克APP抓包登录，确保请求走 app-services.lynkco.com.cn 且 UA 为 CA_iOS_SDK / CA_Android_SDK。')
    }
    throw new Error('未找到成功的登录应答：HAR 需包含手机领克APP的 mobileCodeLogin / sliding/login 或 refresh 成功响应（响应体含 token/refreshToken）。请重新抓取登录过程。')
  }

  // 把所有候选（登录应答 + refresh 应答）按「有效期长的那个」排序，取最长的一份。
  // refreshToken 到期时间更能代表凭据可用时长，故以 expiryOf（refresh 优先）为准。
  var allCands = loginCands.concat(refreshCands)
  allCands.sort(function (a, b) { return expiryOf(b.tokens) - expiryOf(a.tokens) })
  var chosen = allCands[0]
  var tokens = {}
  Object.keys(chosen.tokens).forEach(function (k) { tokens[k] = chosen.tokens[k] })
  // 有效性检测：有效期必须晚于当前时间；完全没有到期字段的凭据视为无效。
  var chosenExpiry = expiryOf(chosen.tokens)
  var valid = chosenExpiry > Date.now()
  var validReason = valid ? '' :
    (chosenExpiry ? '凭据已过期（到期 ' + util.fmtTime(chosenExpiry) + '）' : 'HAR 中未包含有效的到期时间字段')
  tokens.expireAtMs = toMs(tokens.expireAt)
  tokens.refreshExpireAtMs = toMs(tokens.refreshExpireAt)
  // 从 centerUserInfoDto 补 accountId / mobile / deviceId / displayName
  var raw = chosen.raw
  var containers = [raw]
  if (raw.data && typeof raw.data === 'object') containers.push(raw.data)
  var info = {}
  for (var ci = 0; ci < containers.length && !info.id; ci++) {
    var c = containers[ci]
    ;['centerUserInfoDto', 'userInfo', 'user'].forEach(function (k) {
      if (!info.id && c[k] && typeof c[k] === 'object') info = c[k]
    })
  }
  if (info.id && !tokens.accountId) tokens.accountId = String(info.id)
  // 解析阶段保留明文手机号入库（展示层用 maskMobile 脱敏），避免把打码值写进云端配置
  if (info.mobile) tokens.mobile = String(info.mobile).trim()
  if (info.deviceId && !tokens.deviceId) tokens.deviceId = String(info.deviceId)
  if (info.displayName) tokens.displayName = String(info.displayName)
  tokens.source = 'import-login-har'
  return {
    ok: true,
    valid: valid,
    validReason: validReason,
    chosenExpiry: chosenExpiry,
    tokens: tokens,
    loginUrl: chosen.url,
    entries: entries.length,
    candidates: allCands.length,
    usedRefresh: !loginCands.length,
    pickedLongest: true
  }
}

// ===== 小程序登录凭据解析 =====
// 小程序登录得到的是裸 UUID token（无 refreshToken/deviceId），可能来自：
//  1) 直接粘贴 token 字符串（由页面处理，不走这里）
//  2) 小程序抓包 HAR：/wx-miniprogram/ 或 mp-login 登录/用户接口响应中的 token/accessToken
var MINI_URL_RE = /wx-miniprogram|mp-login|mpLogin|miniprogram|wxa|wechat.*login|login.*wechat|\/auth\/user\/|\/auth\/login\/refresh/i
var MINI_UA_RE = /miniprogram|micromessenger/i
var UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function isUuidLike(s) {
  return UUID_RE.test(String(s || '').trim())
}

// 从小程序响应 JSON 递归提取 token 与用户信息
function extractMiniCred(data) {
  var token = '', mobile = '', displayName = '', userId = ''
  function walk(o, depth) {
    if (!o || typeof o !== 'object' || depth > 12) return
    Object.keys(o).forEach(function (k) {
      var kl = String(k).toLowerCase()
      var v = o[k]
      if (!token && (kl === 'token' || kl === 'accesstoken') && typeof v === 'string') {
        var s = v.trim()
        if (s.length >= 16 && s.length <= 4096 && s.toLowerCase().indexOf('refresh') < 0) token = s
      } else if (!mobile && (kl === 'mobile' || kl === 'phone' || kl === 'mobilephone') &&
        (typeof v === 'string' || typeof v === 'number') && /^1\d{10}$/.test(String(v).trim())) {
        mobile = String(v).trim()
      } else if (!displayName && (kl === 'displayname' || kl === 'nickname' || kl === 'nickname') &&
        typeof v === 'string' && v.trim()) {
        displayName = v.trim()
      } else if (!userId && (kl === 'userid' || kl === 'accountid') &&
        (typeof v === 'string' || typeof v === 'number') && String(v).trim()) {
        userId = String(v).trim()
      }
      walk(v, depth + 1)
    })
  }
  walk(data, 0)
  var tks = extractTokens(data)
  return { token: token, mobile: mobile, displayName: displayName, userId: userId,
    refreshToken: tks.refreshToken, deviceId: tks.deviceId,
    expireAt: tks.expireAt, refreshExpireAt: tks.refreshExpireAt }
}

function queryParamsOf(url) {
  var out = {}
  var q = String(url || '').split('?')[1] || ''
  q.split('&').forEach(function (seg) {
    if (!seg) return
    var i = seg.indexOf('=')
    var k = decodeURIComponent(i < 0 ? seg : seg.slice(0, i)).toLowerCase()
    var v = i < 0 ? '' : decodeURIComponent(seg.slice(i + 1))
    out[k] = v
  })
  return out
}

// 解析小程序抓包 HAR：扫描所有成功响应，找 token 与 refreshToken（优先小程序相关 URL / UA）
function parseMiniProgramHar(text) {
  if (typeof text !== 'string' || !text.trim()) throw new Error('HAR 内容为空')
  if (text.length > 20 * 1024 * 1024) throw new Error('HAR 文件过大（超过 20MB）')
  var data
  try { data = JSON.parse(text) } catch (e) { throw new Error('HAR 不是合法的 JSON 文件') }
  var logObj = data.log || data
  var entries = (logObj && logObj.entries) || []
  if (!entries.length) throw new Error('HAR 里没有任何请求条目')

  var cands = []
  entries.forEach(function (e) {
    var req = e.request || {}
    var url = String(req.url || '')
    var headers = {}
    ;(req.headers || []).forEach(function (h) {
      if (h && h.name) headers[String(h.name).toLowerCase()] = String(h.value || '')
    })
    var ua = headers['user-agent'] || ''
    // 明确是 APP SDK 的请求不当作小程序凭据
    if (/^CA_.*SDK/i.test(ua)) return
    var body = responseJson(e)
    if (!body) return
    var c = extractMiniCred(body)
    if (!c.token) return
    // refresh 接口常把 refreshToken/deviceId 放在 URL query 中
    var qs = queryParamsOf(url)
    var refreshToken = c.refreshToken || qs.refreshtoken || ''
    var deviceId = c.deviceId || qs.deviceid || ''
    var score = 0
    if (MINI_URL_RE.test(url)) score += 2
    if (MINI_UA_RE.test(ua)) score += 1
    if (isUuidLike(String(c.token).replace(/^bearer/i, ''))) score += 1
    if (refreshToken && deviceId) score += 3 // 可自动续期的凭据优先
    cands.push({ url: url, token: c.token, mobile: c.mobile, displayName: c.displayName,
      userId: c.userId, refreshToken: refreshToken, deviceId: deviceId,
      expireAt: c.expireAt, refreshExpireAt: c.refreshExpireAt,
      score: score, raw: body })
  })

  if (!cands.length) {
    throw new Error('未在小程序 HAR 中找到登录 token（需包含 /wx-miniprogram/ 或 mp-login 等接口的成功响应，响应体含 token/accessToken）')
  }
  // 优先小程序特征最明显的条目；同分取靠后（登录流程后段响应）
  cands.sort(function (a, b) { return a.score - b.score })
  var ordered = cands.slice().reverse()
  var chosen = ordered[0]
  if (chosen.score < 2) {
    throw new Error('该 HAR 缺少小程序登录特征（/wx-miniprogram/ 接口或小程序 UA），如确认是裸 token 请直接粘贴到输入框')
  }
  // 去重候选 token 列表：云端按此顺序逐个探测，避免 HAR 内多个 token 时选错
  var seen = {}, tokenCands = []
  ordered.forEach(function (c) {
    var t = String(c.token || '').trim()
    if (!t || seen[t]) return
    seen[t] = 1
    tokenCands.push({ token: t, url: c.url, score: c.score,
      mobile: c.mobile, displayName: c.displayName, userId: c.userId,
      refreshToken: c.refreshToken, deviceId: c.deviceId,
      expireAt: c.expireAt, refreshExpireAt: c.refreshExpireAt })
  })
  return {
    ok: true,
    source: 'miniprogram-har',
    token: chosen.token,
    tokenMask: mask(chosen.token),
    mobile: chosen.mobile,
    displayName: chosen.displayName,
    userId: chosen.userId,
    refreshToken: chosen.refreshToken,
    deviceId: chosen.deviceId,
    expireAt: chosen.expireAt,
    refreshExpireAt: chosen.refreshExpireAt,
    loginUrl: chosen.url,
    entries: entries.length,
    candidates: tokenCands.slice(0, 8),
    candidateCount: tokenCands.length
  }
}

function mask(s) {
  s = s || ''
  return s.length > 8 ? (s.slice(0, 4) + '****' + s.slice(-4)) : (s ? '****' : '')
}

// 展示层手机号脱敏：明文 11 位 → 138****8000；已是脱敏值（含 *）或空值原样返回，避免二次打码
function maskMobile(m) {
  var s = String(m || '').trim()
  if (!s) return ''
  if (s.indexOf('*') >= 0) return s
  return s.length >= 7 ? (s.slice(0, 3) + '****' + s.slice(-4)) : s
}

// ===== 统一凭据 HAR 解析：自动识别「小程序登录」与「APP 登录」 =====
function isMiniLoginEntry(e) {
  var req = e.request || {}
  var url = String(req.url || '')
  var headers = {}
  ;(req.headers || []).forEach(function (h) {
    if (h && h.name) headers[String(h.name).toLowerCase()] = String(h.value || '')
  })
  var sweet = headers['sweet_security_info'] || ''
  if (/\/auth\/mp\/uc\/mobile-login/i.test(url)) return true
  if (hostOf(url) === 'lynkco-user-api.geely.com' && /miniprogram/i.test(sweet)) return true
  if (headers['xweb_xhr'] && /servicewechat\.com/i.test(headers['referer'] || '')) return true
  return false
}

function parseMiniLoginHar(text) {
  if (typeof text !== 'string' || !text.trim()) throw new Error('HAR 内容为空')
  var data
  try { data = JSON.parse(text) } catch (e) { throw new Error('HAR 不是合法的 JSON 文件') }
  var logObj = data.log || data
  var entries = (logObj && logObj.entries) || []
  if (!entries.length) throw new Error('HAR 里没有任何请求条目')
  var cands = []
  entries.forEach(function (e) {
    if (!isMiniLoginEntry(e)) return
    var body = responseJson(e)
    if (!body) return
    var tks = extractTokens(body)
    if (!tks.token) return
    var d = body.data || body
    var info = d.centerUserInfoDto || d.userInfo || d.userInfoDto || {}
    // 明文手机号用于入库与云端探测关联；展示层再经 maskMobile 脱敏
    var mobile = String(info.mobile || tks.mobile || '').trim()
    tks.mobile = mobile
    tks.displayName = String(info.displayName || info.nickName || '')
    tks.accountId = String(info.id || '')
    if (info.deviceId && !tks.deviceId) tks.deviceId = String(info.deviceId)
    cands.push({ url: String((e.request || {}).url || ''), tokens: tks, raw: body })
  })
  if (!cands.length) {
    throw new Error('未找到小程序登录成功响应（/auth/mp/uc/mobile-login，响应含 centerTokenDto.token）')
  }
  cands.sort(function (a, b) { return expiryOf(b.tokens) - expiryOf(a.tokens) })
  var chosen = cands[0]
  var expiry = expiryOf(chosen.tokens)
  var valid = expiry > Date.now()
  var tokens = {}
  Object.keys(chosen.tokens).forEach(function (k) { tokens[k] = chosen.tokens[k] })
  tokens.expireAtMs = toMs(tokens.expireAt)
  tokens.refreshExpireAtMs = toMs(tokens.refreshExpireAt)
  tokens.source = 'miniprogram-har'
  return {
    ok: true,
    valid: valid,
    validReason: valid ? '' : '凭据已过期（到期 ' + util.fmtTime(expiry) + '）',
    source: 'miniprogram-har',
    sourceLabel: '小程序 HAR',
    tokens: tokens,
    loginUrl: chosen.url,
    entries: entries.length,
    candidates: cands.length
  }
}

// 统一入口：优先小程序登录 HAR → 小程序其它接口 HAR → 手机领克 APP HAR
function parseCredentialHar(text) {
  try { return parseMiniLoginHar(text) } catch (e) {}
  try {
    var r = parseMiniProgramHar(text)
    return {
      ok: true,
      valid: true,
      validReason: '',
      source: 'miniprogram-har',
      sourceLabel: '小程序 HAR',
      tokens: {
        token: r.token, refreshToken: r.refreshToken || '', deviceId: r.deviceId || '',
        mobile: r.mobile || '', displayName: r.displayName || '', accountId: r.userId || '',
        expireAt: r.expireAt || 0, refreshExpireAt: r.refreshExpireAt || 0,
        source: 'miniprogram-har'
      },
      loginUrl: r.loginUrl,
      entries: r.entries,
      candidates: (r.candidates || []).length
    }
  } catch (e) {}
  return Object.assign(parseLoginHar(text), { source: 'import-login-har', sourceLabel: 'APP HAR' })
}

module.exports = {
  parseLoginHar: parseLoginHar,
  parseMiniProgramHar: parseMiniProgramHar,
  parseMiniLoginHar: parseMiniLoginHar,
  parseCredentialHar: parseCredentialHar,
  extractTokens: extractTokens,
  isUuidLike: isUuidLike,
  mask: mask,
  maskMobile: maskMobile
}
