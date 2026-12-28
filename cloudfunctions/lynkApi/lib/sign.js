// cloudfunctions/lynkApi/lib/sign.js — 签到、月度签到日历与补签
// 依赖（lynk 客户端 / 配置与状态读写 / 凭据更新）由云函数入口注入，函数边界与原 index.js 保持一致。
const { bjDateStr, bjDayEndTs, buildMonthView, parseIsoDay, buildCalendar } = require('./calendar.js')
const { ok, fail } = require('./response.js')
const log = require('./logger.js').scope('sign')

module.exports = function createSign(ctx) {
  const lynk = ctx.lynk
  const getReadyConfig = ctx.getReadyConfig
  const getState = ctx.getState
  const setState = ctx.setState
  const updateCred = ctx.updateCred

// 日期集合工具：去重 + 排序 + 可选截断（默认 400 天），全模块唯一来源
function mergeDays(existing, additions, limit) {
  const cap = limit == null ? 400 : limit
  const out = Array.isArray(existing) ? existing.slice() : []
  const seen = {}
  out.forEach(function (d) { if (d != null) seen[String(d)] = true })
  ;(Array.isArray(additions) ? additions : []).forEach(function (d) {
    if (d == null) return
    const key = String(d)
    if (!seen[key]) { seen[key] = true; out.push(key) }
  })
  out.sort()
  if (cap > 0 && out.length > cap) out.splice(0, out.length - cap)
  return out
}

async function recordSignDay(oid, dateStr) {
  const day = dateStr || bjDateStr()
  const st = await getState(oid) || {}
  const days = mergeDays(st.signDays, [day])
  if (days.length !== (Array.isArray(st.signDays) ? st.signDays.length : 0) || days.indexOf(day) < 0) {
    await setState(oid, { signDays: days })
  }
}

async function backfillSignDays(oid, continueDays, signedToday) {
  const n = Math.max(0, Math.min(400, Number(continueDays) || 0))
  if (!n) return
  const st = await getState(oid) || {}
  const offset = signedToday ? 0 : 1
  const adds = []
  for (let i = offset; i < offset + n; i++) adds.push(bjDateStr(Date.now() - i * 86400000))
  const days = mergeDays(st.signDays, adds)
  if (days.length !== (Array.isArray(st.signDays) ? st.signDays.length : 0)) {
    await setState(oid, { signDays: days })
  }
}

function credOf(cfg) {
  return { token: cfg.token, refreshToken: cfg.refreshToken, deviceId: cfg.deviceId,
    expireAt: cfg.expireAt, source: cfg.source }
}

async function markCredInvalid(oid, msg) {
  const now = Date.now()
  await setState(oid, { credInvalid: true, credInvalidDetail: msg || '',
    credInvalidAt: now, credInvalidUntil: bjDayEndTs(now) })
}

async function doSign(oid) {
  const cfg = await getReadyConfig(oid)
  if (!cfg) return fail('尚未配置领克账号，请先在配置页短信登录', 'NO_CONFIG')
  const r = await lynk.signFlow(credOf(cfg))
  if (r.cred) await updateCred(oid, r.cred)
  if (!r.ok) return fail(r.msg || '签到失败', r.code || 'SIGN_FAIL')

  await setState(oid, { signTask: { at: Date.now(), already: !!r.already, msg: r.msg } })
  // 签到日历：无论本次签到还是「今日已签到」，都记录今天
  await recordSignDay(oid)

  return ok({ done: true, already: !!r.already, msg: r.msg, status: r.status, rewarded: r.reward || {} })
}

async function getSignMonthCalendar(oid, year, month) {
  const cfg = await getReadyConfig(oid)
  if (!cfg) return fail('尚未配置领克账号，请先在配置页短信登录', 'NO_CONFIG')
  const bj = new Date(Date.now() + 8 * 3600000)
  const curY = bj.getUTCFullYear(), curM = bj.getUTCMonth() + 1
  const y = Number(year) || curY
  const m = Number(month) || curM
  if (!(y >= 2020 && y <= curY + 1) || !(m >= 1 && m <= 12)) return fail('月份参数不合法', 'BAD_MONTH')
  if (y * 12 + m > curY * 12 + curM) return fail('不能查看未来月份的签到日历', 'BAD_MONTH')
  const r = await lynk.monthCalendarFlow(credOf(cfg), y, m)
  if (r.cred) await updateCred(oid, r.cred)
  if (!r.ok) {
    if (r.code === 'TOKEN_INVALID') await markCredInvalid(oid, r.msg || '')
    return fail(r.msg || '获取月度签到日历失败', r.code || 'CALENDAR_FAIL')
  }
  const st = await getState(oid) || {}
  const suppSet = {}
  ;(Array.isArray(st.supplementDays) ? st.supplementDays : []).forEach(function (d) { suppSet[d] = true })
  const view = buildMonthView(r.signedMap || {}, y, m, suppSet)
  // 把该月服务端已签到日期并入本地 signDays，保证签到历史/季度统计与官方一致
  const signedDays = Object.keys(r.signedMap || {})
  if (signedDays.length) {
    const localDays = mergeDays(st.signDays, signedDays)
    if (localDays.length !== (Array.isArray(st.signDays) ? st.signDays.length : 0)) {
      await setState(oid, { signDays: localDays })
    }
  }
  return ok({
    year: view.year, month: view.month, days: view.days, firstOffset: view.firstOffset,
    signedCount: view.signedCount, missedCount: view.missedCount,
    latestMissed: view.latestMissed, today: view.today
  })
}

async function supplementInternal(oid, dateStr, auto) {
  const cfg = await getReadyConfig(oid)
  if (!cfg) return fail('尚未配置领克账号，请先在配置页短信登录', 'NO_CONFIG')
  const today = bjDateStr()
  const p = parseIsoDay(dateStr)
  if (!p) return fail('补签日期格式应为 YYYY-MM-DD', 'BAD_DATE')
  if (String(dateStr) >= today) return fail('只能补签今天之前的漏签日期', 'BAD_DATE')
  const r = await lynk.supplementFlow(credOf(cfg), dateStr)
  if (r.cred) await updateCred(oid, r.cred)
  if (!r.ok) {
    if (r.code === 'TOKEN_INVALID') await markCredInvalid(oid, r.msg || '')
    return fail(r.msg || '补签失败', r.code || 'SUPPLEMENT_FAIL')
  }
  const st = await getState(oid) || {}
  const signDays = mergeDays(st.signDays, [dateStr])
  const supDays = mergeDays(st.supplementDays, [dateStr], 0)
  const cards = r.signCards != null ? r.signCards : null
  const msg = '已补签 ' + dateStr + (cards != null ? '，补签卡剩余 ' + cards + ' 张' : '')
  const entry = {
    at: Date.now(), day: dateStr, ok: true, auto: !!auto,
    source: auto ? 'auto' : 'calendar', signCards: cards, msg: msg
  }
  const history = [entry].concat((Array.isArray(st.supplementHistory) ? st.supplementHistory : []).slice(0, 59))
  await setState(oid, {
    signDays: signDays, supplementDays: supDays,
    supplementTask: Object.assign({}, entry, { continueDays: r.continueDays != null ? r.continueDays : null }),
    supplementHistory: history
  })
  return ok({
    done: true, date: dateStr, auto: !!auto, msg: msg,
    signCards: cards, continueDays: r.continueDays != null ? r.continueDays : null
  })
}

async function doSupplement(oid, dateStr) {
  return await supplementInternal(oid, dateStr, false)
}

async function doAutoSupplement(oid) {
  const cfg = await getReadyConfig(oid)
  if (!cfg) return fail('尚未配置领克账号，请先在配置页短信登录', 'NO_CONFIG')
  // 先查补签卡，避免无卡时还去扫日历
  const cont = await lynk.queryContinueInfo(credOf(cfg))
  if (cont.cred) await updateCred(oid, cont.cred)
  if (!cont.ok) {
    if (cont.code === 'TOKEN_INVALID') await markCredInvalid(oid, cont.msg || '')
    return fail(cont.msg || '查询补签卡失败', cont.code || 'CONTINUE_FAIL')
  }
  if (Number(cont.signCards || 0) <= 0) {
    return ok({ done: false, skipped: true, code: 'NO_SIGN_CARD',
      msg: '补签卡不足，无法自动补签', signCards: 0, continueDays: cont.continueDays })
  }
  const bj = new Date(Date.now() + 8 * 3600000)
  const curY = bj.getUTCFullYear(), curM = bj.getUTCMonth() + 1
  let latest = ''
  const credNow = credOf(cfg)
  if (cont.cred) { credNow.token = cont.cred.token; credNow.refreshToken = cont.cred.refreshToken; credNow.expireAt = cont.cred.expireAt }
  for (let back = 0; back < 3 && !latest; back++) {
    let y = curY, m = curM - back
    while (m <= 0) { m += 12; y-- }
    const r = await lynk.monthCalendarFlow(credNow, y, m)
    if (r.cred) {
      await updateCred(oid, r.cred)
      credNow.token = r.cred.token || credNow.token
      credNow.refreshToken = r.cred.refreshToken || credNow.refreshToken
      credNow.expireAt = r.cred.expireAt || credNow.expireAt
    }
    if (!r.ok) {
      if (r.code === 'TOKEN_INVALID') {
        await markCredInvalid(oid, r.msg || '')
        return fail(r.msg || '登录凭据已失效，请重新登录', 'TOKEN_INVALID')
      }
      continue
    }
    const view = buildMonthView(r.signedMap || {}, y, m, {})
    if (view.latestMissed) latest = view.latestMissed
  }
  if (!latest) {
    return ok({ done: false, skipped: true, code: 'NO_MISSED',
      msg: '暂无可补签的漏签日期', signCards: cont.signCards, continueDays: cont.continueDays })
  }
  const res = await supplementInternal(oid, latest, true)
  if (res && res.ok && res.data) {
    if (res.data.signCards == null) res.data.signCards = cont.signCards != null ? Math.max(0, Number(cont.signCards) - 1) : null
    if (res.data.continueDays == null) res.data.continueDays = cont.continueDays
    res.data.latestMissed = latest
  }
  return res
}

// 兼容旧版：最近 N 天签到日历（读取本地 signDays）
async function getSignCalendar(oid, days) {
  const st = await getState(oid) || {}
  const all = Array.isArray(st.signDays) ? st.signDays : []
  const calendar = buildCalendar(all, Number(days || 35))
  const signedCount = calendar.filter(function (d) { return d.signed }).length
  return ok({ calendar: calendar, totalDays: all.length, recentSigned: signedCount })
}

  return { recordSignDay, backfillSignDays, mergeDays, credOf, markCredInvalid, doSign, getSignMonthCalendar, supplementInternal, doSupplement, doAutoSupplement, getSignCalendar }
}
