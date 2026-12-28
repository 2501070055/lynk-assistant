// cloudfunctions/lynkApi/lib/dashboard.js — 控制台聚合读取
// 一次调用返回首页所需的配置、状态、日历、任务状态、定时配置与历史；
// 依赖（db/状态读取/状态查询/日历查询等）由云函数入口注入，方便独立维护。
const log = require('./logger.js').scope('dashboard')
const { spreadTimes } = require('./schedule-spread.js')
const { credInvalidActive } = require('./calendar.js')

module.exports = function createDashboard(ctx) {
  const db = ctx.db
  const C_SCHEDULE = ctx.C_SCHEDULE
  const ok = ctx.ok
  const getNotice = ctx.getNotice
  const getQQGroup = ctx.getQQGroup
  const getConfigDoc = ctx.getConfigDoc
  const getState = ctx.getState
  const maskConfig = ctx.maskConfig
  const checkAuthLowNotice = ctx.checkAuthLowNotice
  const queryStatus = ctx.queryStatus
  const getSignMonthCalendar = ctx.getSignMonthCalendar

  async function getConfigMasked(oid) {
    const cfg = maskConfig(await getConfigDoc(oid)) || {}
    const st = await getState(oid) || {}
    cfg.credInvalid = credInvalidActive(st)
    cfg.credInvalidDetail = st.credInvalidDetail || ''
    return cfg
  }

  async function getTaskStatuses(oid) {
    const st = await getState(oid) || {}
    const shareTask = Object.assign({}, st.shareTask || {})
    const partnerTask = Object.assign({}, st.partnerTask || {})
    const commentTask = Object.assign({}, st.commentTask || {})
    if (st.lastShareFail && st.lastShareFail.detail) shareTask.lastFail = st.lastShareFail
    if (st.lastPartnerFail && st.lastPartnerFail.detail) partnerTask.lastFail = st.lastPartnerFail
    if (st.lastCommentFail && st.lastCommentFail.detail) commentTask.lastFail = st.lastCommentFail
    return {
      shareTask: shareTask,
      partnerTask: partnerTask,
      commentTask: commentTask,
      supplementTask: st.supplementTask || {},
      couponTask: st.couponTask || {}
    }
  }

  async function getHistoryPayload(oid, limit) {
    const st = await getState(oid) || {}
    const n = Number(limit || 30)
    const suppSet = {}
    ;(Array.isArray(st.supplementDays) ? st.supplementDays : []).forEach(function (d) { suppSet[d] = true })
    const signDays = Array.isArray(st.signDays) ? st.signDays.slice().sort().reverse() : []
    return {
      signHistory: signDays.slice(0, n).map(function (d) {
        return { date: d, supplemented: !!suppSet[d] }
      }),
      shareHistory: Array.isArray(st.shareHistory) ? st.shareHistory.slice(0, n) : [],
      partnerHistory: Array.isArray(st.partnerHistory) ? st.partnerHistory.slice(0, n) : [],
      commentHistory: Array.isArray(st.commentHistory) ? st.commentHistory.slice(0, n) : [],
      supplementHistory: Array.isArray(st.supplementHistory) ? st.supplementHistory.slice(0, n) : [],
      couponHistory: Array.isArray(st.couponHistory) ? st.couponHistory.slice(0, n) : []
    }
  }

  async function getSchedulePayload(oid) {
    const doc = await db.collection(C_SCHEDULE).where({ _openid: oid }).limit(1).get()
    const s = (doc.data && doc.data[0]) || {}
    // 尚未保存过定时配置的新成员，展示按 openid 分散的默认时间，
    // 避免前端 _schedulePayload 用默认整点回写时把新成员堆进同几个桶
    const sp = spreadTimes(oid)
    return {
      enabled: !!s.enabled, hour: s.hour != null ? s.hour : sp.hour, minute: s.minute != null ? s.minute : sp.minute,
      shareEnabled: !!s.shareEnabled, shareHour: s.shareHour != null ? s.shareHour : sp.shareHour,
      shareMinute: s.shareMinute != null ? s.shareMinute : sp.shareMinute,
      partnerEnabled: !!s.partnerEnabled,
      partnerHour: s.partnerHour != null ? s.partnerHour : sp.partnerHour,
      partnerMinute: s.partnerMinute != null ? s.partnerMinute : sp.partnerMinute,
      commentEnabled: !!s.commentEnabled,
      commentHour: s.commentHour != null ? s.commentHour : sp.commentHour,
      commentMinute: s.commentMinute != null ? s.commentMinute : sp.commentMinute,
      supplementEnabled: !!s.supplementEnabled,
      supplementHour: s.supplementHour != null ? s.supplementHour : sp.supplementHour,
      supplementMinute: s.supplementMinute != null ? s.supplementMinute : sp.supplementMinute,
      couponEnabled: !!s.couponEnabled,
      couponHour: s.couponHour != null ? s.couponHour : sp.couponHour,
      couponMinute: s.couponMinute != null ? s.couponMinute : sp.couponMinute
    }
  }

  async function getDashboard(oid, event) {
    const notice = await getNotice(oid).catch(function (e) {
      log.warn('[dashboard] getNotice fail', e && e.message)
      return { content: '', updatedAt: 0, canEdit: false }
    })
    const qqGroup = await getQQGroup(oid).catch(function (e) {
      log.warn('[dashboard] getQQGroup fail', e && e.message)
      return { qqGroup: '', updatedAt: 0, canEdit: false }
    })
    const cfgMasked = await getConfigMasked(oid)
    const configured = !!(cfgMasked && cfgMasked.configured)
    let authLow = { low: false, remainingDays: 0, mailConfigured: true }
    try { authLow = await checkAuthLowNotice(oid) } catch (e) {
      log.warn('[dashboard] checkAuthLowNotice fail', e && e.message)
    }
    if (!configured) {
      return ok({
        notice: notice, qqGroup: qqGroup, config: cfgMasked || {}, configured: false, authLow: authLow,
        status: null, statusError: { code: 'NO_CONFIG', msg: '尚未配置领克账号' },
        calendar: null, calendarError: { code: 'NO_CONFIG', msg: '尚未配置领克账号' },
        tasks: {}, schedule: null, history: null
      })
    }
    // 先查询状态（顺带续期与同步签到），再并行读取日历、任务状态、定时配置与历史
    const statusRes = await queryStatus(oid)
    const now = new Date(Date.now() + 8 * 3600000)
    const year = Number(event && event.year) || now.getUTCFullYear()
    const month = Number(event && event.month) || now.getUTCMonth() + 1
    const results = await Promise.all([
      getSignMonthCalendar(oid, year, month).catch(function (e) {
        return { ok: false, code: 'CALENDAR_FAIL', msg: (e && e.message) || '签到日历加载失败' }
      }),
      getTaskStatuses(oid).catch(function (e) {
        log.warn('[dashboard] task statuses fail', e && e.message)
        return {}
      }),
      getSchedulePayload(oid).catch(function (e) {
        log.warn('[dashboard] schedule fail', e && e.message)
        return null
      }),
      getHistoryPayload(oid, 30).catch(function (e) {
        log.warn('[dashboard] history fail', e && e.message)
        return null
      })
    ])
    const calendarRes = results[0]
    return ok({
      notice: notice, qqGroup: qqGroup, config: cfgMasked || {}, configured: true, authLow: authLow,
      status: statusRes.ok ? statusRes.data : null,
      statusError: statusRes.ok ? null : { code: statusRes.code || 'STATUS_FAIL', msg: statusRes.msg || '状态查询失败' },
      calendar: calendarRes.ok ? calendarRes.data : null,
      calendarError: calendarRes.ok ? null : { code: calendarRes.code || 'CALENDAR_FAIL', msg: calendarRes.msg || '签到日历加载失败' },
      tasks: results[1],
      schedule: results[2],
      history: results[3],
      year: year,
      month: month
    })
  }

  return {
    getConfigMasked: getConfigMasked,
    getTaskStatuses: getTaskStatuses,
    getHistoryPayload: getHistoryPayload,
    getSchedulePayload: getSchedulePayload,
    getDashboard: getDashboard
  }
}
