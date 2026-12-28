// cloudfunctions/lynkApi/lib/mail-config.js — 发件邮箱默认配置与有效发件配置合并
// 口径：管理员的 SMTP 配置为全局默认发件源；成员有自有发件配置则优先用自有，
// 未配置则继承管理员默认；接收邮箱（notifyEmail）永远取成员本人。
const { C_CONFIG, DEFAULT_DEV_OPENIDS, ADMIN_MOBILE } = require('./constants.js')

function ownSender(st) {
  const s = st || {}
  if (!s.mailUser || !s.mailPass) return null
  return {
    mailUser: String(s.mailUser).trim(),
    mailPass: String(s.mailPass).trim(),
    smtpHost: String(s.smtpHost || 'smtp.qq.com').trim() || 'smtp.qq.com',
    smtpPort: Number(s.smtpPort || 465) || 465
  }
}

// 合并出「实际发信用」的配置对象，字段与 lynk_state 发件字段同名，
// 可直接传给 mail.sendMail / mail.hasMailConfig。
function effectiveMail(st, defaultSender) {
  const s = st || {}
  const sender = ownSender(s) || (defaultSender && defaultSender.mailUser && defaultSender.mailPass ? defaultSender : null)
  return {
    notifyEmail: String(s.notifyEmail || '').trim(),
    mailUser: sender ? sender.mailUser : '',
    mailPass: sender ? sender.mailPass : '',
    smtpHost: sender ? (sender.smtpHost || 'smtp.qq.com') : 'smtp.qq.com',
    smtpPort: sender ? (Number(sender.smtpPort) || 465) : 465,
    hasOwnSender: !!ownSender(s),
    fromAdmin: !ownSender(s) && !!sender
  }
}

function hasMailConfig(eff) {
  return !!(eff && eff.notifyEmail && eff.mailUser && eff.mailPass)
}

// 找出管理员身份对应的 openid：领克账号手机号匹配 ADMIN_MOBILE，开发白名单兜底
async function findAdminOids(db) {
  const oids = []
  try {
    const r = await db.collection(C_CONFIG).limit(1000).get()
    ;(r.data || []).forEach(function (c) {
      const id = String(c && c._openid || '')
      if (id && String(c.mobile || '').trim() === ADMIN_MOBILE && oids.indexOf(id) < 0) oids.push(id)
    })
  } catch (e) { /* 读不到配置集合时退化为白名单 */ }
  ;(DEFAULT_DEV_OPENIDS || []).forEach(function (id) {
    if (id && oids.indexOf(id) < 0) oids.push(id)
  })
  return oids
}

// 读取管理员的默认发件配置（取管理员中最新的有效 SMTP 配置）
async function getAdminMailSender(db, getState) {
  const oids = await findAdminOids(db)
  let best = null
  let bestAt = -1
  for (const oid of oids) {
    let st = null
    try { st = await getState(oid) } catch (e) { continue }
    const sender = ownSender(st)
    if (!sender) continue
    const at = Number(st.updatedAt || st.mailUpdatedAt || 0)
    if (!best || at >= bestAt) {
      best = sender
      bestAt = at
    }
  }
  return best
}

module.exports = {
  ownSender: ownSender,
  effectiveMail: effectiveMail,
  hasMailConfig: hasMailConfig,
  findAdminOids: findAdminOids,
  getAdminMailSender: getAdminMailSender
}
