// client.js — 领克接口兼容层
// 真正的签名与请求逻辑已统一到 lynk.js（移植自 lynk_all_in_one.py）。
// 本文件保留旧接口形状（callApi / refreshToken / SIGN_CONST），供历史动作接口兼容使用。
const lynk = require('./lynk.js')
const sign = require('./sign.js')

const API = 'https://app-api-gw-toc.lynkco.com'
const AUTH = 'https://app-services.lynkco.com.cn'

// 保留旧常量导出（部分页面/逻辑仍读取）
const SIGN_CONST = {
  caKey: lynk.NATIVE_KEY,
  caSecret: 'e1msl9aqd101gfcjpo873hrs5jg752og',
  appCode: lynk.APP_CODE,
  signatureHeaders: 'X-Ca-Key,X-Ca-Nonce,X-Ca-Signature-Method,X-Ca-Timestamp,X-Ca-Version,token'
}

const ENDPOINTS = {
  // 状态查询（native，业务网关）
  signInfo: lynk.nativeSign ? '/up/api/v1/userReward/getContinueDaysAndSignCard' : '',
  continueCards: '/up/api/v1/userReward/getContinueDaysAndSignCard',
  energy: '/app/energy/myEnergy',
  growth: '/app/energy/my/growth',
  tasks: '/up/api/v1/userReward/getTaskList',
  signDo: '/up/api/v1/user/sign/upgrade',
  refresh: '/auth/login/refresh'
}

function request(method, fullUrl, headers, body) {
  // 兼容旧调用：解析完整 URL → host + path，走 lynk.request
  const u = new URL(fullUrl)
  let buf = null
  if (body != null) buf = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8')
  return lynk.request(u.hostname, u.pathname + u.search, method, headers || {}, buf).then(function (r) {
    return { status: r.status, data: r.data, headers: r.headers }
  })
}

// 通用带签名调用（H5 风格，供旧查询动作兼容）
async function callApi(cfg, token, method, endpointKey, query, body) {
  const path = ENDPOINTS[endpointKey] || endpointKey
  return lynk.h5Call(method, path, token, query || null, body || null)
}

// refresh：改用 APPCODE 鉴权（lynk.js）
async function refreshToken(cfg) {
  const r = await lynk.refreshToken(cfg.refreshToken, cfg.deviceId)
  if (!r.ok) {
    throw new Error('刷新 token 失败：' + ((r.raw && (r.raw.message || r.raw.code)) || '未知错误') +
      '。请重新在「配置」页用短信验证码登录。')
  }
  return { token: r.token, refreshToken: r.refreshToken || cfg.refreshToken, expireAt: r.expireAt }
}

module.exports = {
  callApi: callApi,
  refreshToken: refreshToken,
  ENDPOINTS: ENDPOINTS,
  request: request,
  SIGN_CONST: SIGN_CONST,
  lynk: lynk,
  sign: sign
}
