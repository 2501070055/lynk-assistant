// cloudfunctions/lynkApi/lib/schedule-spread.js — 新成员定时任务时间自动分散
// 前端 3.0.2 默认把六类任务放在 8:00/9:00/.../13:00 整点，成员增长后会全部挤进同几个十分钟桶。
// 这里按 openid 做稳定哈希，把每个成员均匀铺到白天多个小时/十分钟桶，且不改动前端。
const { SCHEDULE_SPREAD_BUCKETS, SCHEDULE_SPREAD_SPECS } = require('./constants.js')

function hashOpenid(oid) {
  const s = String(oid || '')
  let h = 5381
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0
  // Murmur3 finalizer：让相邻/相似 openid 也均匀散开
  h ^= h >>> 16; h = Math.imul(h, 0x7feb352d) >>> 0
  h ^= h >>> 15; h = Math.imul(h, 0x846ca68b) >>> 0
  h ^= h >>> 16
  return h >>> 0
}

function spreadTimes(oid) {
  const seed = hashOpenid(oid)
  const minuteInBucket = seed % 10
  const out = {}
  for (const sp of SCHEDULE_SPREAD_SPECS) {
    const slot = (seed + sp.offset) % SCHEDULE_SPREAD_BUCKETS
    out[sp.hour] = sp.baseHour + Math.floor(slot / 6)
    out[sp.minute] = (slot % 6) * 10 + minuteInBucket
  }
  return out
}

function isDefaultSlot(h, m, defaultHour) {
  return Number(h) === defaultHour && Number(m) === 0
}

module.exports = { hashOpenid, spreadTimes, isDefaultSlot }
