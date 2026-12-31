// cloudfunctions/lynkApi/lib/logger.js — 统一日志封装
// 所有日志带 [lynkApi][模块] 前缀，便于云开发日志检索与按模块过滤。
// error() 同时可选触发 sink，由入口把错误写入 C_ERROR_LOG 供管理员日志看板读取；
// sink 只收集、不阻塞主流程，由入口在返回前统一 flush。
let errorSink = null

function setErrorSink(fn) { errorSink = typeof fn === 'function' ? fn : null }

// 错误日志统一脱敏：云端错误与客户端诊断上报共用同一口径，
// 禁止明文手机号、邮箱、令牌进入管理员错误日志看板。
function redactMobile(v) {
  const s = String(v || '').trim()
  return /^1[3-9]\d{9}$/.test(s) ? s.slice(0, 3) + '****' + s.slice(7) : '[PHONE]'
}

function redactErrorText(s) {
  return String(s || '')
    .replace(/(CA_[A-Za-z0-9._-]{16,})/g, '[TOKEN]')
    .replace(/(eyJ[A-Za-z0-9._-]{16,})/g, '[TOKEN]')
    .replace(/("(?:token|refreshToken|mailPass|password|authorizationCode)"\s*:\s*")[^"]{8,}(")/gi, '$1[REDACTED]$2')
    .replace(/("(?:mobile|phone|notifyEmail)"\s*:\s*")([^"]*)(")/gi, function (m, a, v, c) {
      return a + (/@/.test(v) ? '[EMAIL]' : redactMobile(v)) + c
    })
    .replace(/\b1[3-9]\d{9}\b/g, '[MOBILE]')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[EMAIL]')
}

function scope(name) {
  const tag = '[lynkApi]' + (name ? '[' + name + ']' : '')
  return {
    info: function () {
      const args = Array.prototype.slice.call(arguments)
      console.log.apply(console, [tag].concat(args))
    },
    warn: function () {
      const args = Array.prototype.slice.call(arguments)
      console.warn.apply(console, [tag].concat(args))
    },
    error: function () {
      const args = Array.prototype.slice.call(arguments)
      console.error.apply(console, [tag].concat(args))
      if (errorSink) {
        try { errorSink(tag, args) } catch (e) { /* 日志采集失败绝不影响主流程 */ }
      }
    }
  }
}

module.exports = {
  scope: scope,
  setErrorSink: setErrorSink,
  redactErrorText: redactErrorText,
  info: function () { scope('').info.apply(null, arguments) },
  warn: function () { scope('').warn.apply(null, arguments) },
  error: function () { scope('').error.apply(null, arguments) }
}
