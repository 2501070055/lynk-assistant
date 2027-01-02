// cloudfunctions/lynkApi/lib/timer.js — 定时任务触发、授权不足提醒与过期凭据清理
// timerTrigger 按分钟槽位执行六类定时任务（签到/分享/打卡/评论/补签/领券），
// 并负责授权不足提醒、凭据过期宽限清理与合集汇总邮件。
// 登录凭据续期已统一由业务链路 ensureToken 被动续期完成，不再设独立定时保活。
const {
  C_AUTH, C_CONFIG, C_MAIL_LOG, C_SCHEDULE, C_STATE,
  AD_REWARD_DAYS, AD_DAILY_LIMIT,
  TIMER_BATCH_CONCURRENCY, TIMER_MAX_PER_RUN, TIMER_SCAN_LIMIT, SCHEDULE_PAGE_SIZE, SCHEDULE_MAX_PAGES,
  TIMER_BUDGET_MS, CATCHUP_DELAY_MIN, CATCHUP_MAX_PER_RUN, CATCHUP_MAX_ATTEMPTS,
  PARTNER_RALLY_MAX_PER_RUN
} = require('./constants.js')
const { bjDateStr, bjDateTimeStr, bjDayEndTs, credInvalidUntil, credInvalidActive } = require('./calendar.js')
const { hasMailConfig, sendMail, scheduleBatchMailText, taskSucceeded } = require('./mail.js')
const { ok, fail } = require('./response.js')

const log = require('./logger.js').scope('timer')

module.exports = function createTimer(ctx) {
  const db = ctx.db
  const getState = ctx.getState
  const setState = ctx.setState
  const getConfigDoc = ctx.getConfigDoc
  const deleteCaptchaFile = ctx.deleteCaptchaFile
  const credentialDeleteInfo = ctx.credentialDeleteInfo
  const authView = ctx.authView
  const ensureAuth = ctx.ensureAuth
  const isAdmin = ctx.isAdmin
  const taskAuthGate = ctx.taskAuthGate
  const queryStatus = ctx.queryStatus
  const doSign = ctx.doSign
  const doShare = ctx.doShare
  const doPartnerClockin = ctx.doPartnerClockin
  const doComment = ctx.doComment
  const doAutoSupplement = ctx.doAutoSupplement
  const doCouponClaim = ctx.doCouponClaim
  const resolveMail = ctx.resolveMail

async function sendScheduleBatchMail(oid, status, tasks, isUpdate) {
  const st = await getState(oid) || {}
  const now = Date.now()
  const subject = 'ZRUI助手 · 定时任务合集报告' + (isUpdate ? '（领地打卡补跑更新）' : '') + ' · ' + bjDateStr(now)
  const eff = await resolveMail(oid, st)
  const m = await sendMail(eff, subject, scheduleBatchMailText(status, tasks, st.batchMailInclude, isUpdate))
  await setState(oid, { lastBatchMailAt: now, notifyEmailUsed: m.to })
  // 每封实际发出的合集邮件都写一条日志（含补发更新版），仅存聚合数字，不透传任务原始结果中的凭据
  try {
    const map = tasks || {}
    const keys = Object.keys(map)
    const okCount = keys.filter(function (k) { return taskSucceeded(k, map[k]) }).length
    await db.collection(C_MAIL_LOG).add({ data: {
      _openid: oid, at: now, day: bjDateStr(now),
      total: keys.length, okCount: okCount, failCount: keys.length - okCount,
      updated: !!isUpdate
    } })
  } catch (e) { log.warn('[timer] write mail log failed', oid, e && e.message) }
  return m
}

async function checkAuthLowNotice(oid, pre) {
  const cfg = pre && pre.cfg !== undefined ? pre.cfg : await getConfigDoc(oid)
  const credInfo = credentialDeleteInfo(cfg)
  const credBits = {
    credentialExpired: !!credInfo.expired,
    credentialDeleteDays: credInfo.deleteInDays,
    credentialDeleteAt: credInfo.deleteAt,
    credentialGraceDays: credInfo.graceDays
  }
  if (await isAdmin(oid)) {
    return Object.assign({ skipped: true, reason: '管理员无需授权', low: false }, credBits)
  }
  const doc = pre && pre.authDoc !== undefined ? pre.authDoc : await ensureAuth(oid)
  const v = authView(doc)
  const st = (pre && pre.state !== undefined ? pre.state : await getState(oid)) || {}
  const eff = await resolveMail(oid, st)
  const mailReady = hasMailConfig(eff)
  if (v.remainingDays >= 3) {
    return Object.assign({ low: false, remainingDays: v.remainingDays, mailConfigured: mailReady }, credBits)
  }
  const today = bjDateStr()
  if (!mailReady) {
    // 不写去重标记：配置好邮箱后可立即发出
    return Object.assign({ low: true, remainingDays: v.remainingDays, mailConfigured: false, sent: false,
      mailError: '尚未在「通知」页配置发件邮箱与授权码或接收邮箱' }, credBits)
  }
  if (st.lastAuthLowNoticeDay === today) {
    return Object.assign({ low: true, remainingDays: v.remainingDays, mailConfigured: true, sent: false, skipped: true, reason: '今日已提醒过' }, credBits)
  }
  const subject = 'ZRUI助手 · 授权即将到期（剩 ' + v.remainingDays + ' 天）'
  const body = [
    '你好，',
    '你当前 ZRUI助手 的授权剩余 ' + v.remainingDays + ' 天（到期时间：' + bjDateTimeStr(v.expireAt) + '）。',
    '其中免费 ' + v.freeDays + ' 天、管理员授权 ' + v.grantedDays + ' 天、看广告获得 ' + v.adDays + ' 天（免费与广告天数会一直保留）。',
    '',
    '不足 3 天时请尽快到「我的」页申请授权，或观看 15 秒激励视频广告 +' + AD_REWARD_DAYS + ' 天（每天最多 ' + AD_DAILY_LIMIT + ' 次），以免影响每日任务（签到/分享/打卡/评论/补签/领券）与定时任务。',
    '授权到期后每日任务与定时任务均不可使用。'
  ].join('\n')
  const m = await sendMail(eff, subject, body)
  await setState(oid, { lastAuthLowNoticeDay: today, lastAuthLowNoticeAt: Date.now() })
  return Object.assign({ low: true, remainingDays: v.remainingDays, mailConfigured: true, sent: true, to: m.to }, credBits)
}

// 分页读取整张集合：云数据库单次 get 上限 1000，旧版 limit(1000) 在成员 >1000 时会漏掉后面的人。
// 用 _id 游标分页（skip 同样有 1000 上限）；精简 DB 不支持 orderBy/command 时退化为单次读取。
// 返回 { data: [...] }，与原读取结果同形，方便调用方零改动接入。
async function fetchAll(collName) {
  const out = []
  const pageSize = Math.max(1, Number(SCHEDULE_PAGE_SIZE) || 1000)
  const maxPages = Math.max(1, Number(SCHEDULE_MAX_PAGES) || 100)
  let lastId = null
  for (let page = 0; page < maxPages; page++) {
    let q = db.collection(collName)
    const canOrder = typeof q.orderBy === 'function'
    const canCursor = canOrder && db.command && typeof db.command.gt === 'function'
    if (lastId != null) {
      if (canCursor) q = q.where({ _id: db.command.gt(lastId) })
      else if (typeof q.skip === 'function') q = q.skip(page * pageSize)
      else break
    }
    if (canOrder) q = q.orderBy('_id', 'asc')
    const r = await q.limit(pageSize).get()
    const rows = r.data || []
    out.push.apply(out, rows)
    if (rows.length < pageSize) break
    const tail = rows[rows.length - 1]
    if (tail && tail._id != null) lastId = tail._id
    else break
  }
  return { data: out }
}

// 批量读取 state 作为按天去重的缓存，避免逐人调用 getState
async function loadStateCache() {
  const map = {}
  try {
    const stRes = await fetchAll(C_STATE)
    for (const s of (stRes.data || [])) if (s._openid) map[s._openid] = s
  } catch (e) { log.warn('[timer] state cache load fail', e && e.message) }
  return map
}

// 批量读取领克凭据配置，供定时任务预筛跳过过期成员；
// 读取失败返回 null，调用方保守回退到原有逐人执行逻辑，不误杀正常成员。
async function loadConfigCache() {
  try {
    const cfgRes = await fetchAll(C_CONFIG)
    const map = {}
    for (const c of (cfgRes.data || [])) if (c._openid) map[c._openid] = c
    return map
  } catch (e) {
    log.warn('[timer] config cache load fail', e && e.message)
    return null
  }
}

// 授权不足 3 天提醒：每天北京时间 09:00 这一轮跑一次，每用户最多一封（未配邮箱静默，首页会提示）
// 由 tokenCheckTimer 独立触发
async function runAuthLowNotices() {
  const out = []
  const bjLow = new Date(Date.now() + 8 * 3600000)
  if (!(bjLow.getUTCHours() === 9 && bjLow.getUTCMinutes() < 10)) return out
  const authRes = await fetchAll(C_AUTH)
  const authByUid = {}
  ;(authRes.data || []).forEach(function (a) {
    if (!a.uid) return
    const prev = authByUid[a.uid]
    if (!prev || Number(a.updatedAt || 0) > Number(prev.updatedAt || 0)) authByUid[a.uid] = a
  })
  const auths = Object.keys(authByUid).map(function (k) { return authByUid[k] })
  log.info('[timer] auth count', auths.length)
  const stateMap = await loadStateCache()
  const today = bjDateStr()
  for (const a of auths) {
    const uid = a.uid
    if (!uid) continue
    const cached = stateMap[uid]
    if (cached && cached.lastAuthLowNoticeDay === today) {
      out.push({ openid: uid, type: 'authLow', result: { skipped: true, reason: '今日已提醒过（缓存）' } })
      continue
    }
    try { out.push({ openid: uid, type: 'authLow', result: await checkAuthLowNotice(uid, { authDoc: a, state: cached }) }) }
    catch (e) { out.push({ openid: uid, type: 'authLow', error: e.message }) }
  }
  return out
}

async function cleanupStaleConfigs(dryRun) {
  const now = Date.now()
  const report = { dryRun: !!dryRun, scanned: 0, expired: [], duplicate: [], errors: [],
    deletedConfig: 0, deletedState: 0, deletedSchedule: 0, deletedCaptchaFiles: 0 }
  try {
    const all = await fetchAll(C_CONFIG)
    const docs = all.data || []
    report.scanned = docs.length

    const toDelete = {} // docId -> { reason, openid }

    // 规则1：过期凭据（refreshToken 到期后保留 7 天；无到期时间的不判过期，避免误删历史数据）
    docs.forEach(function (d) {
      const info = credentialDeleteInfo(d, now)
      if (info.hasExpireAt && info.canDelete) toDelete[d._id] = { reason: 'expired', openid: d._openid || '' }
    })

    // 规则2：同一手机号被多个微信号导入 -> 只保留最近登录的一条，其余视为"被覆盖"
    const byMobile = {}
    docs.forEach(function (d) {
      const m = String(d.mobile || '').trim()
      if (!m) return
      if (!byMobile[m]) byMobile[m] = []
      byMobile[m].push(d)
    })
    Object.keys(byMobile).forEach(function (m) {
      const list = byMobile[m]
      if (list.length < 2) return
      list.sort(function (a, b) {
        return Number(b.loginAt || b.updatedAt || 0) - Number(a.loginAt || a.updatedAt || 0)
      })
      // 只保留 newest 一条；其余登记为 duplicate（不覆盖已有的 expired 原因）
      for (let i = 1; i < list.length; i++) {
        if (!toDelete[list[i]._id]) {
          toDelete[list[i]._id] = { reason: 'duplicate', openid: list[i]._openid || '' }
        }
      }
    })

    Object.keys(toDelete).forEach(function (id) {
      if (toDelete[id].reason === 'expired') report.expired.push(id)
      else report.duplicate.push(id)
    })

    // 级联删除：同一批被删凭据涉及的 openid（去重），一并清理其状态与定时任务数据
    const affectedOpenids = []
    Object.keys(toDelete).forEach(function (id) {
      const oid = toDelete[id].openid
      if (oid && affectedOpenids.indexOf(oid) < 0) affectedOpenids.push(oid)
    })
    report.affectedOpenids = affectedOpenids

    if (!dryRun) {
      for (const id of Object.keys(toDelete)) {
        try {
          await db.collection(C_CONFIG).doc(id).remove()
          report.deletedConfig++
        } catch (e) {
          report.errors.push({ id: id, collection: C_CONFIG, error: e.message })
        }
      }
      // 按 openid 级联删除 lynk_state / lynk_schedule，并清理云存储中的滑块辅助页
      for (const oid of affectedOpenids) {
        try {
          const stRes = await db.collection(C_STATE).where({ _openid: oid }).limit(TIMER_SCAN_LIMIT).get()
          for (const sdoc of (stRes.data || [])) {
            if (sdoc.pendingLogin && sdoc.pendingLogin.captchaFileId) {
              if (await deleteCaptchaFile(sdoc.pendingLogin.captchaFileId)) report.deletedCaptchaFiles++
            }
          }
        } catch (e) {
          report.errors.push({ openid: oid, collection: 'cloud_storage', error: e.message })
        }
        for (const coll of [C_STATE, C_SCHEDULE]) {
          try {
            const r = await db.collection(coll).where({ _openid: oid }).remove()
            const n = (r && r.stats && r.stats.removed) || 0
            if (coll === C_STATE) report.deletedState += n
            else report.deletedSchedule += n
          } catch (e) {
            report.errors.push({ openid: oid, collection: coll, error: e.message })
          }
        }
      }
    }
  } catch (e) {
    report.error = e.message
  }
  log.info('[cleanupStaleConfigs] ' + JSON.stringify(report))
  return report
}

// 凭据实测失效业务码：用于熔断与避免重复探测
const CRED_INVALID_CODES = { NO_TOKEN: 1, TOKEN_INVALID: 1, TOKEN_REJECT: 1 }
function isCredInvalidCode(code) { return !!(code && CRED_INVALID_CODES[String(code)]) }
function isCredInvalidResult(r) {
  if (!r) return false
  return isCredInvalidCode(r.code) || isCredInvalidCode(r.statusCode) ||
    (r.sign && isCredInvalidCode(r.sign.code)) || (r.status && isCredInvalidCode(r.status.code))
}

// 今日是否已领地打卡成功：兼容新字段 lastPartnerSuccessDay、旧 partnerTask.ok+at 与历史记录
function partnerSuccessToday(st, today) {
  if (!st) return false
  if (st.lastPartnerSuccessDay === today) return true
  const t = st.partnerTask
  if (t && t.ok && t.at && bjDateStr(t.at) === today) return true
  if (Array.isArray(st.partnerHistory)) {
    for (const h of st.partnerHistory) {
      if (h && h.day === today && h.ok) return true
    }
  }
  return false
}

async function runTasksForUser(oid) {
  const result = { steps: [] }
  let status = null
  try {
    const s = await doSign(oid)
    result.sign = (s && s.ok && s.data) ? {
      ok: true, msg: s.data.msg || '', already: !!s.data.already,
      continueDays: (s.data.status && s.data.status.continueDays) != null ? s.data.status.continueDays : null
    } : { ok: false, code: s && s.code, error: (s && s.msg) || '签到失败' }
    result.steps.push((s && s.data && s.data.msg) || '签到成功')
    // 签到已确认凭据失效：跳过紧随其后的 queryStatus，避免同一成员重复跑 ensureToken 探测 + 续期
    if (isCredInvalidCode(s && s.code)) {
      result.skipStatus = true
      return result
    }
  } catch (e) { result.steps.push('签到失败: ' + e.message); result.sign = { ok: false, error: e.message } }
  // 状态查询保留：供定时任务结果展示与合集汇总邮件使用（queryStatus 本身不发邮件）
  try {
    const sr = await queryStatus(oid)
    status = sr && sr.data
    result.status = status
    result.statusCode = sr && sr.code
    // doSign 的 status 只是签到状态码；连续天数以随后状态查询为准，回填给邮件/结果展示
    if (result.sign && result.sign.ok && result.sign.continueDays == null && status && status.continueDays != null) {
      result.sign.continueDays = status.continueDays
    }
  } catch (e) { result.steps.push('状态查询失败: ' + e.message) }
  return result
}

// 定时任务执行包装：统一 try/catch 与结果结构，各任务只声明调用方式与失败文案。
async function safeRun(fn, oid, failText) {
  try {
    const r = await fn()
    const out = { ok: !!(r && r.ok), data: r && r.data }
    if (r && r.code) out.code = r.code
    if (failText) out.error = r && !r.ok ? (r.msg || failText) : ''
    return out
  } catch (e) { return { ok: false, error: e.message } }
}

const TASK_RUNNERS = {
  share: function (oid) { return safeRun(function () { return doShare(oid) }, oid, '文章分享失败') },
  partner: function (oid) { return safeRun(function () { return doPartnerClockin(oid) }, oid, '领地伙伴打卡失败') },
  comment: function (oid) { return safeRun(function () { return doComment(oid) }, oid, '文章评论失败') },
  supplement: function (oid) { return safeRun(function () { return doAutoSupplement(oid) }, oid, '自动补签失败') },
  coupon: function (oid) { return safeRun(function () { return doCouponClaim(oid, true) }, oid, '领券失败') }
}

const runShareForUser = TASK_RUNNERS.share
const runPartnerForUser = TASK_RUNNERS.partner
const runCommentForUser = TASK_RUNNERS.comment
const runSupplementForUser = TASK_RUNNERS.supplement
const runCouponForUser = TASK_RUNNERS.coupon

async function timerTrigger(triggerName) {
  const startedAt = Date.now()
  const results = []
  // 凭据清理定时器：每天 03:00 触发，删除过期 / 被覆盖的登录凭据及其全部关联数据（级联）
  if (triggerName === 'cleanupTimer') {
    try { results.push({ type: 'cleanup', result: await cleanupStaleConfigs(false) }) }
    catch (e) { results.push({ type: 'cleanup', error: e.message }) }
    return results
  }
  // 令牌检查定时器：仅承担授权不足 3 天提醒（每天 09:00 一轮），
  // 与 dailyTaskTimer 的签到等任务分开，避免全员遍历挤占定时任务的 60s
  if (triggerName === 'tokenCheckTimer') {
    try { results.push.apply(results, await runAuthLowNotices()) }
    catch (e) { results.push({ type: 'authLow', error: e.message }) }
    return results
  }
  // 定时任务：定时签到 + 定时分享 + 定时打卡 + 定时评论 + 定时补签 + 定时领券，各自按独立时间窗口执行（每天各一次）
  // 合集监听（notifyOnScheduleBatch，默认关）：开启后 6 个任务不各自发邮件，
  //   而是把当天执行结果暂存 state.batchTaskResults，待所有"已开启的任务"都跑完后发一封汇总邮件。
  try {
    const r = await fetchAll(C_SCHEDULE)
    const jobs = (r.data || []).filter(function (j) {
      return j.enabled || j.shareEnabled || j.partnerEnabled || j.commentEnabled ||
        j.supplementEnabled || j.couponEnabled
    })
    log.info('[timer] enabled schedules', jobs.length)
    // 一次性批量读领克凭据：过期成员在预筛阶段直接跳过，
    // 不占用 3 人并发槽和 45 秒时间预算，也不再白跑 ensureToken 探测 + 续期
    const cfgMap = await loadConfigCache()
    if (cfgMap) log.info('[timer] config cache count', Object.keys(cfgMap).length)
    else log.warn('[timer] config cache unavailable, skip cred prefilter')
    const stateMap = await loadStateCache()
    const bj = new Date(Date.now() + 8 * 3600000)
    const hh = bj.getUTCHours(), mm = bj.getUTCMinutes()
    const bucket = Math.floor(mm / 10) * 10
    const today = bjDateStr()
    // 今日已领地打卡成功的成员数：>0 说明官方活动至少在今日某个时段已开启
    const todayPartnerSuccessCount = Object.keys(stateMap).filter(function (oid) {
      return partnerSuccessToday(stateMap[oid], today)
    }).length
    // 通过「凭据过期 / 授权 / 熔断」三项预筛的成员，供活动窗口跟随补跑复用，避免重复查库
    const eligible = []

    // 定时任务完成标记：只在真正执行成功后再写，
    // 避免函数超时被掐断时误标记导致当天漏跑且不再补跑
    const markAutoDone = async function (oid, field, ok) {
      if (!ok) return
      try {
        const patch = {}
        patch[field] = today
        await setState(oid, patch)
      } catch (e) {
        log.warn('[timer] mark auto done failed', oid, field, e && e.message)
      }
    }
    // 凭据实测失效熔断：写 credInvalid 标记，熔断到当日北京时间 24:00（次日 00:00 自动放行），
    // 预筛阶段跳过当日后续轮次；续期成功 / 重新导入凭据也会立即清除
    const markCredInvalid = async function (oid, rr) {
      const detail = (rr && (rr.error || rr.msg || rr.detail)) ||
        (rr && rr.sign && rr.sign.error) || (rr && rr.status && rr.status.error) ||
        '定时任务检测到领克凭据失效'
      const text = String(detail).slice(0, 200)
      const now = Date.now()
      try {
        await setState(oid, { credInvalid: true, credInvalidAt: now,
          credInvalidUntil: bjDayEndTs(now), credInvalidDetail: text, credInvalidSource: 'timer' })
      } catch (e) { log.warn('[timer] mark credInvalid failed', oid, e && e.message) }
      results.push({ openid: oid, type: 'credInvalid', skip: true,
        reason: '定时任务检测到领克凭据失效，已熔断至今日 24:00', detail: text.slice(0, 120) })
    }
    // 把当天某任务的执行结果累加进 state（按天隔离）
    const recordBatchResult = async function (oid, key, payload) {
      const cur = await getState(oid) || {}
      let b = (cur.batchTaskResults && cur.batchTaskResults.day === today)
        ? cur.batchTaskResults : { day: today, sent: false, results: {} }
      b.results = b.results || {}
      b.results[key] = payload
      await setState(oid, { batchTaskResults: b })
    }
    // 所有已开启任务都已出结果（成功/失败/跳过），或已不可能再执行（补跑次数用尽 / 凭据熔断至次日）时，
    // 发一封汇总邮件（每轮都检查，支持错峰补发）；失败与补跑失败同样照常发信，并写明未执行原因。
    const maybeSendBatch = async function (oid, job, rallyActive) {
      const cur = await getState(oid) || {}
      const b = (cur.batchTaskResults && cur.batchTaskResults.day === today) ? cur.batchTaskResults : null
      if (!b || b.sent) return
      const need = []
      if (job.enabled) need.push('sign')
      if (job.shareEnabled) need.push('share')
      if (job.partnerEnabled) need.push('partner')
      if (job.commentEnabled) need.push('comment')
      if (job.supplementEnabled) need.push('supplement')
      if (job.couponEnabled) need.push('coupon')
      b.results = b.results || {}
      const map = b.results
      const credCooling = credInvalidActive(cur)
      const tried = cur.catchupDay === today ? Number(cur.catchupCount || 0) : 0
      // 判断某个已开启任务当天是否已终结，不再可能产出执行结果
      const settled = need.every(function (k) {
        if (map[k]) return true
        const spec = TASK_SPECS.find(function (s) { return s.key === k })
        if (!spec) return false
        // 领地伙伴：今日已有成员成功时，未成功的成员仍可能在「跟随补跑」中补一次，
        // 不因早上活动未开启的跳过标记或补跑额度耗尽而提前判终结发占位邮件
        if (k === 'partner' && rallyActive && !credCooling &&
            !partnerSuccessToday(cur, today) && cur.partnerRallyDay !== today) return false
        if (cur[spec.mark] === today) return true
        if (spec.skipDay && cur[spec.skipDay] === today) return true
        const p = planOf(job, spec)
        // 计划时间尚未过去补跑延迟窗口，后续轮次仍可能执行（即使今日补跑额度已用尽，
        // 也不能提前把还没到点的任务判为终结）
        if (p.minuteOfDay > minutesNow - CATCHUP_DELAY_MIN) return false
        if (tried >= CATCHUP_MAX_ATTEMPTS) return true
        if (credCooling) return true
        return false
      })
      if (!(need.length > 0 && settled)) return
      // 为未执行任务补齐原因占位，避免邮件里凭空少一项
      let filledMissing = false
      for (const k of need) {
        if (map[k]) continue
        const reason = credCooling
          ? ('登录凭据失效熔断，今日未执行' + (cur.credInvalidDetail ? '（' + String(cur.credInvalidDetail).slice(0, 80) + '）' : ''))
          : '计划时间已过且补跑次数已用尽，今日未执行'
        map[k] = { ok: false, error: reason, code: credCooling ? 'CRED_INVALID' : 'CATCHUP_EXHAUSTED' }
        filledMissing = true
      }
      b.sent = true // 先标记，避免并发重复发送
      await setState(oid, { batchTaskResults: b })
      try {
        const signRes = map.sign || {}
        const m = await sendScheduleBatchMail(oid, signRes.status || null, map)
        results.push({ openid: oid, type: 'batchMail', sent: true, messageId: m.messageId, filledMissing: filledMissing })
      } catch (e) {
        results.push({ openid: oid, type: 'batchMail', error: (e && e.message) || '汇总邮件发送失败' })
      }
    }
    // 补发分支：当天合集邮件已发出，但后续领地活动恢复且跟随补跑打卡成功时，
    // 以最新 batchTaskResults 再发一封「更新」邮件，避免用户停留在「活动未开启/失败」的首封报告。
    // 仅打卡成功才补发，每人每天最多补发一次（batchTaskResults.rallyResent）。
    const resendBatchMail = async function (oid) {
      const cur = await getState(oid) || {}
      const b = (cur.batchTaskResults && cur.batchTaskResults.day === today) ? cur.batchTaskResults : null
      if (!b || !b.sent || b.rallyResent) return
      const p = b.results && b.results.partner
      if (!p || !p.ok || p.skipped || (p.data && p.data.skipped)) return
      b.rallyResent = true
      await setState(oid, { batchTaskResults: b })
      try {
        const m = await sendScheduleBatchMail(oid, (b.results.sign || {}).status || null, b.results, true)
        results.push({ openid: oid, type: 'batchMailResent', sent: true, messageId: m.messageId })
      } catch (e) {
        results.push({ openid: oid, type: 'batchMailResent', error: (e && e.message) || '更新汇总邮件补发失败' })
      }
    }

    // 六类任务的时间窗、完成标记与成功判定集中声明，预筛与执行共用同一套规则
    const TASK_SPECS = [
      { key: 'sign', enabled: 'enabled', hour: 'hour', minute: 'minute', defaultHour: 8,
        mark: 'lastAutoSignDay', run: runTasksForUser,
        ok: function (rr) { return !!(rr && rr.sign && rr.sign.ok) } },
      { key: 'share', enabled: 'shareEnabled', hour: 'shareHour', minute: 'shareMinute', defaultHour: 9,
        mark: 'lastAutoShareDay', run: runShareForUser,
        ok: function (rr) { return !!(rr && rr.ok) } },
      { key: 'partner', enabled: 'partnerEnabled', hour: 'partnerHour', minute: 'partnerMinute', defaultHour: 10,
        mark: 'lastAutoPartnerDay', run: runPartnerForUser,
        // 官方活动未开启不是故障：写当日跳过标记，不再进补跑队列、不消耗补跑次数
        skipDay: 'partnerInactiveDay', skipCodes: { PARTNER_INACTIVE: 1 },
        ok: function (rr) { return !!(rr && rr.ok) } },
      { key: 'comment', enabled: 'commentEnabled', hour: 'commentHour', minute: 'commentMinute', defaultHour: 11,
        mark: 'lastAutoCommentDay', run: runCommentForUser,
        ok: function (rr) { return !!(rr && rr.ok) } },
      { key: 'supplement', enabled: 'supplementEnabled', hour: 'supplementHour', minute: 'supplementMinute', defaultHour: 12,
        mark: 'lastAutoSupplementDay', run: runSupplementForUser,
        ok: function (rr) { return !!(rr && rr.ok) } },
      { key: 'coupon', enabled: 'couponEnabled', hour: 'couponHour', minute: 'couponMinute', defaultHour: 13,
        mark: 'lastAutoCouponDay', run: runCouponForUser,
        ok: function (rr) { return !!(rr && rr.ok) } }
    ]
    const planOf = function (job, spec) {
      const h = job[spec.hour] != null ? Number(job[spec.hour]) : spec.defaultHour
      const m = job[spec.minute] != null ? Number(job[spec.minute]) : 0
      return { h: h, m: m, minuteOfDay: h * 60 + m }
    }
    const hitSpec = function (job, st, spec) {
      if (!job[spec.enabled]) return false
      if (spec.skipDay && st[spec.skipDay] === today) return false
      const p = planOf(job, spec)
      return hh === p.h && Math.floor(p.m / 10) * 10 === bucket && st[spec.mark] !== today
    }
    // 延迟补跑兜底：计划时间已过去 CATCHUP_DELAY_MIN 分钟、且当天仍未成功的任务，
    // 包括被 45s 预算/单轮限量截断的成员，避免他们直接等到次日。
    // 每个任务当天最多补跑 CATCHUP_MAX_ATTEMPTS 次，防持续业务失败反复占槽。
    const minutesNow = hh * 60 + mm
    const catchupSpec = function (job, st, spec) {
      if (!job[spec.enabled]) return false
      if (st[spec.mark] === today) return false
      if (spec.skipDay && st[spec.skipDay] === today) return false
      const p = planOf(job, spec)
      if (p.minuteOfDay > minutesNow - CATCHUP_DELAY_MIN) return false
      const tried = st.catchupDay === today ? Number(st.catchupCount || 0) : 0
      return tried < CATCHUP_MAX_ATTEMPTS
    }

    // 预筛：先按批量凭据缓存跳过过期成员，再每名成员只做一次授权校验与状态读取
    const queue = []
    const lateQueue = []
    for (const job of jobs) {
      const oid = job._openid
      if (!oid) { log.info('[timer] schedule without openid, skip'); continue }
      // 凭据过期预筛：口径与 cleanupStaleConfigs 一致（refreshExpireAt 已过期，含 7 天宽限期）
      // 无 refreshExpireAt 或配置表读取失败时不跳过，避免误杀历史数据
      if (cfgMap && cfgMap[oid]) {
        try {
          const ci = credentialDeleteInfo(cfgMap[oid])
          if (ci.expired) {
            results.push({ openid: oid, type: 'credExpired', skip: true,
              reason: '领克凭据已过期，跳过定时任务以免占用同轮时间',
              deleteInDays: ci.deleteInDays, deleteAt: ci.deleteAt })
            continue
          }
        } catch (e) { log.warn('[timer] cred prefilter error', oid, e && e.message) }
      }
      // 授权闸门：管理员放行；非管理员仅免费试用/授权未到期才执行定时任务
      try {
        const gate = await taskAuthGate(oid)
        if (!gate.allowed) {
          results.push({ openid: oid, type: 'auth', skip: true, reason: gate.reason })
          continue
        }
      } catch (e) { results.push({ openid: oid, type: 'auth', error: e.message }); continue }
      const st = (stateMap && stateMap[oid]) ? stateMap[oid] : (await getState(oid) || {})
      // 凭据熔断：实测失效后熔断至当日北京时间 24:00，次日 00:00 自动放行重试一次
      const coolUntil = credInvalidUntil(st)
      if (credInvalidActive(st)) {
        results.push({ openid: oid, type: 'credInvalid', skip: true,
          reason: '领克凭据已实测失效，熔断跳过（至今日 24:00）', coolUntil: coolUntil })
        continue
      }
      eligible.push({ oid: oid, job: job, st: st })
      const tasks = TASK_SPECS.filter(function (spec) { return hitSpec(job, st, spec) })
      if (tasks.length > 0) {
        queue.push({ oid: oid, job: job, st: st, tasks: tasks, catchup: false })
        continue
      }
      const lateTasks = TASK_SPECS.filter(function (spec) { return catchupSpec(job, st, spec) })
      if (lateTasks.length > 0) {
        const planMin = Math.min.apply(null, lateTasks.map(function (spec) { return planOf(job, spec).minuteOfDay }))
        lateQueue.push({ oid: oid, job: job, st: st, tasks: lateTasks, catchup: true, planMin: planMin })
      } else if (st.notifyOnScheduleBatch) {
        // 即使本轮没有命中任务，开启合集监听的成员也需检查是否该发汇总邮件
        queue.push({ oid: oid, job: job, st: st, tasks: [], catchup: false })
      }
    }
    // 补跑排在正常当桶任务之后，单轮限量、按计划时间从早到晚，不挤占正常任务
    lateQueue.sort(function (a, b) { return a.planMin - b.planMin })
    const catchupLimit = Math.max(0, Number(CATCHUP_MAX_PER_RUN) || 30)
    const catchupPicked = lateQueue.slice(0, catchupLimit)
    queue.push.apply(queue, catchupPicked)
    if (lateQueue.length > catchupPicked.length) {
      results.push({ type: 'catchupDefer', total: lateQueue.length, picked: catchupPicked.length,
        reason: '延迟补跑单轮限量，剩余成员留给下一轮' })
    }
    if (catchupPicked.length) log.info('[timer] catchup queued', catchupPicked.length)

    // 单轮限量 + 时间预算：没轮到的成员标记仍为空，延迟 30 分钟后由 catchup 兜底补跑
    const concurrency = Math.max(1, Number(TIMER_BATCH_CONCURRENCY) || 3)
    const maxPerRun = Math.max(1, Number(TIMER_MAX_PER_RUN) || 30)
    const budgetMs = Math.max(1000, Number(TIMER_BUDGET_MS) || 45000)
    const selected = queue.slice(0, maxPerRun)
    if (queue.length > selected.length) {
      results.push({ type: 'defer', total: queue.length, picked: selected.length,
        reason: '单轮限量，剩余成员留给下一轮' })
      log.info('[timer] defer by maxPerRun', queue.length - selected.length)
    }

    // 单个成员的任务仍按顺序执行，避免同一成员的 state 被并发覆盖
    let rallySuccessThisRun = 0          // 本轮领地打卡真实成功次数（含跟随补跑前的主队列）
    let inactiveThisRun = 0              // 本轮观察到「官方活动未开启」的次数
    const partnerTriedOids = new Set()   // 本轮已实际发起过领地打卡的成员，避免同轮连续两次写请求
    const resendOids = []                // 已发过首封合集邮件、本轮跟随补跑打卡成功的成员，需补发更新邮件
    const runOne = async function (item) {
      const oid = item.oid, batchOn = !!item.st.notifyOnScheduleBatch
      // 补跑次数只在本轮确有任务实际执行时计一次；活动未开启等「当日跳过」不计入，
      // 避免领地伙伴官方关闭活动耗光当天补跑额度，连累评论/领券等其他任务。
      let catchupCounted = false
      const countCatchupOnce = async function () {
        if (!item.catchup || catchupCounted) return
        catchupCounted = true
        const tried = item.st.catchupDay === today ? Number(item.st.catchupCount || 0) : 0
        await setState(oid, { catchupDay: today, catchupCount: tried + 1 })
      }
      for (const spec of item.tasks) {
        try {
          // 评论本地去重：当日已在小程序或前一轮成功发布过评论，定时任务直接跳过，
          // 不再调用领克发评论接口；同时补齐 lastAutoCommentDay 与合集邮件结果
          if (spec.key === 'comment' &&
              (item.st.lastCommentPostedDay === today || item.st.lastCommentSuccessDay === today)) {
            await countCatchupOnce()
            await markAutoDone(oid, spec.mark, true)
            const skipped = { ok: true, already: true, code: 'OK', detail: '当日已成功评论（本地去重），跳过' }
            results.push({ openid: oid, type: 'comment', catchup: !!item.catchup, result: skipped })
            if (batchOn) await recordBatchResult(oid, 'comment', skipped)
            continue
          }
          const rr = await spec.run(oid)
          if (spec.key === 'partner') partnerTriedOids.add(oid)
          // 官方活动未开启等非故障跳过：写当日跳过标记，后续轮次与补跑都不再执行、不消耗补跑次数
          if (spec.skipCodes && rr && spec.skipCodes[rr.code]) {
            const patch = {}
            patch[spec.skipDay] = today
            await setState(oid, patch)
            if (rr.code === 'PARTNER_INACTIVE') inactiveThisRun++
            const reason = rr.error || rr.msg || '活动未开启，跳过'
            const skipped = {
              ok: true, skipped: true, code: rr.code, error: reason,
              data: { skipped: true, msg: reason, code: rr.code }
            }
            results.push({ openid: oid, type: spec.key, catchup: !!item.catchup, skipped: true, result: skipped })
            if (batchOn) await recordBatchResult(oid, spec.key, skipped)
            continue
          }
          // 凭据实测失效：立即熔断并结束该成员本轮剩余任务，不占并发槽和预算
          if (isCredInvalidResult(rr)) {
            if (batchOn) await recordBatchResult(oid, spec.key, rr)
            await markCredInvalid(oid, rr)
            return
          }
          await countCatchupOnce()
          const runOk = spec.ok(rr)
          if (spec.key === 'partner') {
            if (runOk) rallySuccessThisRun++
            else if (rr && rr.code === 'PARTNER_INACTIVE') inactiveThisRun++
          }
          await markAutoDone(oid, spec.mark, runOk)
          results.push({ openid: oid, type: spec.key, catchup: !!item.catchup, result: rr })
          if (batchOn) await recordBatchResult(oid, spec.key, rr)
        } catch (e) {
          if (batchOn) await recordBatchResult(oid, spec.key, { ok: false, error: e.message })
          results.push({ openid: oid, type: spec.key, catchup: !!item.catchup, error: e.message })
        }
      }
    }

    // 按小并发分片执行不同成员，单个成员异常不影响同批其他人
    // 已知今日有人打卡成功时，主队列只占 75% 预算，给「跟随补跑」留出同轮执行时间
    const phaseBudget = todayPartnerSuccessCount > 0 ? Math.floor(budgetMs * 0.75) : budgetMs
    for (let i = 0; i < selected.length; i += concurrency) {
      if (Date.now() - startedAt >= phaseBudget) {
        results.push({ type: 'budget', stoppedAt: i, remaining: selected.length - i,
          reason: '单轮时间预算用尽，剩余成员留给下一轮' })
        log.warn('[timer] stop by time budget', selected.length - i)
        break
      }
      const batch = selected.slice(i, i + concurrency)
      const settled = await Promise.all(batch.map(function (item) {
        return runOne(item).then(function () { return { ok: true } },
          function (e) { return { ok: false, error: (e && e.message) || '成员任务异常' } })
      }))
      settled.forEach(function (s, idx) {
        if (!s.ok) results.push({ openid: batch[idx].oid, type: 'batchError', error: s.error })
      })
    }

    // 领地伙伴「跟随补跑」：当天已有成员打卡成功（说明官方活动窗口已开），
    // 且本轮没有只看到「活动未开启」时，给今日尚未成功、已开启定时打卡的成员各补一次。
    // 不消耗常规补跑次数，绕过早上活动关闭写入的 partnerInactiveDay，
    // 每人每天最多跟随补跑一次（partnerRallyDay），不重复打扰。
    const rallyActive = (todayPartnerSuccessCount > 0 || rallySuccessThisRun > 0) &&
      !(inactiveThisRun > 0 && rallySuccessThisRun === 0)
    log.info('[timer] partner rally check', 'active=' + rallyActive,
      'todaySuccess=' + todayPartnerSuccessCount, 'runSuccess=' + rallySuccessThisRun, 'inactive=' + inactiveThisRun)
    if (rallyActive) {
      const partnerSpec = TASK_SPECS.find(function (s) { return s.key === 'partner' })
      const candidates = []
      for (const e of eligible) {
        if (!e.job.partnerEnabled) continue
        if (partnerTriedOids.has(e.oid)) continue
        const cur = await getState(e.oid) || e.st
        if (partnerSuccessToday(cur, today) || cur.partnerRallyDay === today) continue
        if (credInvalidActive(cur)) continue
        candidates.push({ oid: e.oid, job: e.job, st: cur,
          tasks: [partnerSpec], catchup: false, rally: true,
          planMin: planOf(e.job, partnerSpec).minuteOfDay })
      }
      candidates.sort(function (a, b) { return a.planMin - b.planMin })
      const rallyLimit = Math.max(0, Number(PARTNER_RALLY_MAX_PER_RUN) || 30)
      const rallyPicked = candidates.slice(0, rallyLimit)
      results.push({ type: 'partnerRally', active: true, todaySuccess: todayPartnerSuccessCount,
        runSuccess: rallySuccessThisRun, inactive: inactiveThisRun,
        candidates: candidates.length, picked: rallyPicked.length })
      if (candidates.length > rallyPicked.length) {
        results.push({ type: 'partnerRallyDefer', total: candidates.length, picked: rallyPicked.length,
          reason: '跟随补跑单轮限量，剩余成员留给下一轮' })
      }
      for (const item of rallyPicked) {
        if (!selected.some(function (x) { return x.oid === item.oid })) selected.push(item)
      }
      const runPartnerRally = async function (item) {
        const oid = item.oid, batchOn = !!item.st.notifyOnScheduleBatch
        try {
          const rr = await runPartnerForUser(oid)
          const patch = { partnerRallyDay: today }
          if (isCredInvalidResult(rr)) {
            await setState(oid, patch)
            if (batchOn) await recordBatchResult(oid, 'partner', rr)
            await markCredInvalid(oid, rr)
            return
          }
          const okRun = !!(rr && rr.ok && !rr.skipped)
          if (okRun) {
            patch.lastAutoPartnerDay = today
            patch.partnerInactiveDay = '' // 活动已恢复，清掉早上未开启时的跳过标记
            rallySuccessThisRun++
          } else if (rr && rr.code === 'PARTNER_INACTIVE') {
            patch.partnerInactiveDay = today
            inactiveThisRun++
          }
          await setState(oid, patch)
          results.push({ openid: oid, type: 'partner', rally: true, result: rr })
          if (batchOn) await recordBatchResult(oid, 'partner', rr)
          // 仅当本轮补跑前首封合集邮件已发出，才安排补发更新邮件（避免同轮首封+补发重复）
          if (batchOn && okRun) {
            const bCur = (await getState(oid) || {}).batchTaskResults
            if (bCur && bCur.day === today && bCur.sent && !bCur.rallyResent) resendOids.push(oid)
          }
        } catch (e) {
          results.push({ openid: oid, type: 'partner', rally: true, error: e.message })
        }
      }
      for (let i = 0; i < rallyPicked.length; i += concurrency) {
        if (Date.now() - startedAt >= budgetMs) {
          results.push({ type: 'partnerRallyBudget', stoppedAt: i, remaining: rallyPicked.length - i,
            reason: '单轮时间预算用尽，剩余跟随补跑留给下一轮' })
          break
        }
        const batch = rallyPicked.slice(i, i + concurrency)
        await Promise.all(batch.map(function (item) {
          return runPartnerRally(item).then(function () { return { ok: true } },
            function (e) { return { ok: false, error: (e && e.message) || '跟随补跑异常' } })
        }))
      }
    } else {
      results.push({ type: 'partnerRally', active: false, todaySuccess: todayPartnerSuccessCount,
        runSuccess: rallySuccessThisRun, inactive: inactiveThisRun })
    }

    // 合集监听：全部任务（含跟随补跑）执行完后统一检查是否该发汇总邮件
    for (const item of selected) {
      if (item.st.notifyOnScheduleBatch) {
        try { await maybeSendBatch(item.oid, item.job, rallyActive) }
        catch (e) { results.push({ openid: item.oid, type: 'batchMail', error: (e && e.message) || '汇总邮件发送失败' }) }
      }
    }
    // 首封邮件已发出、但随后跟随补跑成功的成员，补发一封更新版汇总邮件
    for (const oid of resendOids) {
      try { await resendBatchMail(oid) }
      catch (e) { results.push({ openid: oid, type: 'batchMailResent', error: (e && e.message) || '更新汇总邮件补发失败' }) }
    }
  } catch (e) { results.push({ type: 'task', error: e.message }) }
  return results
}

  return { sendScheduleBatchMail, checkAuthLowNotice, runAuthLowNotices, cleanupStaleConfigs, runTasksForUser, runShareForUser, runPartnerForUser, runCommentForUser, runSupplementForUser, runCouponForUser, timerTrigger }
}
