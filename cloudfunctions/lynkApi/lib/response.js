// cloudfunctions/lynkApi/lib/response.js — 统一响应结构
// ok(data) / fail(msg, code) 保持与历史版本完全一致，旧客户端无需调整。
const CODES = require('./errors.js')
const { defaultMessage, isRetryable } = require('./error-messages.js')

function ok(data) {
  return { ok: true, data: data === undefined ? null : data }
}

function fail(msg, code) {
  const c = code || CODES.ERR
  return { ok: false, msg: msg || defaultMessage(c), code: c, retryable: isRetryable(c) }
}

module.exports = { ok: ok, fail: fail, CODES: CODES }
