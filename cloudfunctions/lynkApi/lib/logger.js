// cloudfunctions/lynkApi/lib/logger.js — 统一日志封装
// 所有日志带 [lynkApi][模块] 前缀，便于云开发日志检索与按模块过滤。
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
    }
  }
}

module.exports = {
  scope: scope,
  info: function () { scope('').info.apply(null, arguments) },
  warn: function () { scope('').warn.apply(null, arguments) },
  error: function () { scope('').error.apply(null, arguments) }
}
