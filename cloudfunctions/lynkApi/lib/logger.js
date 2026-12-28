// cloudfunctions/lynkApi/lib/logger.js — 统一日志封装
// 所有日志带 [lynkApi][模块] 前缀，便于云开发日志检索与按模块过滤。
// error() 同时可选触发 sink，由入口把错误写入 C_ERROR_LOG 供管理员日志看板读取；
// sink 只收集、不阻塞主流程，由入口在返回前统一 flush。
let errorSink = null

function setErrorSink(fn) { errorSink = typeof fn === 'function' ? fn : null }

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
  info: function () { scope('').info.apply(null, arguments) },
  warn: function () { scope('').warn.apply(null, arguments) },
  error: function () { scope('').error.apply(null, arguments) }
}
