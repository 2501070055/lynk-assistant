// cloudfunctions/lynkApi/lib/calendar.js — 北京时间日期与签到日历构造（纯函数，无数据库依赖）

// 北京时间日期 YYYY-MM-DD（云函数容器多为 UTC，需 +8 修正）
function bjDateStr(ts) {
  const d = new Date((ts == null ? Date.now() : ts) + 8 * 3600000)
  const p = function (n) { return n < 10 ? '0' + n : '' + n }
  return d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate())
}

// 北京时间日期时间 YYYY-MM-DD HH:mm:ss（邮件正文展示用，避免 UTC 容器显示前一天）
function bjDateTimeStr(ts) {
  const d = new Date((ts == null ? Date.now() : Number(ts)) + 8 * 3600000)
  const p = function (n) { return n < 10 ? '0' + n : '' + n }
  return d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate()) +
    ' ' + p(d.getUTCHours()) + ':' + p(d.getUTCMinutes()) + ':' + p(d.getUTCSeconds())
}

// 给定时间戳所在北京时间自然日的 24:00（即次日 00:00）毫秒时间戳
function bjDayEndTs(ts) {
  const t = ts == null ? Date.now() : Number(ts)
  const d = new Date(t + 8 * 3600000)
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) + 86400000 - 8 * 3600000
}

// 凭据熔断截止：熔断当日北京时间 24:00，次日 00:00 自动放行重试。
// 兼容旧数据：未写 credInvalidUntil 时按 credInvalidAt 所在自然日 24:00 计算；缺时间戳视为已过期。
function credInvalidUntil(st) {
  if (!st || st.credInvalid !== true) return 0
  return Number(st.credInvalidUntil || 0) || bjDayEndTs(Number(st.credInvalidAt || 0))
}

function credInvalidActive(st, now) {
  const until = credInvalidUntil(st)
  return !!until && (now == null ? Date.now() : Number(now)) < until
}

// 生成最近 n 天的签到日历（北京时间），signedDays 为已签到日期集合
function buildCalendar(signedDays, n) {
  const set = {}; (signedDays || []).forEach(function (d) { set[d] = true })
  const out = []
  const today = bjDateStr()
  const base = Date.now() + 8 * 3600000
  const p = function (x) { return x < 10 ? '0' + x : '' + x }
  for (let i = (n || 35) - 1; i >= 0; i--) {
    const d = new Date(base - i * 86400000)
    const key = d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate())
    // day 字段直接给出「几号」，避免 WXML 里 slice 表达式在部分基础库不生效
    out.push({ date: key, day: key.slice(8), signed: !!set[key], today: key === today })
  }
  return out
}

// 解析 YYYY-MM-DD，返回 {year, month, day}；非法日期返回 null
function parseIsoDay(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || '').trim())
  if (!m) return null
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3])
  const dt = new Date(Date.UTC(y, mo - 1, d))
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null
  return { year: y, month: mo, day: d }
}

// 构造某自然月的签到日历视图（供「月度签到日历 + 补签日历融合」使用）
// signedMap: { 'YYYY-MM-DD': true }；supplementedSet: { 'YYYY-MM-DD': true } 本地补签标记
function buildMonthView(signedMap, year, month, supplementedSet) {
  const p = function (x) { return x < 10 ? '0' + x : '' + x }
  const today = bjDateStr()
  const total = new Date(Date.UTC(year, month, 0)).getUTCDate()
  const days = []
  let signedCount = 0, missedCount = 0, latestMissed = ''
  for (let d = 1; d <= total; d++) {
    const key = year + '-' + p(month) + '-' + p(d)
    const signed = !!(signedMap && signedMap[key])
    const future = key > today
    const isToday = key === today
    const missed = !signed && key < today
    if (signed) signedCount++
    if (missed) { missedCount++; latestMissed = key }
    days.push({
      key: key,
      date: key,
      day: p(d),
      signed: signed,
      today: isToday,
      future: future,
      missed: missed,
      supplemented: signed && !!(supplementedSet && supplementedSet[key])
    })
  }
  // 周一为一周第一天（0=周一 ... 6=周日）
  const firstOffset = (new Date(Date.UTC(year, month - 1, 1)).getUTCDay() + 6) % 7
  return {
    year: year, month: month, days: days, firstOffset: firstOffset,
    signedCount: signedCount, missedCount: missedCount,
    latestMissed: latestMissed, today: today
  }
}

module.exports = {
  bjDateStr: bjDateStr,
  bjDateTimeStr: bjDateTimeStr,
  bjDayEndTs: bjDayEndTs,
  credInvalidUntil: credInvalidUntil,
  credInvalidActive: credInvalidActive,
  buildCalendar: buildCalendar,
  parseIsoDay: parseIsoDay,
  buildMonthView: buildMonthView
}
