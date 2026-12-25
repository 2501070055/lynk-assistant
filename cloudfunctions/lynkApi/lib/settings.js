// cloudfunctions/lynkApi/lib/settings.js — 公告、HAR 展示框、通知邮箱、定时配置、登录凭据保活等设置类接口
const {
  C_NOTICE, C_SETTINGS, C_SCHEDULE, DEFAULT_DEV_OPENIDS, SCHEDULE_SPREAD_SPECS,
  CRED_KEEPALIVE_DAYS, CRED_KEEPALIVE_HOUR, CRED_KEEPALIVE_MINUTE
} = require('./constants.js')
const { spreadTimes, isDefaultSlot } = require('./schedule-spread.js')
const { bjDateStr } = require('./calendar.js')
const { sendMail } = require('./mail.js')
const { ok, fail } = require('./response.js')
const log = require('./logger.js').scope('settings')

module.exports = function createSettings(ctx) {
  const db = ctx.db
  const isAdmin = ctx.isAdmin
  const getState = ctx.getState
  const setState = ctx.setState
  const taskAuthGate = ctx.taskAuthGate
  const getSchedulePayload = ctx.getSchedulePayload

async function getNoticeDoc() {
  try {
    const r = await db.collection(C_NOTICE).doc('global').get()
    return r && r.data
  } catch (e) { return null }
}

async function getNotice(oid) {
  const doc = await getNoticeDoc()
  // 白名单优先取公告文档里的 devOpenids（便于不重新部署即可调整），缺省用常量
  const devList = (doc && Array.isArray(doc.devOpenids) && doc.devOpenids.length)
    ? doc.devOpenids : DEFAULT_DEV_OPENIDS
  return {
    content: (doc && doc.content) || '',
    updatedAt: (doc && doc.updatedAt) || 0,
    canEdit: devList.indexOf(oid) >= 0
  }
}

async function saveNotice(oid, content) {
  const doc = await getNoticeDoc()
  const devList = (doc && Array.isArray(doc.devOpenids) && doc.devOpenids.length)
    ? doc.devOpenids : DEFAULT_DEV_OPENIDS
  if (devList.indexOf(oid) < 0) return fail('仅开发者可以编辑公告', 'NO_PERMISSION')
  const text = String(content == null ? '' : content).slice(0, 2000)
  const patch = {
    content: text,
    updatedAt: Date.now(),
    updatedBy: oid,
    devOpenids: devList
  }
  try {
    await db.collection(C_NOTICE).doc('global').set({ data: patch })
  } catch (e) {
    // 文档不存在时 set 会自动创建；此处兜底用 add 指定 _id
    try { await db.collection(C_NOTICE).add({ data: Object.assign({ _id: 'global' }, patch) }) }
    catch (e2) { return fail((e2 && e2.message) || '公告保存失败', 'SAVE_FAIL') }
  }
  return ok({ content: text, updatedAt: patch.updatedAt })
}

async function getHarBoxes(oid) {
  let d = {}
  try {
    const r = await db.collection(C_SETTINGS).doc('harBoxes').get()
    d = (r && r.data) || {}
  } catch (e) { d = {} }
  return {
    box1: String(d.box1 || ''),
    box2: String(d.box2 || ''),
    updatedAt: d.updatedAt || 0,
    canEdit: await isAdmin(oid)
  }
}

async function saveHarBoxes(oid, box1, box2) {
  if (!(await isAdmin(oid))) return fail('仅管理员可用', 'NO_PERMISSION')
  const v1 = String(box1 == null ? '' : box1).slice(0, 2000)
  const v2 = String(box2 == null ? '' : box2).slice(0, 2000)
  const patch = { box1: v1, box2: v2, updatedAt: Date.now(), updatedBy: oid }
  try {
    await db.collection(C_SETTINGS).doc('harBoxes').set({ data: patch })
  } catch (e) {
    try { await db.collection(C_SETTINGS).add({ data: Object.assign({ _id: 'harBoxes' }, patch) }) }
    catch (e2) { return fail('保存失败', 'SAVE_FAIL') }
  }
  return ok({ box1: v1, box2: v2, updatedAt: patch.updatedAt })
}

// ---------- 通知邮箱 ----------
async function saveMail(oid, event) {
  const m = (event && event.mail) || {}
  const notify = String(m.notifyEmail || '').trim()
  const from = String(m.mailUser || '').trim()
  if (!/^\S+@\S+\.\S+$/.test(notify)) return fail('接收邮箱格式不正确', 'BAD_EMAIL')
  if (!/^\S+@\S+\.\S+$/.test(from)) return fail('发件邮箱格式不正确', 'BAD_FROM_EMAIL')
  // 已保存过授权码时留空表示「不修改」，沿用云端已存授权码；首次配置必须填写
  const stOld = await getState(oid) || {}
  const pass = String(m.mailPass || '').trim() || String(stOld.mailPass || '').trim()
  if (!pass) return fail('请填写发件邮箱授权码', 'NO_MAIL_PASS')
  await setState(oid, {
    notifyEmail: notify, mailUser: from, mailPass: pass,
    smtpHost: String(m.smtpHost || stOld.smtpHost || 'smtp.qq.com').trim() || 'smtp.qq.com',
    smtpPort: Number(m.smtpPort || stOld.smtpPort || 465) || 465
  })
  return ok({ notifyEmail: notify, mailUser: from })
}

async function getMail(oid) {
  const st = await getState(oid) || {}
  return ok({ notifyEmail: st.notifyEmail || '', mailUser: st.mailUser || '',
    smtpHost: st.smtpHost || 'smtp.qq.com', smtpPort: st.smtpPort || 465, hasMailPass: !!st.mailPass })
}

async function sendTestMail(oid) {
  const st = await getState(oid) || {}
  return ok(await sendMail(st, 'Ly-ZR助手 · 测试邮件', '收到这封邮件，说明接收邮箱配置成功。\n时间：' + new Date().toLocaleString('zh-CN')))
}

// ---------- 定时任务开关与时间（签到/分享/打卡/评论/补签/领券各自独立） ----------
async function setSchedule(oid, event) {
  const s = (event && event.schedule) || {}
  const doc = await db.collection(C_SCHEDULE).where({ _openid: oid }).limit(1).get()
  const old = (doc.data && doc.data[0]) || {}
  const spread = spreadTimes(oid)
  // 前端 3.0.2 的 _schedulePayload 每次都会补齐默认整点（8:00/9:00/.../13:00），
  // 故把「默认整点」视为未指定时间：新成员落按 openid 分散的时间桶，
  // 已有成员保留 DB 中已分散的时间，只有用户主动选了非默认时间才覆盖。
  // 用户主动改时间时前端会带 pickedKind（任务类型），此时即使选的是默认整点也按选择生效。
  const KIND_HOUR_FIELD = {
    sign: 'hour', share: 'shareHour', partner: 'partnerHour',
    comment: 'commentHour', supplement: 'supplementHour', coupon: 'couponHour'
  }
  // 兼容两种传参：旧版小程序把 pickedKind 放进 schedule 内（{schedule:{...,pickedKind}}），
  // 新版放在顶层（{schedule:{...}, pickedKind}），两处都识别。
  const pickedKindRaw = (event && event.pickedKind) || (s && s.pickedKind) || ''
  const pickedHour = KIND_HOUR_FIELD[String(pickedKindRaw)] || ''
  const pickTime = function (spec) {
    const h = s[spec.hour], m = s[spec.minute]
    const oh = old[spec.hour], om = old[spec.minute]
    const valid = h != null && m != null &&
      Number.isFinite(Number(h)) && Number.isFinite(Number(m)) &&
      Number(h) >= 0 && Number(h) <= 23 && Number(m) >= 0 && Number(m) <= 59
    // 用户主动选时：带 pickedKind 命中本任务，或时间非前端默认整点
    const picked = pickedHour === spec.hour || !isDefaultSlot(h, m, spec.defaultHour)
    if (valid && picked) {
      return { h: Number(h), m: Number(m) }
    }
    if (oh != null && om != null) return { h: Number(oh), m: Number(om) }
    return { h: spread[spec.hour], m: spread[spec.minute] }
  }
  const signT = pickTime(SCHEDULE_SPREAD_SPECS[0])
  const shareT = pickTime(SCHEDULE_SPREAD_SPECS[1])
  const partnerT = pickTime(SCHEDULE_SPREAD_SPECS[2])
  const commentT = pickTime(SCHEDULE_SPREAD_SPECS[3])
  const supplementT = pickTime(SCHEDULE_SPREAD_SPECS[4])
  const couponT = pickTime(SCHEDULE_SPREAD_SPECS[5])
  const data = {
    enabled: s.enabled != null ? !!s.enabled : !!old.enabled,
    hour: signT.h, minute: signT.m,
    shareEnabled: s.shareEnabled != null ? !!s.shareEnabled : !!old.shareEnabled,
    shareHour: shareT.h, shareMinute: shareT.m,
    partnerEnabled: s.partnerEnabled != null ? !!s.partnerEnabled : !!old.partnerEnabled,
    partnerHour: partnerT.h, partnerMinute: partnerT.m,
    commentEnabled: s.commentEnabled != null ? !!s.commentEnabled : !!old.commentEnabled,
    commentHour: commentT.h, commentMinute: commentT.m,
    supplementEnabled: s.supplementEnabled != null ? !!s.supplementEnabled : !!old.supplementEnabled,
    supplementHour: supplementT.h, supplementMinute: supplementT.m,
    couponEnabled: s.couponEnabled != null ? !!s.couponEnabled : !!old.couponEnabled,
    couponHour: couponT.h, couponMinute: couponT.m,
    updatedAt: Date.now()
  }
  // 授权闸门：仅在「从关到开」时校验；关闭任务、改时间不受限，避免到期用户无法关闭
  const turningOn =
    (s.enabled === true && !old.enabled) ||
    (s.shareEnabled === true && !old.shareEnabled) ||
    (s.partnerEnabled === true && !old.partnerEnabled) ||
    (s.commentEnabled === true && !old.commentEnabled) ||
    (s.supplementEnabled === true && !old.supplementEnabled) ||
    (s.couponEnabled === true && !old.couponEnabled)
  if (turningOn) {
    const gate = await taskAuthGate(oid)
    if (!gate.allowed) return fail(gate.reason, 'NO_AUTH')
  }
  if (doc.data && doc.data[0]) await db.collection(C_SCHEDULE).doc(doc.data[0]._id).update({ data: data })
  else await db.collection(C_SCHEDULE).add({ data: Object.assign({ _openid: oid, createdAt: Date.now() }, data) })
  return ok(data)
}

async function getSchedule(oid) {
  return ok(await getSchedulePayload(oid))
}

// ---------- 定时任务合集监听与邮件内容开关 ----------
async function setNotifyOnScheduleBatch(oid, event) {
  const enabled = !!(event && event.enabled)
  await setState(oid, { notifyOnScheduleBatch: enabled })
  return ok({ enabled: enabled })
}

async function getNotifyOnScheduleBatch(oid) {
  const st = await getState(oid) || {}
  const b = st.batchTaskResults && st.batchTaskResults.day === bjDateStr() ? st.batchTaskResults : null
  return ok({ enabled: !!st.notifyOnScheduleBatch, lastBatchMailAt: st.lastBatchMailAt || 0,
    batch: b ? { sent: !!b.sent, results: b.results || {} } : null })
}

async function setBatchMailInclude(oid, event) {
  const inc = (event && event.include) || {}
  const data = {
    sign: inc.sign !== false,
    share: inc.share !== false,
    partner: inc.partner !== false,
    comment: inc.comment !== false,
    supplement: inc.supplement !== false,
    coupon: inc.coupon !== false
  }
  await setState(oid, { batchMailInclude: data })
  return ok({ include: data })
}

async function getBatchMailInclude(oid) {
  const st = await getState(oid) || {}
  const d = st.batchMailInclude || {}
  return ok({ include: {
    sign: d.sign !== false,
    share: d.share !== false,
    partner: d.partner !== false,
    comment: d.comment !== false,
    supplement: d.supplement !== false,
    coupon: d.coupon !== false
  } })
}

// ---------- 登录凭据自动保活（通知页唯一开关；不依赖邮箱） ----------
// 用户只有开/关权限，执行时间固定为北京时间凌晨 01:00；
// refreshToken 仍有效时什么都不做；到期前第 4 天自动续期顺延 30 天并替换快过期凭据。
// 旧「刷新令牌有效性监听」已取消，读写仅保留对旧开关字段的兼容，不再提供监听接口。
async function setCredKeepAlive(oid, event) {
  const s = event || {}
  const st = await getState(oid) || {}
  const enabled = s.enabled != null ? !!s.enabled
    : (st.credKeepAliveEnabled === undefined ? !!st.tokenCheckEnabled : !!st.credKeepAliveEnabled)
  const data = {
    credKeepAliveEnabled: enabled,
    // 固定凌晨 01:00，忽略客户端传入的 hour/minute，并覆盖线上老用户曾自定义的时间
    tokenCheckHour: CRED_KEEPALIVE_HOUR,
    tokenCheckMinute: CRED_KEEPALIVE_MINUTE
  }
  await setState(oid, data)
  return ok({
    enabled: enabled,
    renewBeforeDays: CRED_KEEPALIVE_DAYS,
    hour: data.tokenCheckHour,
    minute: data.tokenCheckMinute
  })
}

async function getCredKeepAlive(oid) {
  const st = await getState(oid) || {}
  const enabled = st.credKeepAliveEnabled === undefined ? !!st.tokenCheckEnabled : !!st.credKeepAliveEnabled
  return ok({
    enabled: enabled,
    renewBeforeDays: CRED_KEEPALIVE_DAYS,
    hour: CRED_KEEPALIVE_HOUR,
    minute: CRED_KEEPALIVE_MINUTE,
    lastAt: st.lastCredKeepAliveAt || st.lastTokenCheckAt || 0,
    lastDetail: st.lastCredKeepAliveDetail || st.lastTokenCheckDetail || ''
  })
}

// 老版本小程序（3.0.2 / 3.1.0）契约兼容：仅映射到新保活开关，忽略旧时间设置，不恢复旧监听与提醒邮件。
async function setTokenCheck(oid, event) {
  const s = (event && event.config) || {}
  return setCredKeepAlive(oid, { enabled: s.enabled })
}

async function getTokenCheck(oid) {
  const r = await getCredKeepAlive(oid)
  return ok({
    enabled: r.data.enabled,
    mailConfigured: true,
    hour: r.data.hour,
    minute: r.data.minute,
    lastAt: r.data.lastAt,
    lastValid: null,
    lastDetail: r.data.lastDetail
  })
}

async function checkTokenOnInvalid(oid) {
  return ok({ skipped: true, reason: '旧失效监听已由登录凭据自动保活替代' })
}


  return { getNoticeDoc, getNotice, saveNotice, getHarBoxes, saveHarBoxes, saveMail, getMail, sendTestMail, setSchedule, getSchedule, setNotifyOnScheduleBatch, getNotifyOnScheduleBatch, setBatchMailInclude, getBatchMailInclude, setCredKeepAlive, getCredKeepAlive, setTokenCheck, getTokenCheck, checkTokenOnInvalid }
}
