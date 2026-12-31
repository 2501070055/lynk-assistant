// cloudfunctions/lynkApi/lib/auth.js — 任务授权：免费试用、广告续期、申请审批与管理员授权管理
// 依赖常量直接引入；db / 配置读取 / 凭据过期信息由云函数入口注入。
const {
  C_AUTH, C_AUTH_LOG, C_CONFIG, C_MAIL_LOG, C_ERROR_LOG, C_SCHEDULE, C_SETTINGS, C_STATE,
  DEFAULT_DEV_OPENIDS, ADMIN_MOBILE, DAY_MS, FREE_DAYS,
  AD_REWARD_DAYS, AD_DAILY_LIMIT, AD_COOLDOWN_MS
} = require('./constants.js')
const { bjDateStr, bjDayEndTs, credInvalidActive } = require('./calendar.js')
const { effectiveMail, hasMailConfig } = require('./mail-config.js')
const { ok, fail, CODES } = require('./response.js')

const log = require('./logger.js').scope('auth')

module.exports = function createAuth(ctx) {
  const db = ctx.db
  const getConfigDoc = ctx.getConfigDoc
  const credentialDeleteInfo = ctx.credentialDeleteInfo
  const getDefaultMailSender = ctx.getDefaultMailSender

function maskMobile(m) {
  const s = String(m || '').trim()
  if (!s) return ''
  if (s.length <= 7) return s.slice(0, 3) + '****'
  return s.slice(0, 3) + '****' + s.slice(-4)
}

async function isAdmin(oid) {
  const cfg = await getConfigDoc(oid)
  if (cfg && String(cfg.mobile || '').trim() === ADMIN_MOBILE) return true
  return DEFAULT_DEV_OPENIDS.indexOf(oid) >= 0
}

async function getAuthDoc(oid) {
  // 按最近更新取一条，兼容历史并发产生的重复文档
  const r = await db.collection(C_AUTH).where({ uid: oid }).orderBy('updatedAt', 'desc').limit(1).get()
  return (r.data && r.data[0]) || null
}

async function addAuthLog(uid, mobile, type, days, operator, note, requestNote) {
  try {
    await db.collection(C_AUTH_LOG).add({ data: {
      uid: uid, mobile: maskMobile(mobile), type: type,
      days: Number(days) || 0, operator: operator || '', note: note || '',
      requestNote: requestNote || '', createdAt: Date.now()
    } })
  } catch (e) { log.error('[auth log]', e && e.message) }
}

async function ensureAuth(oid) {
  let doc = await getAuthDoc(oid)
  if (doc) return doc
  const cfg = await getConfigDoc(oid)
  const now = Date.now()
  const expire = now + FREE_DAYS * DAY_MS
  const data = {
    // 固定 _id 保证并发首次进入时幂等，不会为同一用户写出两条授权文档
    _id: 'auth_' + oid,
    uid: oid,
    mobile: (cfg && cfg.mobile) || '',
    firstSeenAt: now,
    freeDays: FREE_DAYS,
    freeUntil: expire,
    // baseExpireAt 只由管理员授权决定；免费 7 天(freeUntil)与广告天数(adDays)都是保护底层，
    // 最终 expireAt = max(baseExpireAt, freeUntil) + adDays*DAY_MS，管理员任何操作都无法压掉它们。
    baseExpireAt: expire,
    expireAt: expire,
    grantedDays: 0,
    adDays: 0,
    requestDays: 0,
    requestAt: 0,
    lastAdAt: 0,
    createdAt: now,
    updatedAt: now
  }
  try {
    await db.collection(C_AUTH).add({ data: data })
    doc = data
    // 仅真正新建成功时写免费试用日志，避免并发重复发日志
    await addAuthLog(oid, data.mobile, 'free', FREE_DAYS, 'system', '新用户免费试用 ' + FREE_DAYS + ' 天')
  } catch (e) {
    doc = await getAuthDoc(oid) || data
  }
  return doc
}

function baseExpireOf(d) {
  const doc = d || {}
  if (doc.baseExpireAt != null) return Number(doc.baseExpireAt) || 0
  const adMs = Number(doc.adDays || 0) * DAY_MS
  return Math.max(0, Number(doc.expireAt || 0) - adMs)
}

function freeFloorOf(d) {
  const doc = d || {}
  if (doc.freeUntil != null) return Number(doc.freeUntil) || 0
  if (doc.firstSeenAt != null) return (Number(doc.firstSeenAt) || 0) + FREE_DAYS * DAY_MS
  return Math.max(0, Number(doc.expireAt || 0) - Number(doc.adDays || 0) * DAY_MS - FREE_DAYS * DAY_MS)
}

function effectiveExpire(base, adDays, freeUntil) {
  const b = Math.max(Number(base) || 0, Number(freeUntil) || 0)
  return b + Math.max(0, Number(adDays) || 0) * DAY_MS
}

function authView(doc) {
  const d = doc || {}
  const now = Date.now()
  const freeUntil = freeFloorOf(d)
  // 以计算值为准，确保免费/广告保护底层始终生效（旧文档的 expireAt 可能不含地板）
  const exp = effectiveExpire(baseExpireOf(d), Number(d.adDays || 0), freeUntil)
  const remainMs = Math.max(0, exp - now)
  return {
    uid: d.uid || '',
    mobile: maskMobile(d.mobile),
    remainingDays: Math.ceil(remainMs / DAY_MS),
    expireAt: exp,
    baseExpireAt: baseExpireOf(d),
    freeDays: d.freeDays != null ? Number(d.freeDays) : FREE_DAYS,
    freeUntil: freeUntil,
    onFreeTrial: now < freeUntil && !(Number(d.grantedDays) > 0) && !(Number(d.adDays) > 0),
    grantedDays: Number(d.grantedDays || 0),
    adDays: Number(d.adDays || 0),
    adRewardDays: AD_REWARD_DAYS,
    adDailyLimit: AD_DAILY_LIMIT,
    adUsedToday: (d.adDay === bjDateStr()) ? Number(d.adCountToday || 0) : 0,
    adRemainToday: Math.max(0, AD_DAILY_LIMIT - ((d.adDay === bjDateStr()) ? Number(d.adCountToday || 0) : 0)),
    requestDays: Number(d.requestDays || 0),
    requestAt: Number(d.requestAt || 0),
    requestNote: String(d.requestNote || ''),
    active: remainMs > 0,
    createdAt: Number(d.createdAt || 0)
  }
}

async function taskAuthGate(oid) {
  if (await isAdmin(oid)) return { allowed: true, admin: true, remainingDays: -1 }
  const doc = await ensureAuth(oid)
  const v = authView(doc)
  if (!v.active) {
    return { allowed: false, remainingDays: 0,
      reason: '授权已到期，每日任务与定时任务均不可使用，请到「我的」页申请授权或观看广告增加天数' }
  }
  return { allowed: true, admin: false, remainingDays: v.remainingDays }
}

async function getAuthSettings() {
  try {
    const r = await db.collection(C_SETTINGS).doc('global').get()
    return r.data || {}
  } catch (e) { return {} }
}

async function requestAuth(oid, months, days, note) {
  if (await isAdmin(oid)) return fail('管理员无需授权', 'ADMIN_NO_AUTH')
  // 未配置领克账号（lynk_config 无手机号凭据）不可申请授权，云端门禁防止绕过前端
  const cfgNow = await getConfigDoc(oid)
  if (!cfgNow || !String(cfgNow.mobile || '').trim()) {
    return fail('请先在「配置」页配置领克账号（短信验证码登录或导入 HAR）后再申请授权', 'NO_LINKED_ACCOUNT')
  }
  const m = Math.round(Number(months) || 0)
  const d = Math.round(Number(days) || 0)
  let want = d > 0 ? d : m * 30
  if (!(want > 0)) return fail('请选择授权天数', 'BAD_DAYS')
  want = Math.max(1, Math.min(365, want))
  // 备注：用户申请时填写，最长 200 字；永久保存在 auth 文档与授权日志中
  const memo = String(note || '').trim().slice(0, 200)
  const doc = await ensureAuth(oid)
  await db.collection(C_AUTH).doc(doc._id).update({ data: {
    requestDays: want, requestAt: Date.now(), requestNote: memo, updatedAt: Date.now()
  } })
  await addAuthLog(oid, doc.mobile, 'request', want, 'self',
    '申请授权 ' + want + ' 天' + (memo ? ' · 备注：' + memo : ''), memo)
  return ok({ requestDays: want, view: authView(await getAuthDoc(oid)) })
}

async function watchAdReward(oid) {
  if (await isAdmin(oid)) return fail('管理员无需授权', 'ADMIN_NO_AUTH')
  const doc = await ensureAuth(oid)
  const now = Date.now()
  const today = bjDateStr()
  const sameDay = doc.adDay === today
  // 当天已看次数（按北京时间日期隔离，跨天自动归零）
  const usedToday = sameDay ? Number(doc.adCountToday || 0) : 0
  if (usedToday >= AD_DAILY_LIMIT) {
    return fail('今日观看广告已达上限（' + AD_DAILY_LIMIT + ' 次），明天再来吧', 'AD_DAILY_LIMIT')
  }
  const last = Number(doc.lastAdAt || 0)
  if (last && now - last < AD_COOLDOWN_MS) return fail('领取过快，请稍后再看', 'AD_COOLDOWN')
  // 条件原子自增：相同文档并发请求不会互相覆盖 adCountToday / adDays，
  // 当日仅允许 adCountToday < AD_DAILY_LIMIT 的请求自增；跨天时仅一个请求能把 adDay 切到今天。
  const _ = db.command
  const where = { _id: doc._id }
  if (sameDay) {
    where.adDay = today
    where.adCountToday = _.lt(AD_DAILY_LIMIT)
  } else {
    where.adDay = _.neq(today)
  }
  const patch = {
    // 广告天数单独累加，绝不写进 baseExpireAt；免费地板与广告天数都不受管理员操作影响
    adDays: _.inc(AD_REWARD_DAYS),
    lastAdAt: now,
    adDay: today,
    updatedAt: now
  }
  if (sameDay) patch.adCountToday = _.inc(1)
  else patch.adCountToday = 1
  let updated = 0
  try {
    const r = await db.collection(C_AUTH).where(where).update({ data: patch })
    updated = r && r.stats ? Number(r.stats.updated || 0) : 1
  } catch (e) {
    log.error('[watchAdReward] atomic update fail', e && e.message)
    return fail('领取失败，请稍后重试', 'EXCEPTION')
  }
  if (!updated) return fail('领取过快或今日已达上限，请稍后再试', 'AD_COOLDOWN')
  // 原子自增后重读最新文档，按最终 adDays 重算 expireAt（幂等，并发交叉也最终一致）
  const latest = await getAuthDoc(oid) || doc
  const base = Math.max(baseExpireOf(latest), now)
  await db.collection(C_AUTH).doc(doc._id).update({ data: {
    expireAt: effectiveExpire(base, latest.adDays, freeFloorOf(latest))
  } })
  await addAuthLog(oid, doc.mobile, 'ad', AD_REWARD_DAYS, 'self', '观看广告 +' + AD_REWARD_DAYS + ' 天授权')
  const used = Number(latest.adCountToday || usedToday + 1)
  return ok(Object.assign(authView(await getAuthDoc(oid)), {
    rewardedDays: AD_REWARD_DAYS,
    adUsedToday: used,
    adRemainToday: Math.max(0, AD_DAILY_LIMIT - used)
  }))
}

function mobileSuffix(suffix) {
  const s = String(suffix || '').replace(/\D/g, '')
  return s ? s.slice(-4) : ''
}

async function adminListAuth(oid, suffix) {
  if (!(await isAdmin(oid))) return fail('仅管理员可用', 'NO_PERMISSION')
  const r = await db.collection(C_AUTH).limit(1000).get()
  // 手机号回填：管理员等免授权用户的 auth 文档 mobile 可能为空（身份实际由 lynk_config 手机号判定），
  // 从 lynk_config 按 openid 取真实手机号回填，确保列表显示手机号而非「未知用户」。
  const cfgAll = await db.collection(C_CONFIG).limit(1000).get()
  const mobileByOid = {}
  // 管理员识别：列表/日志中管理员手机号明文展示，其他用户保持脱敏
  const adminOid = {}
  // 凭据映射（与 adminCredentialStats 同口径）：按 openid 去重取最近一条，
  // 手机号非空且持有 token/refreshToken 才算已配置。
  const credByOid = {}
  ;(cfgAll.data || []).forEach(function (c) {
    const id = String(c._openid || '')
    if (id && c.mobile) {
      mobileByOid[id] = c.mobile
      if (String(c.mobile).trim() === ADMIN_MOBILE) adminOid[id] = true
    }
    if (!id || !String(c.mobile || '').trim() || !(c.token || c.refreshToken)) return
    const prev = credByOid[id]
    if (!prev || (c.updatedAt || c.loginAt || 0) > (prev.updatedAt || prev.loginAt || 0)) credByOid[id] = c
  })
  DEFAULT_DEV_OPENIDS.forEach(function (id) { adminOid[id] = true })
  // 失效标记：lynk_state 的 credInvalid
  const stRes = await db.collection(C_STATE).limit(1000).get()
  const invalidByOid = {}
  ;(stRes.data || []).forEach(function (s) {
    const id = String(s._openid || '')
    if (id && credInvalidActive(s)) invalidByOid[id] = true
  })
  const sf = mobileSuffix(suffix)
  // 已注销用户的授权文档仅作匿名留存（deletedAt 标记，手机号/申请信息已清空），不再出现在授权列表；
  // 历史并发可能产生同 uid 多条，按 uid 取最近更新的一条，避免同一用户在列表出现两行。
  const byUid = {}
  ;(r.data || []).forEach(function (u) {
    if (!u.uid || u.deletedAt) return
    const prev = byUid[u.uid]
    if (!prev || Number(u.updatedAt || 0) > Number(prev.updatedAt || 0)) byUid[u.uid] = u
  })
  let users = Object.keys(byUid).map(function (k) { return byUid[k] })
  users = users.map(function (u) {
    if (!u.mobile) {
      const fromCfg = mobileByOid[u.uid]
      if (fromCfg) u.mobile = fromCfg
      else if (DEFAULT_DEV_OPENIDS.indexOf(u.uid) >= 0) u.mobile = ADMIN_MOBILE
    }
    return u
  })
  if (sf) users = users.filter(function (u) { return String(u.mobile || '').slice(-4) === sf })
  const now = Date.now()
  users = users.map(function (u) {
    const v = authView(u)
    // 管理员账号手机号明文展示，其他用户保持 authView 的脱敏格式
    if (adminOid[v.uid] && String(u.mobile || '').trim()) v.mobile = String(u.mobile).trim()
    const cfg = credByOid[v.uid]
    // 未配置账号（无领克凭据）不标有效/无效；已配置按过期或 credInvalid 判无效
    if (!cfg) v.credStatus = 'unconfigured'
    else {
      const info = credentialDeleteInfo(cfg, now)
      v.credStatus = (info.expired || invalidByOid[v.uid]) ? 'invalid' : 'valid'
    }
    return v
  })
  users.sort(function (a, b) {
    const ra = b.requestAt || 0, rb = a.requestAt || 0
    if (ra !== rb) return ra - rb
    return (b.createdAt || 0) - (a.createdAt || 0)
  })
  return ok({ users: users, total: users.length, suffix: sf })
}

async function adminCredentialStats(oid) {
  if (!(await isAdmin(oid))) return fail('仅管理员可用', 'NO_PERMISSION')
  const now = Date.now()
  const cfgRes = await db.collection(C_CONFIG).limit(1000).get()
  const byOid = {}
  ;(cfgRes.data || []).forEach(function (c) {
    const id = String(c._openid || '')
    if (!id || !String(c.mobile || '').trim()) return
    if (!(c.token || c.refreshToken)) return
    const prev = byOid[id]
    if (!prev || (c.updatedAt || c.loginAt || 0) > (prev.updatedAt || prev.loginAt || 0)) byOid[id] = c
  })
  const stRes = await db.collection(C_STATE).limit(1000).get()
  const invalidByOid = {}
  ;(stRes.data || []).forEach(function (s) {
    const id = String(s._openid || '')
    if (id && credInvalidActive(s)) invalidByOid[id] = true
  })
  let valid = 0, invalid = 0
  Object.keys(byOid).forEach(function (id) {
    const info = credentialDeleteInfo(byOid[id], now)
    if (info.expired || invalidByOid[id]) invalid++
    else valid++
  })
  return ok({ total: valid + invalid, valid: valid, invalid: invalid })
}

// 管理员实时看板：凭据有效人员的今日定时任务完成情况 + 合集邮件发送情况。
// 每次调用直读数据库、不做缓存；只返回聚合数字与脱敏手机号，
// 绝不透传 batchTaskResults 原始内容（其中可能含凭据快照）。
const BOARD_TASKS = [
  { key: 'sign', label: '定时签到', autoField: 'lastAutoSignDay', doneDay: 'lastSignSuccessDay' },
  { key: 'share', label: '文章分享', autoField: 'lastAutoShareDay', doneDay: 'lastShareSuccessDay' },
  { key: 'partner', label: '领地打卡', autoField: 'lastAutoPartnerDay', doneDay: 'lastPartnerSuccessDay' },
  { key: 'comment', label: '文章评论', autoField: 'lastAutoCommentDay', doneDay: 'lastCommentSuccessDay' },
  { key: 'supplement', label: '一键补签', autoField: 'lastAutoSupplementDay' },
  { key: 'coupon', label: '领券中心', autoField: 'lastAutoCouponDay' }
]

function boardTaskEnabled(j, key) {
  return key === 'sign' ? !!j.enabled : !!j[key + 'Enabled']
}

function boardTaskDoneOnDay(st, t, day) {
  return st[t.autoField] === day ||
    (t.doneDay && st[t.doneDay] === day) ||
    (t.key === 'sign' && Array.isArray(st.signDays) && st.signDays.indexOf(day) >= 0) ||
    (t.key === 'supplement' && Array.isArray(st.supplementHistory) &&
      st.supplementHistory.some(function (h) { return h && h.day === day })) ||
    (t.key === 'coupon' && st.couponTask && st.couponTask.at && bjDateStr(st.couponTask.at) === day)
}

async function adminTaskBoard(oid) {
  if (!(await isAdmin(oid))) return fail('仅管理员可用', 'NO_PERMISSION')
  const now = Date.now()
  const today = bjDateStr(now)
  const [cfgRes, stRes, schRes] = await Promise.all([
    db.collection(C_CONFIG).limit(1000).get(),
    db.collection(C_STATE).limit(1000).get(),
    db.collection(C_SCHEDULE).limit(1000).get()
  ])
  const cfgByOid = {}
  ;(cfgRes.data || []).forEach(function (c) {
    const id = String(c._openid || '')
    if (!id || !String(c.mobile || '').trim() || !(c.token || c.refreshToken)) return
    const prev = cfgByOid[id]
    if (!prev || (c.updatedAt || c.loginAt || 0) > (prev.updatedAt || prev.loginAt || 0)) cfgByOid[id] = c
  })
  const stByOid = {}
  ;(stRes.data || []).forEach(function (s) {
    const id = String(s._openid || '')
    if (id) stByOid[id] = s
  })
  const schByOid = {}
  ;(schRes.data || []).forEach(function (j) {
    const id = String(j._openid || '')
    if (id) schByOid[id] = j
  })

  // 凭据有效口径与 adminCredentialStats 完全一致：未过期且未处于熔断期
  const validOids = Object.keys(cfgByOid).filter(function (id) {
    const info = credentialDeleteInfo(cfgByOid[id], now)
    return !info.expired && !credInvalidActive(stByOid[id] || {}, now)
  })
  const auto = {}, any = {}, enabledByTask = {}
  BOARD_TASKS.forEach(function (t) { auto[t.key] = 0; any[t.key] = 0; enabledByTask[t.key] = 0 })
  let enabledUsers = 0, activeAutoUsers = 0
  validOids.forEach(function (id) {
    const st = stByOid[id] || {}
    const j = schByOid[id] || {}
    let dayAuto = 0
    BOARD_TASKS.forEach(function (t) {
      const enabled = boardTaskEnabled(j, t.key)
      if (enabled) enabledByTask[t.key]++
      if (st[t.autoField] === today) { auto[t.key]++; dayAuto++ }
      if (boardTaskDoneOnDay(st, t, today)) any[t.key]++
    })
    if (BOARD_TASKS.some(function (t) { return boardTaskEnabled(j, t.key) })) enabledUsers++
    if (dayAuto > 0) activeAutoUsers++
  })

  // 邮件数据仅统计「已配置接收邮箱」的用户（含已熔断者，其失败说明同样会发信）
  // 发件口径：本人自有优先，否则继承管理员默认发件配置
  let adminSender = null
  try { if (getDefaultMailSender) adminSender = await getDefaultMailSender() } catch (e) { /* 忽略 */ }
  const mail = { batchSentToday: 0, batchPending: 0, listenEnabled: 0, mailConfigured: 0,
    adminMailReady: !!(adminSender && adminSender.mailUser && adminSender.mailPass),
    ownSenderUsers: 0, inheritedSenderUsers: 0,
    authLowSentToday: 0, sentCountToday: 0, recent: [] }
  Object.keys(stByOid).forEach(function (id) {
    const st = stByOid[id] || {}
    if (!String(st.notifyEmail || '').trim()) return
    const eff = effectiveMail(st, adminSender)
    if (hasMailConfig(eff)) {
      mail.mailConfigured++
      if (eff.hasOwnSender) mail.ownSenderUsers++
      else mail.inheritedSenderUsers++
    }
    if (st.notifyOnScheduleBatch) mail.listenEnabled++
    if (st.lastAuthLowNoticeDay === today) mail.authLowSentToday++
    const sentAt = Number(st.lastBatchMailAt || 0)
    if (sentAt && bjDateStr(sentAt) === today) mail.batchSentToday++
    const b = st.batchTaskResults
    if (st.notifyOnScheduleBatch && b && b.day === today && !b.sent) mail.batchPending++
  })

  // 最近合集发信：今天 + 昨天全部实际发出的邮件（含补发更新版），前端分页展示。
  // 每行的 okCount/failCount 是「该封邮件发出当时」的结果；当日行另给 liveOk/liveTotal
  // 反映该用户此刻的实际完成数，避免手动成功后仍停留在首封邮件的旧数字。
  const yesterdayStart = bjDayEndTs(now - 2 * DAY_MS)
  const yesterday = bjDateStr(now - DAY_MS)
  const logRes = await db.collection(C_MAIL_LOG).orderBy('at', 'desc').limit(1000).get()
  const recentRows = []
  const seen = {}
  const makeRow = function (id, at, okCount, failCount, total, updated) {
    const day = bjDateStr(at)
    const st = stByOid[id] || {}
    const j = schByOid[id] || {}
    const enabledTotal = BOARD_TASKS.filter(function (t) { return boardTaskEnabled(j, t.key) }).length
    const liveOk = day === today
      ? BOARD_TASKS.filter(function (t) { return boardTaskDoneOnDay(st, t, day) }).length
      : null
    return {
      mobile: maskMobile(cfgByOid[id] && cfgByOid[id].mobile) || '未配置',
      at: at, day: day, sentToday: day === today, updated: !!updated,
      total: total, okCount: okCount, failCount: failCount,
      liveOk: liveOk, liveTotal: liveOk == null ? null : enabledTotal
    }
  }
  const pushRow = function (id, row) {
    // 邮件看板只呈现配置了接收邮箱的用户
    if (!String((stByOid[id] || {}).notifyEmail || '').trim()) return
    const key = row.mobile + '@' + Math.floor(row.at / 1000) + '@' + row.okCount + '@' + row.failCount
    if (seen[key]) return
    seen[key] = true
    recentRows.push(row)
  }
  ;(logRes.data || []).forEach(function (l) {
    const at = Number(l.at || 0)
    const id = String(l._openid || '')
    if (!at || at < yesterdayStart || !id) return
    const total = Number(l.total || 0)
    const okCount = Number(l.okCount || 0)
    const failCount = l.failCount != null ? Number(l.failCount) : Math.max(0, total - okCount)
    pushRow(id, makeRow(id, at, okCount, failCount, total || (okCount + failCount), l.updated))
  })
  // 兼容上线前没有逐封日志的历史发信记录（从 state.lastBatchMailAt 补齐）
  Object.keys(stByOid).forEach(function (id) {
    const st = stByOid[id] || {}
    const at = Number(st.lastBatchMailAt || 0)
    if (!at || at < yesterdayStart) return
    const results = (st.batchTaskResults && st.batchTaskResults.day === bjDateStr(at) &&
      st.batchTaskResults.results) || {}
    const keys = Object.keys(results)
    const okCount = keys.filter(function (k) { return results[k] && results[k].ok }).length
    pushRow(id, makeRow(id, at, okCount, keys.length - okCount, keys.length, false))
  })
  recentRows.sort(function (a, b) { return b.at - a.at })
  mail.recent = recentRows
  mail.recentDays = [yesterday, today]
  mail.sentCountToday = recentRows.filter(function (r) { return r.day === today }).length

  return ok({
    day: today, updatedAt: now,
    cred: { total: Object.keys(cfgByOid).length, valid: validOids.length,
      invalid: Object.keys(cfgByOid).length - validOids.length },
    schedule: { enabledUsers: enabledUsers, enabledByTask: enabledByTask },
    tasks: { auto: auto, any: any, validUsers: validOids.length, activeAutoUsers: activeAutoUsers },
    mail: mail
  })
}

function bjErrorClock(ts) {
  const d = new Date(Number(ts) + 8 * 3600000)
  const p = function (n) { return n < 10 ? '0' + n : '' + n }
  return p(d.getUTCHours()) + ':' + p(d.getUTCMinutes()) + ':' + p(d.getUTCSeconds())
}

// 管理员错误日志看板：今天 + 昨天（北京时间）两自然日的云函数错误日志，供展示与一键复制。
// 只返回格式化后的错误文本，不含凭据与用户个人隐私。
async function adminErrorLogs(oid) {
  if (!(await isAdmin(oid))) return fail('仅管理员可用', 'NO_PERMISSION')
  const now = Date.now()
  const today = bjDateStr(now)
  const yesterday = bjDateStr(now - DAY_MS)
  const start = bjDayEndTs(now - 2 * DAY_MS)
  const _ = db.command
  let docs = []
  try {
    const r = await db.collection(C_ERROR_LOG).where({ at: _.gte(start) })
      .orderBy('at', 'desc').limit(600).get()
    docs = r.data || []
  } catch (e) {
    log.warn('[adminErrorLogs] read fail', e && e.message)
  }
  // 今天、昨天各保留最近 300 条，避免某一天日志过多时把另一天挤掉
  const logsToday = []
  const logsYesterday = []
  docs.forEach(function (d) {
    const at = Number(d.at || 0)
    if (!at) return
    const day = d.day || bjDateStr(at)
    if (day !== today && day !== yesterday) return
    const text = String(d.text || '').slice(0, 1200)
    const tag = String(d.tag || '[lynkApi]')
    const clock = bjErrorClock(at)
    const entry = {
      at: at, day: day, tag: tag, text: text,
      timeText: (day === yesterday ? '昨天 ' : '今天 ') + clock,
      line: '[' + day + ' ' + clock + ']' + tag + ' ' + text
    }
    const bucket = day === today ? logsToday : logsYesterday
    if (bucket.length < 300) bucket.push(entry)
  })
  const logs = logsToday.concat(logsYesterday)
  return ok({
    days: [yesterday, today], today: today, yesterday: yesterday,
    total: logs.length,
    countToday: logs.filter(function (l) { return l.day === today }).length,
    countYesterday: logs.filter(function (l) { return l.day === yesterday }).length,
    logs: logs
  })
}

async function adminAuthLogs(oid, suffix) {
  if (!(await isAdmin(oid))) return fail('仅管理员可用', 'NO_PERMISSION')
  const r = await db.collection(C_AUTH_LOG).orderBy('createdAt', 'desc').limit(500).get()
  // 管理员账号在授权记录中手机号明文展示，其他用户保持落库时的脱敏值
  const cfgRes = await db.collection(C_CONFIG).limit(1000).get()
  const adminOid = {}
  DEFAULT_DEV_OPENIDS.forEach(function (id) { adminOid[id] = true })
  ;(cfgRes.data || []).forEach(function (c) {
    if (c && c._openid && String(c.mobile || '').trim() === ADMIN_MOBILE) adminOid[String(c._openid)] = true
  })
  const sf = mobileSuffix(suffix)
  let logs = r.data || []
  if (sf) logs = logs.filter(function (l) { return String(l.mobile || '').slice(-4) === sf })
  logs.forEach(function (l) {
    if (l.uid && adminOid[l.uid]) l.mobile = ADMIN_MOBILE
    // 两类：request = 用户申请授权（仅用户备注可复制）；system = 系统/管理员分配（含广告，不提供复制）
    l.category = l.type === 'request' ? 'request' : 'system'
    let rn = String(l.requestNote || '')
    if (!rn && l.category === 'request') {
      // 兼容历史日志：从 note 中拆解出用户原始备注
      const idx = String(l.note || '').indexOf('备注：')
      if (idx >= 0) rn = String(l.note).slice(idx + 3)
    }
    l.copyNote = l.category === 'request' ? rn : ''
  })
  return ok({ logs: logs, total: logs.length, suffix: sf })
}

async function adminGrant(oid, target, kind, days) {
  if (!(await isAdmin(oid))) return fail('仅管理员可用', 'NO_PERMISSION')
  target = String(target || '')
  if (!target) return fail('缺少目标用户', 'NO_TARGET')
  const u = await getAuthDoc(target)
  if (!u) return fail('未找到该用户', 'NO_USER')
  const now = Date.now()
  let want = Math.round(Number(days) || 0)
  // 广告天数 + 免费 7 天都是保护底层：管理员任何操作都不改它们，最终到期始终叠加
  const adDays = Number(u.adDays || 0)
  const floor = freeFloorOf(u)
  const keep = (adDays > 0 ? '广告 ' + adDays + ' 天' : '') + (adDays > 0 && now < floor ? '、' : '') + (now < floor ? '免费 ' + (u.freeDays != null ? Number(u.freeDays) : FREE_DAYS) + ' 天' : '')
  const keepNote = keep ? '（保留' + keep + '）' : ''
  let baseExpire, note, logDays, grantedDays = Number(u.grantedDays || 0)
  if (kind === 'approve') {
    want = Number(u.requestDays || 0)
    if (!(want > 0)) return fail('该用户没有待处理申请', 'NO_REQUEST')
    baseExpire = Math.max(baseExpireOf(u), now) + want * DAY_MS
    grantedDays += want
    note = '批准授权申请 ' + want + ' 天' + keepNote
    logDays = want
  } else if (kind === 'cancel') {
    baseExpire = now - 1000
    grantedDays = 0
    note = '取消管理员授权' + keepNote
    logDays = 0
  } else if (kind === 'set') {
    // 仅「改天数」为直接设定：覆盖管理员授权天数并从当前时间重算
    if (!(want > 0)) return fail('请输入有效天数', 'BAD_DAYS')
    want = Math.min(3650, want)
    baseExpire = now + want * DAY_MS
    grantedDays = want
    note = '修改授权为 ' + want + ' 天' + keepNote
    logDays = want
  } else {
    // 其余授权批准动作（含重新授权）一律累计授权天数并顺延到期
    if (!(want > 0)) return fail('请输入有效天数', 'BAD_DAYS')
    want = Math.min(3650, want)
    baseExpire = Math.max(baseExpireOf(u), now) + want * DAY_MS
    grantedDays += want
    note = (kind === 'reauthorize' ? '重新授权 ' : '授权 ') + want + ' 天' + keepNote
    logDays = want
  }
  await db.collection(C_AUTH).doc(u._id).update({ data: {
    baseExpireAt: baseExpire,
    expireAt: effectiveExpire(baseExpire, adDays, floor),
    adDays: adDays,
    grantedDays: grantedDays,
    requestDays: 0,
    requestAt: 0,
    updatedAt: now
  } })
  await addAuthLog(target, u.mobile, kind, logDays, oid, note)
  return ok({ view: authView(await getAuthDoc(target)), note: note })
}

async function adminSetAdConfig(oid, adUnitId) {
  if (!(await isAdmin(oid))) return fail('仅管理员可用', 'NO_PERMISSION')
  const id = String(adUnitId || '').trim()
  const patch = { adUnitId: id, updatedAt: Date.now(), updatedBy: oid }
  try {
    await db.collection(C_SETTINGS).doc('global').set({ data: patch })
  } catch (e) {
    try { await db.collection(C_SETTINGS).add({ data: Object.assign({ _id: 'global' }, patch) }) }
    catch (e2) { return fail('广告配置保存失败', 'SAVE_FAIL') }
  }
  return ok({ adUnitId: id })
}

// 当前用户的授权视图（管理员返回 unlimited；普通用户按免费+广告+管理员授权合并计算）
async function getAuthViewForClient(oid) {
  const cfgNow = await getConfigDoc(oid)
  const adminNow = await isAdmin(oid)
  log.info('getMyAuth', JSON.stringify({ oid: oid, cfgMobile: (cfgNow && cfgNow.mobile) || '', isAdmin: adminNow }))
  const configured = !!(cfgNow && String(cfgNow.mobile || '').trim())
  if (adminNow) {
    return ok({ isAdmin: true, configured: true, active: true, unlimited: true, remainingDays: -1,
      mobile: ADMIN_MOBILE, grantedDays: 0, adDays: 0, requestDays: 0, onFreeTrial: false })
  }
  return ok(Object.assign({ isAdmin: false, configured: configured }, authView(await ensureAuth(oid))))
}

// 激励视频广告位 ID（管理员在设置里配置）
async function getAdConfig(oid) {
  const s = await getAuthSettings()
  return ok({ adUnitId: s.adUnitId || '' })
}

  return { maskMobile, isAdmin, getAuthDoc, addAuthLog, ensureAuth, baseExpireOf, freeFloorOf, effectiveExpire, authView, taskAuthGate, getAuthSettings, requestAuth, watchAdReward, mobileSuffix, adminListAuth, adminCredentialStats, adminTaskBoard, adminErrorLogs, adminAuthLogs, adminGrant, adminSetAdConfig, getAuthViewForClient, getAdConfig }
}
