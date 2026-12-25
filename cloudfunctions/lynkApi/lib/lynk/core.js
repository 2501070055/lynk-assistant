// lib/lynk/core.js — lynk.js 按域拆分模块（core）

// lynk.js — 领克原生接口核心模块
// 完整移植自 lynk_all_in_one.py（v2.0.0），两套签名 + 短信登录 + 签到 + 状态查询。
//
// 关键（踩坑记录）：
//  1) 有「native(203760416)」与「h5(204644386)」两套网关密钥。
//     - 登录/极验/发短信/refresh/签到/大部分状态查询走 native
//     - h5 仅作状态查询兜底
//  2) refresh 接口不用 HMAC 签名，用 `Authorization: APPCODE <appCode>` 头鉴权，
//     域名是 app-services.lynkco.com.cn（不是 geely）。这是之前一直 400/403 的根因。
//  3) native 签名串包含 HTTP GMT Date 头，且 token 以 `bearer` 前缀（中间无空格）
//     参与签名；签名头列表固定 IOS_SIGNATURE_HEADERS。
const https = require('https')
const crypto = require('crypto')
const { HTTP_TIMEOUT_MS, HTTP_RETRY_MAX, HTTP_RETRY_DELAY_MS, HTTP_RETRY_TIMEOUT_MS,
  POLL_INTERVAL_MS, POLL_MAX_ATTEMPTS, WRITE_REPLAY_MAX, WRITE_REPLAY_DELAY_MS,
  REFRESH_H5_TIMEOUT_MS, REFRESH_HTTP_RETRY_MAX,
  PROBE_MINI_TIMEOUT_MS, PROBE_BEARER_TIMEOUT_MS, PROBE_HTTP_RETRY_MAX } = require('../constants.js')

// ---------- 常量 ----------
const NATIVE_KEY = '203760416'
const NATIVE_SECRET = 'e1msl9aqd101gfcjpo873hrs5jg752og'
const H5_KEY = '204644386'
const H5_SECRET = 'QCl7udM3PB9cOIOwquwPglikFQnzJRsX'
const APP_CODE = '3fa3314998bd4195a9fe2df3e85e6a12'

const NATIVE_BASE = 'app-services.lynkco.com.cn'
const API_BASE = 'app-api-gw-toc.lynkco.com'

const REFRESH_URL = '/auth/login/refresh'
const EP_SECURITY_CONFIG = '/auth/v1/security/config'
const EP_GEETEST_VALIDATE = '/auth/v1/security/geeTestV4/validate'
const EP_SEND_SMS = '/auth/login/sliding/sendSms'
const EP_MOBILE_LOGIN = '/auth/login/mobileCodeLogin'

const EP_ENERGY = '/app/energy/myEnergy'
const EP_GROWTH = '/app/energy/my/growth'
const EP_TASKS = '/up/api/v1/userReward/getTaskList'

// 安全签到 / 补签 / 月度日历（参照 STlxx-lin/lynkco-assistant 2026-12 协议）
// - 原生 Android 渠道（203760416 + SWGeelyCode）仅放行 /app/signature/secret 与 /up/api/v1/user/sign/*
// - 安全签到：先拉 KeyVault SIGN_IN 动态密钥，再带 X-Signature 调 /up/api/v1/user/sign/upgrade/secured；
//   返回 40002 表示动态密钥轮转，重新拉取后重试一次；失败再降级旧版 /up/api/v1/user/sign/upgrade
// - 月度日历 / 补签卡 / 领券中心：UAA H5 渠道（204644386）+ bearer token
const EP_SIGN_SECRET = '/app/signature/secret'
const EP_SIGN_SECURED = '/up/api/v1/user/sign/upgrade/secured'
const EP_SIGN_UPGRADE = '/up/api/v1/user/sign/upgrade'
const EP_SIGN_DAY_INFO = '/up/api/v1/user/sign/day/info'
const EP_SIGN_INFO = '/up/api/v1/user/sign/sign/info'
const EP_SIGN_SUPPLEMENT = '/up/api/v1/user/sign/supplementSign'
const EP_CONTINUE_CARDS = '/up/api/v1/userReward/getContinueDaysAndSignCard'
const SIGN_IN_SCENE_CODE = 'SIGN_IN'
const SIGN_IN_SCENE_PARAMS = '{"path":"/sign/upgrade/secured"}'
const ANDROID_APPCODE = 'SWGeelyCode'
const ANDROID_UA = 'ALIYUN-ANDROID-UA'

// 领券中心：全部 POST {}，只领免费券，强制跳过 Co 积分券
const EP_COUPON_TYPES = '/app/coupon/type/list'
const EP_COUPON_LIST = '/app/coupon/list'
const EP_COUPON_RECEIVE = '/app/coupon/receive'

// 分享任务（移植自 lynk_all_in_one.py，2026-12-17 实测协议分享 +5 能量体跑通）
const EP_EXPLORE_SQUARE_INDEX = '/app/explore/home-page/square/index2'   // 探索广场文章流
const EP_ARTICLE_CONTENT = '/app/explore/home-page/article/content/'      // 文章详情（拼 id，query typeCode=content）
const EP_GET_SHARE_CODE = '/app/v1/task/getShareCode'                    // 取一次性 shareCode（H5 通道）
const EP_SHARE_REPORTING = '/app/v1/task/shareReporting'                 // 点击方匿名上报（加分动作）
const H5_SHARE_ORIGIN = 'https://h5.lynkco.com'                          // 上报落地页 Origin
const SHARE_ORIGIN = 'https://app.lynkco.com'                            // getShareCode 真机 Origin
const SHARE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 x-cordova-platform/ios cordova-6 appVersionCode/4.3.3 appVersionName/40303087'
const SHARE_APP_VERSION = '4.3.3'
const SHARE_APP_ID = '59701c08ed454a43a9b'
const SHARE_ACL_APP = 'BUYER'
const EXPLORE_SQUARE_SORT = 'hot'
const EXPLORE_SQUARE_PAGE_COUNT = 5
const SHARE_PAGE_URL = 'https://h5.lynkco.com/app-h5/dist/web/pages/exploration/article/index.html'

// 领地伙伴打卡（移植自 lynk_all_in_one.py 2026-12-19 版，UAA H5 通道 204644386 + bearer token）
// 实机验证：提交 /app/evaluate/partner/clockIn 后 taskId=11 立即完成，能量体 +2 到账。
const EP_PARTNER_ACTIVE = '/app/evaluate/partner/clockIn/rule/active'   // 活动开启校验 GET
const EP_PARTNER_LIST = '/app/explore/partner/list'                     // 门店列表 GET -> data.items[]
const EP_PARTNER_DETAIL = '/app/explore/partner/detail'                 // 门店详情 GET -> 经纬度/区域码
const EP_PARTNER_CHECK = '/app/evaluate/partner/clockIn/rule/check'     // 当日打卡资格 GET -> data.available
const EP_PARTNER_CONTACT = '/app/evaluate/partner/contact'              // 评分维度 GET
const EP_PARTNER_CLOCKIN = '/app/evaluate/partner/clockIn'              // 提交打卡 POST（风控头 risk_type:3）
const EP_GROWTH_COUNT = '/wx-miniprogram/v2/user/manage/all/count'      // 能量体 growth（打卡奖励看这里，不是 Co 积分）
const EP_GROWTH_FLOW = '/app/energy/growth/flow'                        // 能量体流水（businessName=打卡领地伙伴）
const PARTNER_SCAN_PAGE = 'https://h5.lynkco.com/app-h5/dist/web/pages/club/partners/publishEval/page-publish-eval.html'
const PARTNER_UA = 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36'
const PARTNER_ORIGIN = 'https://h5.lynkco.com'
const PARTNER_REFERER = 'https://h5.lynkco.com/lynkco3-cordova/index.html'

// 文章评论（移植自 lynk_all_in_one.py 2026-12-19 版，UAA H5 通道 204644386 + bearer token）
// 对应任务 taskId=2011（评论加精 +2 能量体）/ taskId=14（Co积分）。评论接口无风控头，
// 只需 H5 签名 + token。普通评论发布本身不加能量，"评论加精"由服务端判定。
const EP_COMMENT_CREATE = '/app/explore/home-page/comment/create'   // 发表评论 POST
const COMMENT_JUMP_URL = 'pages/exploration/article/index.js?pageCode=LYNKCO_APP_1019&id={id}'

// ===== 新版参考仓库（your-github-username/lynk-assistant）接口与小程序登录凭据兼容常量 =====
// 小程序登录凭据为裸 UUID token：H5 通道默认裸 token，partner 通道 bearer 失败回退裸 token；
// 能量体/券数量查询同时兼容 APP（/app/setUp/all/count，裸 token）与小程序（/wx-miniprogram/...，bearer）两个路径。
const EP_USER_COUNT = '/app/setUp/all/count'
const EP_USER_COUNT_MINI = '/wx-miniprogram/v2/user/manage/all/count'
const EP_USER_SELF_MINI = '/wx-miniprogram/setUp/user/self/info'
const EP_USER_INFO = '/auth/user/info'
const EP_TASK_STATUS_ENERGY = '/up/api/v1/user/collection/detail/energy'
const EP_TASK_STATUS_POINT = '/up/api/v1/user/collection/detail/point'
const EP_SHARE_REPORTING_TYPE = '/app/v1/task/reporting'
const EP_SHARE_COUNT_ADD = '/app/explore/home-page/article/countingservice/add'
const EP_EXPLORE_LIST_V3 = '/app/explore/home-page/v3/list'
const EP_SIGN_LEGACY = '/up/api/v1/user/sign'
const EP_SIGN_LEGACY_UPGRADE = '/up/api/v1/user/sign/upgrade'
const DEFAULT_SHARE_CONTENT_ID = '2072260486405246976'
const TASK_ID_SHARE = '10'
const MINI_TOKEN_SOURCE_RE = /^miniprogram/i

const IOS_SIGNATURE_HEADERS = 'X-Ca-Key,X-Ca-Nonce,X-Ca-Signature-Method,X-Ca-Timestamp,X-Ca-Version,token'
const H5_SIGNATURE_HEADERS = 'X-Ca-Key,X-Ca-Timestamp,X-Ca-Nonce,X-Ca-Signature-Method'
const UA = 'CA_iOS_SDK_2.0'
const APP_VERSION = '4.2.8'
const APP_BUILD = '40208072'
const DEVICE_MODEL = 'iPhone 15 Pro'
const OS_VERSION = '27.0.1'
const TENANT_ID = '569001643002'
const SCENE_SEND_SMS = 'mobileLoginSendsms'

// ---------- 通用工具 ----------
function fmtGmt() { return new Date().toUTCString() }
function normToken(token) {
  token = (token || '').trim()
  return token.toLowerCase().startsWith('bearer') ? token : ('bearer' + token)
}
// H5 裸 token 通道：不主动添加 bearer 前缀，按服务端签发形态原样发送。
// 注意：/auth/login/refresh 签发的 token 自带 bearer 前缀，服务端按完整字符串校验，
// 若在这里剥掉前缀会导致续期后所有接口报 uaa.oauthAccessToken.not.exist。
function bareToken(token) {
  return String(token == null ? '' : token).trim()
}
// 参考脚本 normalize_token：只剥真正的 bearer<token> 前缀，不误伤 bearer-xxx 占位串
function rawToken(token) {
  let s = String(token == null ? '' : token).trim()
  if (s.slice(0, 6).toLowerCase() === 'bearer' && (s.length === 6 || s.charAt(6) !== '-')) {
    s = s.slice(6).trim()
  }
  return s
}
function isOk(resp) {
  return String(resp && resp.code) === '200' || String(resp && resp.code) === 'success' || resp && resp.success === true
}
function isTokenError(resp) {
  const code = String((resp && resp.code) || '').toLowerCase()
  const msg = String((resp && (resp.message || resp.msg)) || '').toLowerCase()
  const blob = code + ' ' + msg
  return code === '401' || blob.indexOf('not.exist') >= 0 || blob.indexOf('invalid') >= 0 ||
    blob.indexOf('expire') >= 0 || blob.indexOf('crowded') >= 0 || blob.indexOf('oauthaccesstoken') >= 0
}
// 参考脚本 looks_auth_failed：token 形态不匹配导致的鉴权失败（用于 bearer/bare 自动回退）
function looksAuthFailed(resp) {
  if (!resp) return false
  const code = String(resp.code == null ? '' : resp.code).toLowerCase()
  const msg = String(resp.message || resp.msg || '').toLowerCase()
  const blob = code + ' ' + msg
  return code === '401' || code === 'http_401' || blob.indexOf('user-login-invalid-expired') >= 0 ||
    blob.indexOf('invalid_expired') >= 0 || blob.indexOf('oauthaccesstoken.not.exist') >= 0 ||
    isTokenError(resp)
}
function isUuidLike(s) {
  return /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i.test(String(s || ''))
}
function isJwtLike(s) {
  return /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(String(s || ''))
}
// 当前 token 的签发形态（与来源无关）：
// 带 bearer 前缀 → APP 凭据执行路径；裸 token → 小程序凭据执行路径。
// refreshToken 签发的 token 可能自带 bearer 前缀，必须按完整字符串使用。
function tokenStyleOf(token) {
  const s = bareToken(token)
  return (s.slice(0, 6).toLowerCase() === 'bearer' && (s.length === 6 || s.charAt(6) !== '-')) ? 'bearer' : 'bare'
}
// 凭据形态：按当前 token 的签发形态判定，不再依赖 source 标记
function tokenKind(token, source) {
  const r = rawToken(token)
  if (!r) return 'none'
  return tokenStyleOf(token) === 'bare' ? 'miniprogram' : (isJwtLike(r) ? 'jwt' : 'app')
}
// 是否按小程序登录凭据执行：当前 token 为裸 token（无 bearer 前缀）
function isMiniCred(cred) {
  if (!cred) return false
  const t = bareToken(cred.token || cred.accessToken)
  return !!t && tokenStyleOf(t) === 'bare'
}
function mask(s) {
  if (!s) return '(空)'
  s = String(s)
  return s.length > 24 ? s.slice(0, 12) + '...' + s.slice(-6) : s
}

// ---------- native 签名（203760416）----------
// 复刻 iOS 原生网关 HmacSHA256：签名串 = METHOD\n accept\n md5\n contentType\n date\n headers...\n path[?query]
function nativeSign(method, path, token, body, query, accept, contentType, opts) {
  accept = accept || 'application/json'
  contentType = contentType || 'application/json; charset=UTF-8'
  if (accept === 'application/json' && arguments.length < 7) accept = 'application/json'
  const nonce = crypto.randomUUID().toUpperCase()
  const ts = String(Date.now())
  const dateStr = fmtGmt()
  const md5 = body ? crypto.createHash('md5').update(body, 'utf8').digest('base64') : ''
  const items = [
    ['X-Ca-Key', NATIVE_KEY],
    ['X-Ca-Nonce', nonce],
    ['X-Ca-Signature-Method', 'HmacSHA256'],
    ['X-Ca-Timestamp', ts],
    ['X-Ca-Version', '1'],
    // 小程序凭据（opts.bareToken）用裸 token；其余保持历史 bearer 形态；空 token 保持旧行为
    ['token', token ? ((opts && opts.bareToken) ? bareToken(token) : normToken(token)) : normToken(token)]
  ]
  let parts = [method.toUpperCase(), '\n', accept, '\n', md5, '\n', contentType, '\n', dateStr, '\n']
  items.forEach(function (kv) { parts.push(kv[0] + ':' + kv[1], '\n') })
  parts.push(path)
  if (query) {
    const qs = Object.keys(query).sort().filter(function (k) { return query[k] != null && query[k] !== '' })
      .map(function (k) { return k + '=' + query[k] }).join('&')
    if (qs) parts.push('?' + qs)
  }
  const sig = crypto.createHmac('sha256', NATIVE_SECRET).update(parts.join(''), 'utf8').digest('base64')
  const h = {}
  items.forEach(function (kv) { h[kv[0]] = kv[1] })
  Object.assign(h, {
    'x-ca-signature-headers': IOS_SIGNATURE_HEADERS,
    'x-ca-signature': sig,
    'accept': accept,
    'content-type': contentType,
    'date': dateStr,
    'User-Agent': UA,
    'appVersionCode': APP_VERSION,
    'appVersionName': APP_BUILD,
    'publicPlatform': 'iOS'
  })
  if (md5) h['content-md5'] = md5
  return h
}

function deviceHeaders(deviceId, token) {
  const h = {
    'gl_dev_name': 'iPhone', 'gl_dev_model': DEVICE_MODEL, 'gl_dev_brand': 'Apple',
    'gl_dev_platform': 'iOS', 'gl_os_version': OS_VERSION,
    'gl_app_version': APP_VERSION, 'gl_app_build': APP_BUILD
  }
  if (deviceId) h['gl_dev_id'] = deviceId
  if (token) h['svcsid'] = token
  return h
}

// ---------- h5 签名（204644386）----------
function h5Sign(method, path, params) {
  const ts = String(Date.now())
  const vals = {
    'X-Ca-Key': H5_KEY,
    'X-Ca-Nonce': crypto.randomUUID().toUpperCase(),
    'X-Ca-Signature-Method': 'HmacSHA256',
    'X-Ca-Timestamp': ts
  }
  let url = path
  if (params) {
    const q = Object.keys(params).sort().map(function (k) {
      return encodeURIComponent(k) + '=' + encodeURIComponent(params[k])
    }).join('&')
    url = q ? path + '?' + q : path
  }
  const parts = [method.toUpperCase(), '*/*', '', 'application/json', '']
  Object.keys(vals).forEach(function (k) { parts.push(k + ':' + vals[k]) })
  parts.push(url)
  const sig = crypto.createHmac('sha256', H5_SECRET).update(parts.join('\n'), 'utf8').digest('base64')
  return Object.assign({}, vals, {
    'x-ca-signature-headers': H5_SIGNATURE_HEADERS,
    'x-ca-signature': sig,
    // [fix] 签名串第2项用的是 "*/*"，所以实际请求必须真的带上 Accept:*/*，
    // 否则阿里云网关按收到的头重算签名会不匹配 -> 400 Invalid Signature。
    // Python 原版 h5_sign 就是返回 Accept:"*/*"，JS 移植时漏了这一项。
    'Accept': '*/*'
  })
}

// ---------- HTTP 请求 ----------
// 可重试的临时故障判定：网络异常 / 超时 / 429 / 5xx。
// 凭据失效、参数错误、极验风控等业务码不在此列，避免无效重试。
function isRetryableResponse(res) {
  if (!res) return true
  if (res.status === 0 || res.status === 429 || res.status >= 500) return true
  const code = res.data && res.data.code
  return code === 'EXCEPTION' || code === 'TIMEOUT'
}

function request(host, path, method, headers, bodyBuf, timeout, retryMax) {
  const ms = Math.max(1000, Number(timeout) || HTTP_TIMEOUT_MS)
  const retryableMethod = String(method).toUpperCase() === 'GET'
  // retryMax 显式传入时覆盖默认重试次数（如 refresh 传 0 关闭自动重试）
  const maxRetry = retryMax != null ? Math.max(0, Number(retryMax) || 0)
    : (retryableMethod ? Math.max(0, Number(HTTP_RETRY_MAX) || 0) : 0)
  const doOnce = function (onceTimeout) {
    return new Promise(function (resolve) {
      const bs = bodyBuf || null
      const opt = { hostname: host, path: path, method: method, headers: headers || {} }
      if (bs) opt.headers['Content-Length'] = bs.length
      const req = https.request(opt, function (res) {
        const chunks = []
        res.on('data', function (c) { chunks.push(c) })
        res.on('end', function () {
          const buf = Buffer.concat(chunks)
          let text = buf.toString('utf8')
          // 服务端可能按 accept-encoding 返回 gzip / deflate / br；必须全部支持，
          // 否则 JSON.parse 失败落到 {raw} 会让 code 变 undefined（幂等信号丢失）。
          const enc = String(res.headers['content-encoding'] || '').toLowerCase()
          try {
            if (enc.indexOf('br') >= 0) text = require('zlib').brotliDecompressSync(buf).toString('utf8')
            else if (enc.indexOf('gzip') >= 0) text = require('zlib').gunzipSync(buf).toString('utf8')
            else if (enc.indexOf('deflate') >= 0) text = require('zlib').inflateSync(buf).toString('utf8')
          } catch (e) { console.error('[decompress]', enc, e && e.message) }
          let data
          try { data = JSON.parse(text) } catch (e) { data = { raw: text } }
          resolve({ status: res.statusCode, data: data, headers: res.headers })
        })
      })
      req.on('error', function (e) { resolve({ status: 0, data: { code: 'EXCEPTION', message: e.message } }) })
      req.setTimeout(onceTimeout, function () { req.destroy(new Error('请求超时')) })
      if (bs) req.write(bs)
      req.end()
    })
  }
  return (async function () {
    let res = await doOnce(ms)
    for (let i = 0; i < maxRetry && isRetryableResponse(res); i++) {
      if (HTTP_RETRY_DELAY_MS > 0) {
        await new Promise(function (r) { setTimeout(r, HTTP_RETRY_DELAY_MS) })
      }
      res = await doOnce(Math.min(ms, HTTP_RETRY_TIMEOUT_MS))
    }
    return res
  })()
}

// native 调用业务网关（API_BASE）
async function nativeCall(method, path, token, body, deviceId, query, extra, timeout, retryMax) {
  const bodyBuf = body ? Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8') : null
  const headers = nativeSign(method, path, token, bodyBuf ? bodyBuf.toString('utf8') : '', query)
  Object.assign(headers, { 'ca_version': '1', 'x-requiretoken': 'false', 'oauth': 'false' })
  Object.assign(headers, deviceHeaders(deviceId, token))
  if (extra) Object.assign(headers, extra)
  let fullPath = path
  if (query && Object.keys(query).length) {
    const qs = Object.keys(query).filter(function (k) { return query[k] != null && query[k] !== '' })
      .map(function (k) { return encodeURIComponent(k) + '=' + encodeURIComponent(query[k]) }).join('&')
    if (qs) fullPath += '?' + qs
  }
  return request(API_BASE, fullPath, method, headers, bodyBuf, timeout, retryMax)
}

// h5 调用业务网关
async function h5Call(method, path, token, params, body) {
  const headers = h5Sign(method, path, params)
  headers['token'] = bareToken(token)
  headers['content-type'] = 'application/json'
  let fullPath = path
  if (params && Object.keys(params).length) {
    const qs = Object.keys(params).map(function (k) {
      return encodeURIComponent(k) + '=' + encodeURIComponent(params[k])
    }).join('&')
    fullPath += '?' + qs
  }
  return request(API_BASE, fullPath, method, headers, body ? Buffer.from(JSON.stringify(body)) : null)
}

// ---------- 原生 Android 渠道签名（203760416 + SWGeelyCode）----------
// 参照 STlxx-lin/lynkco-assistant LynkCoCrypto.buildNativeUaaSignature：
// 签名头排序后参与签名（token 存在时排在最前），另带 Date/Content-MD5/User-Agent 等。
// 仅用于 /app/signature/secret、/up/api/v1/user/sign/upgrade/secured、/up/api/v1/user/sign/upgrade、
// /up/api/v1/user/sign/supplementSign 等只放行原生渠道的接口。
function sortQueryPath(path) {
  const qIdx = String(path || '').indexOf('?')
  if (qIdx < 0) return path
  const pathname = path.slice(0, qIdx)
  const rawQuery = path.slice(qIdx + 1)
  if (!rawQuery) return pathname
  const pairs = rawQuery.split('&').filter(Boolean).map(function (seg) {
    const i = seg.indexOf('=')
    const k = decodeURIComponent(i < 0 ? seg : seg.slice(0, i))
    const v = i < 0 ? '' : decodeURIComponent(seg.slice(i + 1))
    return [k, v]
  })
  pairs.sort(function (a, b) { return a[0] < b[0] ? -1 : (a[0] > b[0] ? 1 : 0) })
  return pathname + '?' + pairs.map(function (kv) { return kv[1] !== '' ? (kv[0] + '=' + kv[1]) : kv[0] }).join('&')
}

function buildAndroidNativeHeaders(opts) {
  opts = opts || {}
  const method = String(opts.method || 'GET').toUpperCase()
  const path = opts.path || ''
  const token = opts.token ? (opts.bareToken ? bareToken(opts.token) : normToken(opts.token)) : ''
  const ts = opts.timestamp ? String(opts.timestamp) : String(Date.now())
  const nonce = opts.nonce || crypto.randomUUID()
  const dateHdr = opts.rfc1123Date || new Date().toUTCString()
  const bodyBuf = opts.bodyBuf || null
  const hasBody = !!bodyBuf
  const accept = 'application/json; charset=utf-8'
  const contentType = hasBody ? 'application/json; charset=utf-8' : 'application/x-www-form-urlencoded; charset=utf-8'
  const contentMd5 = hasBody ? crypto.createHash('md5').update(bodyBuf).digest('base64') : ''
  const signedMap = {
    'x-ca-appcode': ANDROID_APPCODE,
    'x-ca-key': NATIVE_KEY,
    'x-ca-nonce': nonce,
    'x-ca-timestamp': ts
  }
  if (token) signedMap.token = token
  const sigKeys = Object.keys(signedMap).sort()
  const parts = [method, accept, contentMd5, contentType, dateHdr]
  sigKeys.forEach(function (k) { parts.push(k + ':' + signedMap[k]) })
  parts.push(sortQueryPath(path))
  const sig = crypto.createHmac('sha256', NATIVE_SECRET).update(parts.join('\n'), 'utf8').digest('base64')
  const headers = {
    'Accept': accept,
    'Content-Type': contentType,
    'Date': dateHdr,
    'Ca_version': '1',
    'User-Agent': ANDROID_UA,
    'X-Ca-Appcode': ANDROID_APPCODE,
    'X-Ca-Key': NATIVE_KEY,
    'X-Ca-Nonce': nonce,
    'X-Ca-Timestamp': ts,
    'X-Ca-Signature-Headers': sigKeys.join(','),
    'X-Ca-Signature': sig
  }
  if (contentMd5) headers['Content-MD5'] = contentMd5
  if (token) headers['token'] = token
  return { headers: headers, timestamp: ts, nonce: nonce, date: dateHdr }
}

// KeyVault 动态场景签名 X-Signature：SHA-256 小写 hex
function buildSceneSignature(sceneCode, timestamp, nonce, sceneParams, dynamicSecret) {
  const raw = [timestamp, nonce, sceneParams, sceneCode, dynamicSecret].join('|')
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex')
}

async function androidNativeCall(method, path, token, body, extraHeaders, timeout, scene, opts) {
  const isGet = String(method).toUpperCase() === 'GET'
  const bodyBuf = isGet ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body == null ? {} : body), 'utf8')
  const built = buildAndroidNativeHeaders({ method: method, path: path, token: token, bodyBuf: bodyBuf, bareToken: !!(opts && opts.bareToken) })
  const headers = built.headers
  if (extraHeaders) Object.assign(headers, extraHeaders)
  if (scene && scene.secret) {
    headers['X-Signature'] = buildSceneSignature(
      scene.code || SIGN_IN_SCENE_CODE, built.timestamp, built.nonce,
      scene.params != null ? scene.params : SIGN_IN_SCENE_PARAMS, scene.secret)
  }
  return request(API_BASE, path, String(method).toUpperCase(), headers, bodyBuf, timeout || HTTP_TIMEOUT_MS)
}

// 提交后立即复查一次，未达标则隔 POLL_INTERVAL_MS 再查，最多 POLL_MAX_ATTEMPTS 次；
// 达标立即返回，避免每个成员都硬睡满固定毫秒数（人数一多等待会线性累加）。
async function pollUntil(fetcher, isDone, opts) {
  const rawAttempts = opts && opts.maxAttempts != null ? Number(opts.maxAttempts) : POLL_MAX_ATTEMPTS
  const maxAttempts = Math.max(1, isFinite(rawAttempts) ? rawAttempts : POLL_MAX_ATTEMPTS)
  const rawInterval = opts && opts.intervalMs != null ? Number(opts.intervalMs) : POLL_INTERVAL_MS
  const intervalMs = Math.max(0, isFinite(rawInterval) ? rawInterval : POLL_INTERVAL_MS)
  let value
  for (let i = 0; i < maxAttempts; i++) {
    try {
      value = await fetcher()
      if (isDone(value)) return value
    } catch (e) {
      if (i === maxAttempts - 1) throw e
    }
    if (i < maxAttempts - 1 && intervalMs > 0) {
      await new Promise(function (r) { setTimeout(r, intervalMs) })
    }
  }
  return value
}

// 业务响应是否属于「没有明确拒绝、可安全重发」的临时故障：
// 空响应 / EXCEPTION / TIMEOUT / 网络层异常 → 可重发；任何明确业务码（validate、401、条件不符等）→ 不重发。
function isTransientBiz(res) {
  if (!res) return true
  if (res.status === 0 || res.status === 429 || (res.status >= 500 && res.status < 600)) return true
  const body = (res.data && typeof res.data === 'object') ? res.data : res
  const code = String(body.code == null ? '' : body.code).toLowerCase()
  return !code || code === 'exception' || code === 'timeout' || code === '0' || code === 'undefined'
}

// 写操作「提交 → 复查 → 未到账则重新执行」：最多 1 + WRITE_REPLAY_MAX 次执行。
// submitFn 每次返回提交结果；verifyFn 返回 { landed, ... }，landed 为真立即结束；
// shouldStop 返回真表示明确业务拒绝（风控、凭据失效、条件不符等），立即停止重发。
async function writeReplay(submitFn, verifyFn, opts) {
  const o = opts || {}
  const max = Math.max(0, Number(o.replayMax != null ? o.replayMax : WRITE_REPLAY_MAX) || 0)
  const delay = Math.max(0, Number(o.delayMs != null ? o.delayMs : WRITE_REPLAY_DELAY_MS) || 0)
  let result = null, verify = null, landed = false, attempts = 0, replayed = 0
  for (let i = 0; i <= max; i++) {
    attempts = i + 1
    result = await submitFn(i)
    if (o.shouldStop && o.shouldStop(result)) break
    verify = await verifyFn(result, i)
    landed = !!(verify && verify.landed)
    if (landed) break
    if (i < max) {
      replayed++
      if (delay > 0) await new Promise(function (r) { setTimeout(r, delay) })
    }
  }
  return { result: result, verify: verify, landed: landed, attempts: attempts, replayed: replayed }
}

// UAA H5 渠道（204644386）调用：与参考仓库一致，签名用「解码后按 key 排序」的 canonical query，
// 实际请求 URL 保留 URL 编码；token 带 bearer 前缀。用于月度日历、补签卡、领券中心。
function buildUaaH5Headers(method, path) {
  const ts = String(Date.now())
  const nonce = crypto.randomUUID()
  const vals = {
    'X-Ca-Key': H5_KEY,
    'X-Ca-Nonce': nonce,
    'X-Ca-Signature-Method': 'HmacSHA256',
    'X-Ca-Timestamp': ts
  }
  const parts = [String(method).toUpperCase(), '*/*', '', 'application/json', '']
  parts.push('X-Ca-Key:' + vals['X-Ca-Key'])
  parts.push('X-Ca-Nonce:' + vals['X-Ca-Nonce'])
  parts.push('X-Ca-Signature-Method:' + vals['X-Ca-Signature-Method'])
  parts.push('X-Ca-Timestamp:' + vals['X-Ca-Timestamp'])
  parts.push(sortQueryPath(path))
  const sig = crypto.createHmac('sha256', H5_SECRET).update(parts.join('\n'), 'utf8').digest('base64')
  return Object.assign({}, vals, {
    'X-Ca-Signature-Headers': H5_SIGNATURE_HEADERS,
    'X-Ca-Signature': sig,
    'Content-Type': 'application/json',
    'Accept': '*/*'
  })
}

// opts.tokenStyle: 'bare'（默认，剥掉 bearer 前缀；参考 request 的 h5_json 行为）
//                 'bearer'（bearer<uuid>）/ 'raw'（原样）/ 'none'（不带 token）
async function uaaH5Request(method, path, token, body, extraHeaders, timeout, opts) {
  const headers = buildUaaH5Headers(method, path)
  const style = (opts && opts.tokenStyle) || 'bare'
  if (token && style !== 'none') {
    headers['token'] = style === 'bearer' ? normToken(token) : (style === 'raw' ? String(token).trim() : bareToken(token))
  }
  headers['User-Agent'] = PARTNER_UA
  headers['Origin'] = PARTNER_ORIGIN
  headers['Referer'] = PARTNER_REFERER
  if (extraHeaders) Object.assign(headers, extraHeaders)
  const isGet = String(method).toUpperCase() === 'GET'
  const bodyBuf = isGet ? null : Buffer.from(JSON.stringify(body == null ? {} : body), 'utf8')
  const host = (opts && opts.host) || API_BASE
  const retryMax = opts && opts.retryMax != null ? opts.retryMax : undefined
  const r = await request(host, path, String(method).toUpperCase(), headers, bodyBuf, timeout || 25000, retryMax)
  return r.data || {}
}

module.exports = {
  ANDROID_APPCODE,
  ANDROID_UA,
  API_BASE,
  APP_BUILD,
  APP_CODE,
  APP_VERSION,
  COMMENT_JUMP_URL,
  DEFAULT_SHARE_CONTENT_ID,
  DEVICE_MODEL,
  EP_ARTICLE_CONTENT,
  EP_COMMENT_CREATE,
  EP_CONTINUE_CARDS,
  EP_COUPON_LIST,
  EP_COUPON_RECEIVE,
  EP_COUPON_TYPES,
  EP_ENERGY,
  EP_EXPLORE_LIST_V3,
  EP_EXPLORE_SQUARE_INDEX,
  EP_GEETEST_VALIDATE,
  EP_GET_SHARE_CODE,
  EP_GROWTH,
  EP_GROWTH_COUNT,
  EP_GROWTH_FLOW,
  EP_MOBILE_LOGIN,
  EP_PARTNER_ACTIVE,
  EP_PARTNER_CHECK,
  EP_PARTNER_CLOCKIN,
  EP_PARTNER_CONTACT,
  EP_PARTNER_DETAIL,
  EP_PARTNER_LIST,
  EP_SECURITY_CONFIG,
  EP_SEND_SMS,
  EP_SHARE_COUNT_ADD,
  EP_SHARE_REPORTING,
  EP_SHARE_REPORTING_TYPE,
  EP_SIGN_DAY_INFO,
  EP_SIGN_INFO,
  EP_SIGN_LEGACY,
  EP_SIGN_LEGACY_UPGRADE,
  EP_SIGN_SECRET,
  EP_SIGN_SECURED,
  EP_SIGN_SUPPLEMENT,
  EP_SIGN_UPGRADE,
  EP_TASKS,
  EP_TASK_STATUS_ENERGY,
  EP_TASK_STATUS_POINT,
  EP_USER_COUNT,
  EP_USER_COUNT_MINI,
  EP_USER_INFO,
  EP_USER_SELF_MINI,
  EXPLORE_SQUARE_PAGE_COUNT,
  EXPLORE_SQUARE_SORT,
  H5_KEY,
  H5_SECRET,
  H5_SHARE_ORIGIN,
  H5_SIGNATURE_HEADERS,
  HTTP_RETRY_DELAY_MS,
  HTTP_RETRY_MAX,
  HTTP_RETRY_TIMEOUT_MS,
  HTTP_TIMEOUT_MS,
  IOS_SIGNATURE_HEADERS,
  MINI_TOKEN_SOURCE_RE,
  NATIVE_BASE,
  NATIVE_KEY,
  NATIVE_SECRET,
  OS_VERSION,
  PARTNER_ORIGIN,
  PARTNER_REFERER,
  PARTNER_SCAN_PAGE,
  PARTNER_UA,
  POLL_INTERVAL_MS,
  POLL_MAX_ATTEMPTS,
  PROBE_BEARER_TIMEOUT_MS,
  PROBE_HTTP_RETRY_MAX,
  PROBE_MINI_TIMEOUT_MS,
  REFRESH_H5_TIMEOUT_MS,
  REFRESH_HTTP_RETRY_MAX,
  REFRESH_URL,
  SCENE_SEND_SMS,
  SHARE_ACL_APP,
  SHARE_APP_ID,
  SHARE_APP_VERSION,
  SHARE_ORIGIN,
  SHARE_PAGE_URL,
  SHARE_UA,
  SIGN_IN_SCENE_CODE,
  SIGN_IN_SCENE_PARAMS,
  TASK_ID_SHARE,
  TENANT_ID,
  UA,
  WRITE_REPLAY_DELAY_MS,
  WRITE_REPLAY_MAX,
  androidNativeCall,
  bareToken,
  buildAndroidNativeHeaders,
  buildSceneSignature,
  buildUaaH5Headers,
  crypto,
  deviceHeaders,
  fmtGmt,
  h5Call,
  h5Sign,
  https,
  isJwtLike,
  isRetryableResponse,
  isMiniCred,
  isOk,
  isTokenError,
  isUuidLike,
  isTransientBiz,
  looksAuthFailed,
  mask,
  nativeCall,
  nativeSign,
  normToken,
  pollUntil,
  rawToken,
  request,
  writeReplay,
  sortQueryPath,
  tokenKind,
  tokenStyleOf,
  uaaH5Request
}
