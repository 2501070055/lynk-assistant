// cloudfunctions/lynkApi/lib/settings.js — 公告、HAR 展示框、通知邮箱、定时配置等设置类接口
const {
  C_NOTICE, C_SETTINGS, C_SCHEDULE, DEFAULT_DEV_OPENIDS, SCHEDULE_SPREAD_SPECS
} = require('./constants.js')
const { spreadTimes, isDefaultSlot } = require('./schedule-spread.js')
const { bjDateStr, bjDateTimeStr } = require('./calendar.js')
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
  const resolveMail = ctx.resolveMail
  const getDefaultMailSender = ctx.getDefaultMailSender
  const invalidateDefaultMailSender = ctx.invalidateDefaultMailSender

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
    canEdit: devList.indexOf(oid) >= 0 || (await isAdmin(oid))
  }
}

async function saveNotice(oid, content) {
  const doc = await getNoticeDoc()
  const devList = (doc && Array.isArray(doc.devOpenids) && doc.devOpenids.length)
    ? doc.devOpenids : DEFAULT_DEV_OPENIDS
  // 与 QQ 群号一致：公告白名单或管理员均可编辑，避免「看得到按钮却无权限」
  const canEdit = devList.indexOf(oid) >= 0 || (await isAdmin(oid))
  if (!canEdit) return fail('仅管理员可以编辑公告', 'NO_PERMISSION')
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

// QQ 群号：所有人可读可复制，仅管理员可编辑；独立于公告文档，避免互相覆盖
async function getQQGroup(oid) {
  let d = {}
  try {
    const r = await db.collection(C_SETTINGS).doc('qqGroup').get()
    d = (r && r.data) || {}
  } catch (e) { d = {} }
  return {
    qqGroup: String(d.qqGroup || ''),
    updatedAt: d.updatedAt || 0,
    canEdit: await isAdmin(oid)
  }
}

async function saveQQGroup(oid, value) {
  if (!(await isAdmin(oid))) return fail('仅管理员可用', 'NO_PERMISSION')
  const text = String(value == null ? '' : value).trim().slice(0, 100)
  const patch = { qqGroup: text, updatedAt: Date.now(), updatedBy: oid }
  try {
    await db.collection(C_SETTINGS).doc('qqGroup').set({ data: patch })
  } catch (e) {
    try { await db.collection(C_SETTINGS).add({ data: Object.assign({ _id: 'qqGroup' }, patch) }) }
    catch (e2) { return fail((e2 && e2.message) || 'QQ 群号保存失败', 'SAVE_FAIL') }
  }
  return ok({ qqGroup: text, updatedAt: patch.updatedAt })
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
// 发件邮箱默认采用管理员配置：
// - 管理员保存 SMTP 配置作为全局默认发件源；
// - 普通用户未配置自有发件时继承管理员默认，也可自行保存自有发件（含授权码）覆盖，
//   并可一键恢复管理员默认；接收邮箱（notifyEmail）始终取成员本人。
async function saveMail(oid, event) {
  const m = (event && event.mail) || {}
  const admin = await isAdmin(oid)
  const stOld = await getState(oid) || {}

  // 普通用户恢复管理员默认发件：清空自有 SMTP 配置，实际发件回落到管理员默认
  if (!admin && m.clearOwnSender === true) {
    // 清空自有发件与 SMTP 字段，避免恢复默认后仍残留上一个邮箱的主机/端口造成误导
    const cleared = { mailUser: '', mailPass: '', smtpHost: '', smtpPort: 0, senderResetAt: Date.now() }
    await setState(oid, cleared)
    const eff = await resolveMail(oid, Object.assign({}, stOld, cleared))
    return ok({ notifyEmail: eff.notifyEmail, mailUser: eff.mailUser,
      fromAdmin: eff.fromAdmin, hasOwnSender: eff.hasOwnSender, isAdmin: false })
  }

  // 普通用户单独保存自有发件配置：不改接收邮箱
  if (!admin && m.saveSenderOnly === true) {
    const own = String(m.mailUser || '').trim()
    if (!/^\S+@\S+\.\S+$/.test(own)) return fail('发件邮箱格式不正确', 'BAD_FROM_EMAIL')
    const oldOwn = String(stOld.mailUser || '').trim()
    // 授权码与发件邮箱绑定：更换发件邮箱时必须重新填写授权码
    if (oldOwn && own !== oldOwn && !String(m.mailPass || '').trim()) {
      return fail('更换发件邮箱请重新填写授权码', 'NEED_MAIL_PASS')
    }
    const pass = String(m.mailPass || '').trim() || String(stOld.mailPass || '').trim()
    if (!pass) return fail('请填写发件邮箱授权码', 'NO_MAIL_PASS')
    const patch = {
      mailUser: own, mailPass: pass,
      smtpHost: String(m.smtpHost || stOld.smtpHost || 'smtp.qq.com').trim() || 'smtp.qq.com',
      smtpPort: Number(m.smtpPort || stOld.smtpPort || 465) || 465,
      mailUpdatedAt: Date.now()
    }
    await setState(oid, patch)
    const eff = await resolveMail(oid, Object.assign({}, stOld, patch))
    return ok({ notifyEmail: eff.notifyEmail, mailUser: eff.mailUser,
      fromAdmin: eff.fromAdmin, hasOwnSender: eff.hasOwnSender, isAdmin: false })
  }

  const notify = String(m.notifyEmail || '').trim()
  if (!/^\S+@\S+\.\S+$/.test(notify)) return fail('接收邮箱格式不正确', 'BAD_EMAIL')
  if (!admin) {
    // 兼容老契约：仅当尚无自有发件或传入发件与已存一致时才写入，避免只改接收邮箱覆盖已有自有配置
    const from = String(m.mailUser || '').trim()
    const oldFrom = String(stOld.mailUser || '').trim()
    if (from && (!oldFrom || from === oldFrom)) {
      const pass = String(m.mailPass || '').trim() || String(stOld.mailPass || '').trim()
      if (!pass) return fail('请填写发件邮箱授权码', 'NO_MAIL_PASS')
      await setState(oid, {
        notifyEmail: notify, mailUser: from, mailPass: pass,
        smtpHost: String(m.smtpHost || stOld.smtpHost || 'smtp.qq.com').trim() || 'smtp.qq.com',
        smtpPort: Number(m.smtpPort || stOld.smtpPort || 465) || 465,
        mailUpdatedAt: Date.now()
      })
    } else {
      await setState(oid, { notifyEmail: notify })
    }
    const eff = await resolveMail(oid)
    return ok({ notifyEmail: notify, mailUser: eff.mailUser,
      fromAdmin: eff.fromAdmin, hasOwnSender: eff.hasOwnSender, isAdmin: false })
  }
  const from = String(m.mailUser || '').trim()
  if (!/^\S+@\S+\.\S+$/.test(from)) return fail('发件邮箱格式不正确', 'BAD_FROM_EMAIL')
  // 已保存过授权码时留空表示「不修改」，沿用云端已存授权码；首次配置必须填写
  const pass = String(m.mailPass || '').trim() || String(stOld.mailPass || '').trim()
  if (!pass) return fail('请填写发件邮箱授权码', 'NO_MAIL_PASS')
  await setState(oid, {
    notifyEmail: notify, mailUser: from, mailPass: pass,
    smtpHost: String(m.smtpHost || stOld.smtpHost || 'smtp.qq.com').trim() || 'smtp.qq.com',
    smtpPort: Number(m.smtpPort || stOld.smtpPort || 465) || 465,
    mailUpdatedAt: Date.now()
  })
  if (invalidateDefaultMailSender) invalidateDefaultMailSender()
  return ok({ notifyEmail: notify, mailUser: from, fromAdmin: false, hasOwnSender: true, isAdmin: true })
}

async function getMail(oid) {
  const st = await getState(oid) || {}
  const eff = await resolveMail(oid, st)
  const def = await getDefaultMailSender()
  return ok({
    notifyEmail: st.notifyEmail || '',
    mailUser: eff.mailUser,
    smtpHost: eff.smtpHost,
    smtpPort: eff.smtpPort,
    hasMailPass: !!eff.mailPass,
    hasOwnSender: eff.hasOwnSender,
    fromAdmin: eff.fromAdmin,
    ownMailUser: String(st.mailUser || ''),
    ownSmtpHost: String(st.smtpHost || ''),
    ownSmtpPort: Number(st.smtpPort || 0),
    hasOwnPass: !!st.mailPass,
    adminMailReady: !!(def && def.mailUser && def.mailPass),
    isAdmin: !!(await isAdmin(oid))
  })
}

async function sendTestMail(oid) {
  const eff = await resolveMail(oid)
  return ok(await sendMail(eff, 'Ly-ZR助手 · 测试邮件', '收到这封邮件，说明接收邮箱配置成功。\n时间：' + bjDateTimeStr()))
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

// ---------- 登录凭据定时保活已取消（旧 action 契约兼容） ----------
// 凭据续期统一由业务链路 ensureToken 被动续期完成，并写回服务端新签的 refreshExpireAt；
// 不再有独立定时保活任务、开关或最近保活记录。以下接口仅兼容旧版小程序调用，不再写库。
const KEEP_ALIVE_RETIRED = '登录凭据已改为执行任务或查询时自动续期并同步有效期，无需定时保活'
function retiredKeepAlive() {
  return ok({ enabled: true, skipped: true, reason: KEEP_ALIVE_RETIRED })
}
async function setCredKeepAlive() { return retiredKeepAlive() }
async function getCredKeepAlive() { return retiredKeepAlive() }
async function setTokenCheck() { return retiredKeepAlive() }
async function getTokenCheck() { return retiredKeepAlive() }
async function checkTokenOnInvalid() {
  return ok({ skipped: true, reason: KEEP_ALIVE_RETIRED })
}


  return { getNoticeDoc, getNotice, saveNotice, getQQGroup, saveQQGroup, getHarBoxes, saveHarBoxes, saveMail, getMail, sendTestMail, setSchedule, getSchedule, setNotifyOnScheduleBatch, getNotifyOnScheduleBatch, setBatchMailInclude, getBatchMailInclude, setCredKeepAlive, getCredKeepAlive, setTokenCheck, getTokenCheck, checkTokenOnInvalid }
}
