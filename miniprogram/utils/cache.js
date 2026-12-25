// utils/cache.js — 轻量缓存与单飞（single-flight）工具
// 用于控制台聚合请求：短 TTL 缓存 + 同 key 并发请求复用 + 页面刷新防重入。

// TTL 缓存：get 返回 { value, at } 或 null；过期自动视为未命中
function createTtlCache(ttlMs) {
  const ttl = Number(ttlMs) > 0 ? Number(ttlMs) : 30000
  let store = {}
  return {
    get: function (key) {
      const e = store[key]
      if (!e) return null
      if (Date.now() - e.at > ttl) return null
      return e
    },
    set: function (key, value) {
      store[key] = { at: Date.now(), value: value }
    },
    invalidate: function (key) {
      if (key === undefined) store = {}
      else delete store[key]
    }
  }
}

// 单飞：同一 key 的并发调用共享同一个 Promise，结束后自动清理
function createSingleFlight() {
  const flights = {}
  return {
    isRunning: function (key) { return !!flights[key] },
    run: function (key, fn) {
      if (flights[key]) return flights[key]
      let p
      try {
        p = Promise.resolve(fn())
      } catch (e) {
        p = Promise.reject(e)
      }
      flights[key] = p
      const clear = function () { if (flights[key] === p) delete flights[key] }
      p.then(clear, clear)
      return p
    }
  }
}

module.exports = {
  createTtlCache: createTtlCache,
  createSingleFlight: createSingleFlight
}
