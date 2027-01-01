// cloudfunctions/lynkApi/index.js — ZRUI助手核心云函数（v2 短信登录版）
// 接口与签名逻辑全部来自 lynk.js（移植自 lynk_all_in_one.py）。
// 主流程：配置页短信验证码登录 → 控制台查状态/签到 → 定时签到 → 邮件推送状态。
const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const lynk = require('./lynk.js')

// 共享常量 / 日历 / 邮件 / 隐私 / 聚合接口拆分在 ./lib 模块
const {
  C_CONFIG, C_STATE, C_SCHEDULE, C_NOTICE, DEFAULT_DEV_OPENIDS,
  C_AUTH, C_AUTH_LOG, C_SETTINGS, C_BINDING, C_BIND_CODE, C_ERROR_LOG,
  PRIVACY_POLICY_VERSION, C_PRIVACY_PREFIX, PRIVACY_GATE_ACTIONS,
  ADMIN_MOBILE, DAY_MS, FREE_DAYS, CREDENTIAL_DELETE_GRACE_DAYS,
  AD_REWARD_DAYS, AD_DAILY_LIMIT, AD_COOLDOWN_MS
} = require('./lib/constants.js')
const { bjDateStr, bjDayEndTs, buildCalendar, parseIsoDay, buildMonthView } = require('./lib/calendar.js')
const { sendMail, hasMailConfig, scheduleBatchMailText } = require('./lib/mail.js')
const { effectiveMail, getAdminMailSender } = require('./lib/mail-config.js')
const { ok, fail } = require('./lib/response.js')
const logger = require('./lib/logger.js')
const { redactErrorText } = logger
const log = logger.scope('main')
const createPrivacy = require('./lib/privacy.js')
const createDashboard = require('./lib/dashboard.js')
const createSign = require('./lib/sign.js')
const createTasks = require('./lib/tasks.js')
const createCoupon = require('./lib/coupon.js')
const createAuth = require('./lib/auth.js')
const createTimer = require('./lib/timer.js')
const createSettings = require('./lib/settings.js')
const createActions = require('./lib/actions.js')
const createDeviceBind = require('./lib/device-bind.js')

function oidOf() { const wx = cloud.getWXContext(); return wx.OPENID || '' }

// ---------- 错误日志落库（管理员日志看板：今天 + 昨天，一键复制） ----------
// 只收集 logger.error 的输出，脱敏后暂存内存，在本次云函数返回前统一写入 C_ERROR_LOG；
// 单次最多留 20 条、每批 5 条、总耗时上限 1.5 秒，超时或失败只告警，绝不拖慢主流程。
const pendingErrorLogs = []
const FLUSH_MAX_LOGS = 20
const FLUSH_BATCH_SIZE = 5
const FLUSH_TIMEOUT_MS = 1500
function formatErrorArgs(args) {
  return (args || []).map(function (v) {
    if (v instanceof Error) return v.stack || (v.name + ': ' + v.message)
    if (typeof v === 'string') return v
    try { return JSON.stringify(v) } catch (e) { return String(v) }
  }).join(' ').trim()
}
logger.setErrorSink(function (tag, args) {
  const text = redactErrorText(formatErrorArgs(args))
  if (!text) return
  const at = Date.now()
  pendingErrorLogs.push({ at: at, day: bjDateStr(at), tag: tag, text: text.slice(0, 1200) })
  if (pendingErrorLogs.length > FLUSH_MAX_LOGS) pendingErrorLogs.shift()
})
async function flushErrorLogs() {
  const batch = pendingErrorLogs.splice(0, pendingErrorLogs.length)
  if (!batch.length) return
  const deadline = Date.now() + FLUSH_TIMEOUT_MS
  for (let i = 0; i < batch.length; i += FLUSH_BATCH_SIZE) {
    if (i > 0 && Date.now() > deadline) {
      console.warn('[lynkApi][errorlog] flush timeout, dropped', batch.length - i)
      break
    }
    const chunk = batch.slice(i, i + FLUSH_BATCH_SIZE)
    await Promise.all(chunk.map(function (item) {
      return db.collection(C_ERROR_LOG).add({ data: item }).catch(function (e) {
        console.warn('[lynkApi][errorlog] write fail', e && e.message)
      })
    }))
  }
}

// 凭据过期后的 7 天宽限期：过期满 7 天才允许清理。
// 返回给邮件/首页/清理器共用，避免倒计时规则分散。
function credentialDeleteInfo(cfg, now) {
  const exp = Number((cfg && cfg.refreshExpireAt) || 0)
  const info = {
    hasExpireAt: !!exp,
    expired: false,
    canDelete: false,
    expireInDays: 0,
    deleteInDays: 0,
    expiredDays: 0,
    expireAt: exp,
    deleteAt: 0,
    graceDays: CREDENTIAL_DELETE_GRACE_DAYS
  }
  if (!exp) return info
  const t = Number(now || Date.now())
  const deleteAt = exp + CREDENTIAL_DELETE_GRACE_DAYS * DAY_MS
  info.deleteAt = deleteAt
  info.expired = t >= exp
  info.canDelete = t >= deleteAt
  info.expireInDays = info.expired ? 0 : Math.max(1, Math.ceil((exp - t) / DAY_MS))
  info.deleteInDays = info.canDelete ? 0 : Math.max(1, Math.ceil((deleteAt - t) / DAY_MS))
  info.expiredDays = info.expired ? Math.max(0, Math.floor((t - exp) / DAY_MS)) : 0
  return info
}

// 记录一次签到日期到 state.signDays（去重、最多保留 400 天）

// 按「连续签到 N 天」倒推补录历史签到日期
// signedToday=true 时从今天往前 N 天（含今天）；false 时从昨天往前 N 天

// ---------- 首页公告（全局一条，所有人可读，仅开发者可编辑） ----------
// 公告文档固定 id = 'global'，字段：content / updatedAt / updatedBy。
// 开发者判断以云函数白名单为准，前端仅按 canEdit 显示编辑入口，云端 saveNotice 二次校验。

// ---------- 配置读写 ----------
async function getConfigDoc(oid) {
  const r = await db.collection(C_CONFIG).where({ _openid: oid }).limit(1).get()
  return r.data && r.data[0]
}

// ---------- 授权：身份 / 文档 / 记录 / 计算 ----------

// 管理员判断：领克登录凭证手机号匹配；开发 openid 作为兜底，避免凭据缺失把自己锁在外面

// 首次访问自动开 7 天免费试用；已有则原样返回

// 兼容旧文档：历史数据没有 baseExpireAt，按「总到期 - 广告累计天数」反推基础到期

// 免费试用保护地板：首次访问赠送的 7 天，管理员任何操作都不能把它抹掉

// 最终到期 = max(管理员授权基准, 免费试用地板) + 广告累计天数
// 免费 7 天与广告天数都是保护底层：管理员改天数/重新授权/取消都无法把它们压掉

// 统一视图：管理员列表与用户自己的「我的」页共用

// 任务闸门：管理员放行；其余用户免费试用或授权未到期才放行。
// 适用于每日任务（签到/分享/打卡/评论）与定时任务——二者都必须有授权。

const toMs = function (v) {
  if (v == null || v === '') return 0
  const n = Number(v)
  if (!n) return 0
  return n < 1e12 ? n * 1000 : n
}

// 保存短信登录得到的凭据（也兼容旧 loginJson）
// 跨微信唯一占用校验：同一领克账号（手机号或 userId）只允许绑定一个微信。
// - 仅「新绑定」或「换领克账号」时检查；同一微信重复保存/重登同一手机号放行，不影响被动续期；
// - 占用释放：原微信自助注销（mine）或管理员代注销（admin）会删除 lynk_config；
// - 查询异常降级放行，避免数据库抖动阻断正常登录。
async function assertAccountNotOccupied(oid, mobile, userId, oldDoc) {
  // 历史冲突定向豁免：该手机号在线上有两个已配置的存量微信，按业务要求
  // 排除在跨微信唯一占用拦截之外，两个微信均保留且可继续正常登录/重存凭据。
  if (String(mobile || '').trim() === '13800138000') return null
  const oldMobile = String((oldDoc && oldDoc.mobile) || '').trim()
  const oldUserId = String((oldDoc && oldDoc.userId) || '').trim()
  const mobileChanged = !!mobile && mobile !== oldMobile
  const userIdChanged = !!userId && userId !== oldUserId
  if (!mobileChanged && !userIdChanged) return null
  try {
    if (mobileChanged) {
      const r = await db.collection(C_CONFIG).where({ mobile: mobile }).limit(10).get()
      const other = ((r && r.data) || []).find(function (c) { return c && String(c._openid || '') !== oid })
      if (other) {
        return fail('该领克账号已绑定其他微信（尾号 ' + String(other._openid || '').slice(-4) +
          '），请先在原微信注销或联系管理员解绑后再绑定', 'LYNK_ACCOUNT_BOUND')
      }
    }
    if (userIdChanged && userId) {
      const r = await db.collection(C_CONFIG).where({ userId: userId }).limit(10).get()
      const other = ((r && r.data) || []).find(function (c) { return c && String(c._openid || '') !== oid })
      if (other) {
        return fail('该领克账号已绑定其他微信（尾号 ' + String(other._openid || '').slice(-4) +
          '），请先在原微信注销或联系管理员解绑后再绑定', 'LYNK_ACCOUNT_BOUND')
      }
    }
  } catch (e) {
    log.warn('[saveConfig exclusive check skipped]', e && e.message)
  }
  return null
}

// 短信登录前的只读占用预检：复用唯一占用口径，命中返回中文提示；异常降级放行，由 saveConfig 兜底。
async function checkMobileOccupied(oid, p) {
  const mobile = plainMobile(String((p && p.mobile) || '').trim())
  if (!/^1[3-9]\d{9}$/.test(mobile)) return ok({ occupied: false })
  const doc = await getConfigDoc(oid)
  const occupied = await assertAccountNotOccupied(oid, mobile, '', doc)
  if (occupied) return ok({ occupied: true, code: occupied.code || 'LYNK_ACCOUNT_BOUND', msg: occupied.msg })
  return ok({ occupied: false })
}

async function saveConfig(oid, cfg) {
  cfg = cfg || {}
  let extracted = {}
  if (cfg.loginJson) {
    const parsed = typeof cfg.loginJson === 'string' ? JSON.parse(cfg.loginJson) : cfg.loginJson
    const d = parsed.data || parsed
    const tk = d.centerTokenDto || d.tokenDto || {}
    const us = d.centerUserInfoDto || d.userInfoDto || {}
    extracted = {
      token: tk.token || tk.accessToken || '',
      refreshToken: tk.refreshToken || '',
      expireAt: toMs(tk.expireAt),
      refreshExpireAt: toMs(tk.refreshExpireAt),
      displayName: us.displayName || '',
      userId: us.id || '',
      mobile: us.mobile || cfg.mobile || '',
      deviceId: us.deviceId || cfg.deviceId || ''
    }
  }
  const val = function (a, b) { const v = (a != null && a !== '') ? a : b; return v == null ? '' : String(v).trim() }
  const clean = {
    token: val(cfg.token, extracted.token),
    refreshToken: val(cfg.refreshToken, extracted.refreshToken),
    deviceId: val(cfg.deviceId, extracted.deviceId),
    // 优先保存明文手机号：老版本前端仍会把 HAR 里的手机号打码后上传，避免再把脱敏值写进配置
    mobile: plainMobile(cfg.mobile) || plainMobile(extracted.mobile) || val(cfg.mobile, extracted.mobile),
    displayName: val(cfg.displayName, extracted.displayName),
    userId: val(cfg.userId, extracted.userId),
    expireAt: cfg.expireAt || extracted.expireAt || 0,
    refreshExpireAt: cfg.refreshExpireAt || extracted.refreshExpireAt || 0,
    // 凭据来源：sms-code-login / import-login-har / miniprogram-token / miniprogram-har
    source: val(cfg.source, extracted.source) || (cfg.smsVerified ? 'sms-code-login' : ''),
    // 只有短信验证码登录或 HAR 导入成功才置 true，避免旧凭据让配置页误显示"已配置"
    smsVerified: !!cfg.smsVerified,
    loginAt: cfg.loginAt || (cfg.smsVerified ? Date.now() : 0),
    updatedAt: Date.now()
  }
  const doc = await getConfigDoc(oid)
  const occupied = await assertAccountNotOccupied(oid, clean.mobile, clean.userId, doc)
  if (occupied) return occupied
  if (doc) await db.collection(C_CONFIG).doc(doc._id).update({ data: clean })
  else await db.collection(C_CONFIG).add({ data: Object.assign({ _openid: oid, createdAt: Date.now() }, clean) })
  // 重新导入凭据 / 短信登录成功：解除定时任务凭据熔断
  try { await setState(oid, { credInvalid: false, credInvalidDetail: '', credInvalidAt: 0, credInvalidUntil: 0 }) }
  catch (e) { log.warn('[saveConfig clear credInvalid]', e && e.message) }
  // 同步手机号到授权文档：auth 文档为空时回填、换号时同步刷新，
  // 确保管理员列表与尾号搜索显示当前手机号。仅改 mobile 字段，不动授权天数与到期时间。
  if (clean.mobile) {
    try {
      const authDoc = await getAuthDoc(oid)
      if (authDoc && String(authDoc.mobile || '').trim() !== clean.mobile) {
        await db.collection(C_AUTH).doc(authDoc._id).update({ data: { mobile: clean.mobile, updatedAt: Date.now() } })
      }
    } catch (e) { log.error('[saveConfig sync mobile]', e && e.message) }
  }
  return null
}

async function updateCred(oid, cred) {
  if (!cred) return
  const patch = {}
  if (cred.token) patch.token = cred.token
  if (cred.refreshToken) patch.refreshToken = cred.refreshToken
  if (cred.expireAt) patch.expireAt = toMs(cred.expireAt)
  if (cred.refreshExpireAt) patch.refreshExpireAt = toMs(cred.refreshExpireAt)
  if (!Object.keys(patch).length) return
  patch.updatedAt = Date.now()
  const doc = await getConfigDoc(oid)
  if (doc) {
    await db.collection(C_CONFIG).doc(doc._id).update({ data: patch })
    // 自动续期换了新 token：解除定时任务凭据熔断（相同 token 回写不触发额外写库）
    if (doc.token !== patch.token || doc.refreshToken !== patch.refreshToken) {
      try { await setState(oid, { credInvalid: false, credInvalidDetail: '', credInvalidAt: 0, credInvalidUntil: 0 }) }
      catch (e) { log.warn('[updateCred clear credInvalid]', e && e.message) }
    }
  }
}

// 入库前的手机号取值：只接受明文（不含 * 的打码值），拿不到明文返回空串
function plainMobile(v) {
  const s = String(v || '').trim()
  return s && s.indexOf('*') < 0 ? s : ''
}

// 返回给前端的展示值：明文 138****8000；已是脱敏值（含 *）或空值原样返回
function mobileMaskView(m) {
  const s = String(m || '').trim()
  if (!s) return ''
  if (s.indexOf('*') >= 0) return s
  return s.length >= 7 ? (s.slice(0, 3) + '****' + s.slice(-4)) : s
}

function maskConfig(cfg) {
  if (!cfg) return null
  const tail = function (s, n) { s = s || ''; return s.length > n ? '****' + s.slice(-n) : (s ? '****' : '') }
  const remainDays = cfg.refreshExpireAt ? Math.floor((cfg.refreshExpireAt - Date.now()) / 86400000) : null
  return {
    configured: !!(cfg.smsVerified && (cfg.token || cfg.refreshToken)),
    displayName: cfg.displayName || '',
    mobile: mobileMaskView(cfg.mobile),
    token: tail(cfg.token, 4),
    refreshToken: tail(cfg.refreshToken, 4),
    deviceId: tail(cfg.deviceId, 4),
    userId: cfg.userId || '',
    accountId: cfg.userId || '',
    source: cfg.source || '',
    loginAt: cfg.loginAt || 0,
    expireAt: cfg.expireAt || 0,
    refreshExpireAt: cfg.refreshExpireAt || 0,
    refreshRemainDays: remainDays,
    updatedAt: cfg.updatedAt
  }
}

// ---------- 状态读写 ----------
async function setState(oid, patch) {
  const r = await db.collection(C_STATE).where({ _openid: oid }).limit(1).get()
  const old = r.data && r.data[0]
  if (old) {
    // 整文档替换，避免 pendingLogin 从 null 改成对象时被当成嵌套字段写入
    const next = Object.assign({}, old, patch, { updatedAt: Date.now() })
    delete next._id
    await db.collection(C_STATE).doc(old._id).set({ data: next })
  } else {
    await db.collection(C_STATE).add({ data: Object.assign({ _openid: oid, createdAt: Date.now() }, patch, { updatedAt: Date.now() }) })
  }
}
async function getState(oid) {
  const r = await db.collection(C_STATE).where({ _openid: oid }).limit(1).get()
  return r.data && r.data[0]
}

// 管理员默认发件配置：单次云函数执行内短缓存，管理员保存后主动失效。
// 成员自有发件配置优先，未配置则继承管理员默认；接收邮箱始终取本人。
let _adminSenderCache = { at: 0, value: null }
async function getDefaultMailSender(force) {
  const now = Date.now()
  if (!force && _adminSenderCache.at && now - _adminSenderCache.at < 10000) return _adminSenderCache.value
  let value = null
  try { value = await getAdminMailSender(db, getState) } catch (e) { log.warn('[mail] load admin sender fail', e && e.message) }
  _adminSenderCache = { at: now, value: value }
  return value
}
function invalidateDefaultMailSender() { _adminSenderCache = { at: 0, value: null } }
async function resolveMail(oid, st) {
  const state = st !== undefined ? st : await getState(oid)
  const def = await getDefaultMailSender()
  return effectiveMail(state, def)
}

// 自动任务用的配置判定：
// smsVerified 是后加字段，历史配置没有该字段；只要手里有有效凭据就允许定时任务继续，
// 仅当明确标记 smsVerified===false（主动失效）才拒绝，避免旧配置导致定时签到被整体跳过。
async function getReadyConfig(oid) {
  const cfg = await getConfigDoc(oid)
  if (!cfg || !(cfg.token || cfg.refreshToken)) return null
  if (cfg.smsVerified === false) return null
  return cfg
}

// =========================================================================
// 短信验证码登录
// =========================================================================

// 删除云存储中的滑块辅助页（失败只记录，不影响主流程）
async function deleteCaptchaFile(fileId) {
  if (!fileId) return true
  try {
    await cloud.deleteFile({ fileList: [fileId] })
    return true
  } catch (e) {
    log.warn('[deleteCaptchaFile] fail', fileId, e && e.message)
    return false
  }
}

// [1] 拉取滑块：生成 deviceId、获取极验配置、生成滑块辅助页
async function smsStart(oid, mobile) {
  mobile = String(mobile || '').trim()
  if (!/^1\d{10}$/.test(mobile)) return fail('请输入正确的 11 位手机号', 'BAD_MOBILE')
  const stOld = await getState(oid) || {}
  const oldCaptchaFileId = (stOld.pendingLogin && stOld.pendingLogin.captchaFileId) || ''
  // deviceId 复用已保存的，保证同一台设备
  const cfg = await getConfigDoc(oid)
  let deviceId = (cfg && cfg.smsVerified && cfg.deviceId) || require('crypto').randomBytes(8).toString('hex')
  const sec = await lynk.getSecurityConfig(deviceId)
  if (sec.code !== 'success' || !(sec.data && sec.data.captchaId)) {
    return fail('获取安全验证配置失败：' + (sec.message || sec.code), 'SEC_CONFIG_FAIL')
  }
  const html = lynk.buildCaptchaHtml(sec)
  const captchaToken = require('crypto').randomBytes(12).toString('hex')
  // 把滑块页 HTML 上传到云存储，拿临时 HTTPS 链接供外部浏览器打开
  // （个人主体小程序不支持 web-view，链接复制到浏览器完成滑块）
  let captchaUrl = ''
  let captchaFileId = ''
  try {
    const up = await cloud.uploadFile({
      cloudPath: 'captcha/' + oid + '_' + captchaToken + '.html',
      fileContent: Buffer.from(html, 'utf8')
    })
    captchaFileId = up.fileID
    const tmp = await cloud.getTempFileURL({ fileList: [{ fileID: up.fileID, maxAge: 1800 }] })
    captchaUrl = (tmp.fileList && tmp.fileList[0] && tmp.fileList[0].tempFileURL) || ''
  } catch (e) {
    log.error('[captcha upload]', e && e.message)
  }
  await setState(oid, {
    pendingLogin: {
      mobile: mobile, deviceId: deviceId, captchaId: sec.data.captchaId,
      apiServer: sec.data.apiServer, captchaToken: captchaToken,
      captchaUrl: captchaUrl, captchaFileId: captchaFileId, createdAt: Date.now()
    }
  })
  // 同一用户重新获取滑块时，清理上一次遗留的云存储辅助页
  if (oldCaptchaFileId && oldCaptchaFileId !== captchaFileId) {
    await deleteCaptchaFile(oldCaptchaFileId)
  }
  if (!captchaUrl) {
    return fail('滑块页生成失败（云存储未就绪），请确认云开发环境支持云存储后重试', 'CAPTCHA_URL_FAIL')
  }
  return ok({
    mobile: mobile.slice(0, 3) + '****' + mobile.slice(-4),
    deviceId: deviceId,
    captchaId: sec.data.captchaId,
    apiServer: sec.data.apiServer,
    captchaUrl: captchaUrl,
    captchaToken: captchaToken
  })
}

// [2] 校验滑块 + 发短信
async function smsVerify(oid, p) {
  const st = await getState(oid) || {}
  const pending = st.pendingLogin
  if (!pending) return fail('请先获取安全验证', 'NO_PENDING')
  let g = p.geetest
  if (typeof g === 'string') {
    try { g = JSON.parse(g) } catch (e) { return fail('滑块结果 JSON 格式错误', 'BAD_GEETEST') }
  }
  if (!g || !g.lotNumber || !g.captchaOutput || !g.passToken || !g.genTime) {
    return fail('滑块结果缺少必要字段', 'BAD_GEETEST')
  }
  const mobile = String(p.mobile || pending.mobile || '').trim()
  const deviceId = p.deviceId || pending.deviceId
  const v = await lynk.validateGeetest(deviceId, g)
  if (!v.ok) return fail('安全验证失败：' + ((v.raw && v.raw.message) || v.raw && v.raw.code || '请重试'), 'GEETEST_FAIL')
  const sms = await lynk.sendLoginSms(deviceId, mobile, v.certifyId)
  if (!sms.ok) return fail('发送短信失败：' + ((sms.raw && sms.raw.message) || sms.raw && sms.raw.code || '请重试'), 'SMS_FAIL')
  await setState(oid, {
    pendingLogin: Object.assign({}, pending, {
      mobile: mobile, deviceId: deviceId, certifyId: v.certifyId,
      smsAt: Date.now()
    })
  })
  return ok({ smsSent: true, mobile: mobile.slice(0, 3) + '****' + mobile.slice(-4) })
}

// [3] 验证码换 token 并保存凭据
async function smsLogin(oid, p) {
  const st = await getState(oid) || {}
  const pending = st.pendingLogin
  if (!pending) return fail('请先获取安全验证', 'NO_PENDING')
  const code = String(p.code || '').trim()
  if (!/^\d{4,8}$/.test(code)) return fail('请输入短信验证码', 'BAD_CODE')
  const mobile = String(p.mobile || pending.mobile || '').trim()
  const deviceId = p.deviceId || pending.deviceId
  const r = await lynk.loginByCode(mobile, code, deviceId)
  if (!r.ok) return fail('登录失败：' + ((r.raw && r.raw.message) || r.raw && r.raw.code || '验证码错误'), 'LOGIN_FAIL')
  const tokens = lynk.parseTokens(r.data)
  if (!tokens.token) return fail('未从登录响应中解析出 token', 'NO_TOKEN')
  const saved = await saveConfig(oid, {
    token: tokens.token,
    refreshToken: tokens.refreshToken,
    deviceId: deviceId,
    mobile: mobile,
    expireAt: toMs(tokens.expireAt),
    refreshExpireAt: toMs(tokens.refreshExpireAt),
    smsVerified: true,
    loginAt: Date.now()
  })
  if (saved) return saved
  await setState(oid, { pendingLogin: null })
  if (pending.captchaFileId) await deleteCaptchaFile(pending.captchaFileId)
  return ok({
    logged: true,
    maskToken: lynk.mask(tokens.token),
    deviceId: deviceId,
    expireAt: toMs(tokens.expireAt)
  })
}

// 手机领克APP 登录 HAR 导入：凭据已由前端按 Python 逻辑解析并校验好，
// 这里只做服务端二次校验与落库（不接收整份 HAR，避免 event 过大）。
async function importLoginHar(oid, p) {
  const token = String(p.token || '').trim()
  const refreshToken = String(p.refreshToken || '').trim()
  if (!token) return fail('未解析出有效 token', 'NO_TOKEN')
  const stOld = await getState(oid) || {}
  const pendingFile = (stOld.pendingLogin && stOld.pendingLogin.captchaFileId) || ''
  const saved = await saveConfig(oid, {
    token: token,
    refreshToken: refreshToken,
    deviceId: String(p.deviceId || '').trim(),
    mobile: plainMobile(p.mobile),
    displayName: String(p.displayName || '').trim(),
    userId: String(p.accountId || '').trim(),
    expireAt: toMs(p.expireAt),
    refreshExpireAt: toMs(p.refreshExpireAt),
    source: 'import-login-har',
    smsVerified: true,
    loginAt: Date.now()
  })
  if (saved) return saved
  if (pendingFile) {
    await setState(oid, { pendingLogin: null })
    await deleteCaptchaFile(pendingFile)
  }
  return ok({
    logged: true,
    source: 'import-login-har',
    maskToken: lynk.mask(token),
    deviceId: String(p.deviceId || '').trim(),
    expireAt: toMs(p.expireAt)
  })
}

// 小程序登录凭据探测与归一化：不落库，供普通导入与电脑设备绑定共用。
// 返回 { ok:true, data, probe } 或 { ok:false, response }，确保唯一绑定前能先取得领克 userId。
async function prepareMiniProgramCredential(p) {
  p = p || {}
  const rt = String(p.refreshToken || '').trim()
  const did = String(p.deviceId || '').trim()
  // 每个候选携带自己配套的 refreshToken / deviceId / 账号信息，避免跨登录会话错配导致续期失败
  const items = []
  function addCand(v, meta) {
    const s = lynk.bareToken(v)
    if (!s || s.length < 8 || s.length > 4096) return
    if (items.some(function (x) { return x.token === s }) || items.length >= 8) return
    const m = (meta && typeof meta === 'object') ? meta : {}
    items.push({
      token: s,
      refreshToken: String(m.refreshToken || '').trim(),
      deviceId: String(m.deviceId || '').trim(),
      deviceIdCandidates: Array.isArray(m.deviceIdCandidates)
        ? m.deviceIdCandidates.filter(function (d) {
          return typeof d === 'string' && d.trim() && d.trim().length <= 64
        }).map(function (d) { return d.trim() }).slice(0, 6)
        : [],
      mobile: String(m.mobile || '').trim(),
      userId: String(m.userId || '').trim(),
      displayName: String(m.displayName || '').trim(),
      expireAt: m.expireAt || 0,
      refreshExpireAt: m.refreshExpireAt || 0
    })
  }
  if (Array.isArray(p.candidates)) p.candidates.forEach(function (c) {
    if (typeof c === 'string' || typeof c === 'number') addCand(c)
    else if (c && typeof c === 'object') addCand(c.token, c)
  })
  addCand(p.token, p)
  if (!items.length) return { ok: false, response: fail('未解析出小程序登录 token', 'NO_TOKEN') }
  let raw = '', pr = null, hit = null, tried = 0
  for (let i = 0; i < items.length; i++) {
    tried++
    const item = items[i]
    const r = await lynk.probeCredential(item.token, {
      refreshToken: item.refreshToken || rt,
      deviceId: item.deviceId || did,
      deviceIdCandidates: item.deviceIdCandidates.length ? item.deviceIdCandidates :
        (Array.isArray(p.deviceIdCandidates) ? p.deviceIdCandidates : [])
    })
    if (r.ok) { raw = r.token || item.token; pr = r; hit = item; break }
    if (!pr || !pr.tokenInvalid) pr = r
  }
  if (!pr || !pr.ok) {
    const msg = (pr && pr.message) || '小程序登录凭据无效或已过期，请重新获取'
    return { ok: false, response: fail(tried > 1 ? ('已尝试 ' + tried + ' 个候选 token 均无效：' + msg) : msg,
      pr && pr.tokenInvalid ? 'TOKEN_INVALID' : 'PROBE_FAIL') }
  }
  const info = pr.info || {}
  const candMeta = hit || {}
  const source = String(p.source || '').trim() === 'miniprogram-har' ? 'miniprogram-har' : 'miniprogram-token'
  // 优先命中候选的明文手机号，其次探测到的真实用户信息，最后全局上传参数；旧版前端上传的打码值不采用
  const mobile = plainMobile(candMeta.mobile) || plainMobile(info.mobile) || plainMobile(p.mobile) ||
    String(candMeta.mobile || info.mobile || p.mobile || '').trim()
  // userId 优先探测结果，避免错配的上传值触发唯一占用
  const userId = String(info.id || candMeta.userId || p.userId || '').trim()
  const displayName = String(info.displayName || candMeta.displayName || p.displayName || '').trim() ||
    (mobile ? '小程序用户' + mobile.slice(-4) : '小程序用户')
  const saveRt = pr.refreshToken || candMeta.refreshToken || rt
  // 优先采用续期实测命中的 deviceId（含实测通过的空串），其余情况沿用候选/顶层配套值
  const saveDid = typeof pr.deviceId === 'string' ? pr.deviceId : (candMeta.deviceId || did)
  return {
    ok: true,
    probe: pr,
    data: {
      token: raw,
      refreshToken: saveRt,
      deviceId: saveDid,
      mobile: mobile,
      displayName: displayName,
      userId: userId,
      expireAt: toMs(pr.expireAt || candMeta.expireAt || p.expireAt) || 0,
      refreshExpireAt: toMs(pr.refreshExpireAt || candMeta.refreshExpireAt || p.refreshExpireAt) || 0,
      source: source,
      smsVerified: true,
      loginAt: Date.now()
    }
  }
}

// 小程序登录凭据导入：粘贴小程序登录 token 或从小程序抓包 HAR 解析得到；
// 若 HAR 含 refreshToken/deviceId 一并保存，token 失效时自动用 refreshToken 续期；来源标记 miniprogram-*
async function importMiniProgramToken(oid, p) {
  const prepared = await prepareMiniProgramCredential(p)
  if (!prepared.ok) return prepared.response
  const data = prepared.data
  const pr = prepared.probe
  const stOld = await getState(oid) || {}
  const pendingFile = (stOld.pendingLogin && stOld.pendingLogin.captchaFileId) || ''
  const saved = await saveConfig(oid, data)
  if (saved) return saved
  if (pendingFile) {
    await setState(oid, { pendingLogin: null })
    await deleteCaptchaFile(pendingFile)
  }
  return ok({
    logged: true,
    source: data.source,
    tokenKind: pr.tokenKind || 'miniprogram',
    tokenStyle: pr.style || lynk.tokenStyleOf(data.token),
    maskToken: lynk.mask(data.token),
    displayName: data.displayName,
    userId: data.userId,
    mobile: data.mobile,
    refreshed: !!pr.refreshed,
    hasRefreshToken: !!data.refreshToken,
    warning: pr.warning || ''
  })
}

// 统一凭据导入：导入的是哪个凭据就识别哪个凭据（APP / 小程序），随后所有任务与查询函数均按该来源运行。
// HAR 解析结果自带 source；仅粘贴 token 时由云端探测自动判定类型。
async function importCredential(oid, p) {
  p = p || {}
  const src = String(p.source || '').trim()
  if (src === 'miniprogram-har' || src === 'miniprogram-token') {
    return importMiniProgramToken(oid, p)
  }
  if (src === 'import-login-har') return importLoginHar(oid, p)
  const token = String(p.token || '').trim()
  if (!token) return fail('未解析出有效 token', 'NO_TOKEN')
  const kind = await lynk.detectCredentialKind(token, {
    hintMini: !!(p.refreshToken || p.deviceId) && !/^CA_/i.test(String(p.userAgent || ''))
  })
  if (kind === 'miniprogram') {
    return importMiniProgramToken(oid, Object.assign({}, p, { source: 'miniprogram-token' }))
  }
  return importLoginHar(oid, Object.assign({}, p, { source: 'import-login-har' }))
}

// =========================================================================
// 状态查询（Python collect_status 结构）
// =========================================================================
async function queryStatus(oid) {
  const cfg = await getReadyConfig(oid)
  if (!cfg) return fail('尚未配置领克账号，请先在配置页短信登录', 'NO_CONFIG')
  const result = await lynk.collectStatus({
    token: cfg.token, refreshToken: cfg.refreshToken, deviceId: cfg.deviceId, expireAt: cfg.expireAt, source: cfg.source
  })
  if (!result.ok) {
    // token 失效且续期失败：落库失效标记，供配置页/控制台识别并提示重新登录
    if (result.code === 'TOKEN_INVALID') {
      const now = Date.now()
      await setState(oid, { credInvalid: true, credInvalidDetail: result.msg || '',
        credInvalidAt: now, credInvalidUntil: bjDayEndTs(now) })
    }
    return fail(result.msg || '状态查询失败', result.code || 'STATUS_FAIL')
  }
  // 查询成功：清除失效标记
  await setState(oid, { credInvalid: false, credInvalidDetail: '', credInvalidAt: 0, credInvalidUntil: 0 })
  if (result.cred) await updateCred(oid, result.cred)
  // 今日签到补记 + 按「连续签到 N 天」倒推补录历史（兼容在领克APP内签到）
  if (result.signed) await recordSignDay(oid)
  if (result.continueDays > 0) await backfillSignDays(oid, result.continueDays, !!result.signed)
  // 把服务端月度日历里已签到的日期同步进本地 signDays（用于签到历史 / 本季度统计）
  const calSignedDays = Array.isArray(result.monthSignedDays) ? result.monthSignedDays : []
  if (calSignedDays.length) {
    const st0 = await getState(oid) || {}
    const days0 = Array.isArray(st0.signDays) ? st0.signDays.slice() : []
    let changed0 = false
    calSignedDays.forEach(function (d) {
      if (d && days0.indexOf(d) < 0) { days0.push(d); changed0 = true }
    })
    if (changed0) {
      days0.sort()
      if (days0.length > 400) days0.splice(0, days0.length - 400)
      await setState(oid, { signDays: days0 })
    }
  }
  // 本自然月 / 本自然季度的已签到天数：供「本月度签到」「本季度签到」任务按周期显示进度
  const st = await getState(oid) || {}
  const signedDays = Array.isArray(st.signDays) ? st.signDays : []
  const todayStr = bjDateStr()
  const monthPrefix = todayStr.slice(0, 7)
  const monthNum = Number(todayStr.slice(5, 7))
  const yearStr = todayStr.slice(0, 4)
  const qStartNum = Math.floor((monthNum - 1) / 3) * 3 + 1
  const qEndNum = qStartNum + 2
  const p2 = function (n) { return n < 10 ? '0' + n : '' + n }
  const qStartKey = yearStr + '-' + p2(qStartNum) + '-01'
  const qEndKey = yearStr + '-' + p2(qEndNum) + '-31'
  let localMonthSigned = 0, quarterSigned = 0
  signedDays.forEach(function (d) {
    if (!d) return
    const key = String(d)
    if (key.indexOf(monthPrefix) === 0) localMonthSigned++
    if (key >= qStartKey && key <= qEndKey) quarterSigned++
  })
  // 月度日历口径优先用服务端返回的本月已签/漏签/最近漏签；接口失败时回退本地统计
  const monthSigned = result.monthSigned != null ? result.monthSigned : localMonthSigned
  let monthMissed = result.monthMissed
  let latestMissed = result.latestMissed || ''
  if (monthMissed == null) {
    const curYear = Number(todayStr.slice(0, 4)), curMonth = Number(todayStr.slice(5, 7))
    const view = buildMonthView(result.monthCalendar || {}, curYear, curMonth, {})
    monthMissed = view.missedCount
    latestMissed = view.latestMissed
  }
  const out = {
    fetchedAt: result.fetchedAt,
    queryVia: result.queryVia,
    signed: result.signed,
    signStatus: result.signStatus,
    continueDays: result.continueDays,
    monthSigned: monthSigned,
    monthMissed: monthMissed,
    latestMissed: latestMissed,
    quarterSigned: quarterSigned,
    signCards: result.signCards,
    energy: result.energy,
    income: result.income,
    coins: result.coins,
    levelName: result.levelName,
    growth: result.growth,
    tasks: result.tasks,
    displayName: cfg.displayName || '',
    tokenExpireAt: cfg.expireAt || 0,
    refreshExpireAt: cfg.refreshExpireAt || 0,
    tokenRemainDays: cfg.refreshExpireAt ? Math.floor((cfg.refreshExpireAt - Date.now()) / 86400000) : null,
    credentialDelete: credentialDeleteInfo(cfg, Date.now()),
    warnings: [result._contErr && ('连续/补签卡: ' + result._contErr),
      result._calErr && ('月度签到日历: ' + result._calErr),
      result._energyErr && ('Co积分: ' + result._energyErr),
      result._growthErr && ('成长值: ' + result._growthErr),
      result._tasksErr && ('任务: ' + result._tasksErr)].filter(Boolean)
  }
  await setState(oid, { lastQuery: out })
  return ok(out)
}

// =========================================================================
// 签到（成功后可选发送状态邮件 —— 通知页监听开关）
// =========================================================================

// =========================================================================
// 月度签到日历 / 补签（参照 STlxx-lin/lynkco-assistant 签到功能）
// =========================================================================

// 云端查询自然月签到日历：返回按周一为首列的日格数据（含已签/漏签/今日/未来/已补签标记）

// 指定日期补签（auto=false/true 仅用于标记来源：日历点击 / 一键自动补签 / 定时任务）

// 一键补签：自动找最近的一个漏签日期（当前月往前最多回看 3 个月），消耗 1 张补签卡补签

// =========================================================================
// 领券中心：一键领取免费券（强制跳过 Co 积分券）
// =========================================================================

// =========================================================================
// 文章分享（每日任务之一）：移植自 lynk_all_in_one.py 的协议分享流程
// =========================================================================

// =========================================================================
// 领地伙伴打卡（每日任务之一）：移植自 lynk_all_in_one.py partner_clockin_flow
// =========================================================================

// =========================================================================
// 文章评论（每日任务之一）：移植自 lynk_all_in_one.py comment_flow，评论加精可能 +2 能量体
// =========================================================================

// =========================================================================
// 邮件发送与合集报告文本见 ./lib/mail.js
// =========================================================================

// ---------- TOKEN 到期前 3 天邮件提醒与旧「刷新令牌有效性监听」已取消 ----------

// ---------- 授权天数不足 3 天提醒（每天一次；未配邮箱时回传 mailError 供首页提示）----------

// ---------- 登录凭据自动保活已取消 ----------
// 凭据续期统一由 lib/lynk/auth.js ensureToken 在任务/查询执行时被动完成，
// 并写回 token / refreshToken / expireAt / refreshExpireAt；不再有独立定时保活任务。
// tokenCheckTimer 仅保留每天 09:00 的授权不足 3 天提醒邮件。

// =========================================================================
// 定时清理：删除过期 / 被覆盖的登录凭据及其全部关联数据
// 由 cleanupTimer（北京时间每天 03:00）触发。
// 判定（只针对 lynk_config 凭据文档）：
//   1) 过期凭据：refreshExpireAt 有值且已过期满 7 天（2026-12-21 由“过期即删”改为 7 天宽限期）；
//   2) 被覆盖：同一领克手机号出现在多个微信号下，按 loginAt/updatedAt 只留最近登录的一条。
// 删除范围（级联，按凭据所属 openid）： lynk_config 凭据 + lynk_state 状态/签到历史/邮件配置
//   + lynk_schedule 定时任务配置，一并删除，不留孤立数据。
// dryRun=true 只返回待删清单不实际删除（诊断用）。
// =========================================================================

// ---------- 定时 ----------

// 定时任务之二：定时文章分享

// 定时任务之三：定时领地伙伴打卡

// 定时任务之四：定时文章评论

// 定时任务之五：一键补签（最近漏签的一天）

// 定时任务之六：领券中心一键领取免费券

// =========================================================================
// 授权动作
// =========================================================================
// 普通用户：申请按月授权（提交后进入管理员待审批列表）

// 普通用户：看完 15 秒激励视频 +3 天，每天最多 5 次（当天超过 5 次不再增加天数）。
// 距上次至少 15 秒防重复点。

// 手机号后四位（只保留数字），用于管理员快速定位用户与记录

// 管理员：领克账号凭据统计（不含未配置人员）
// 已配置人员 = lynk_config 中存在该 openid、手机号非空且持有凭据（token/refreshToken）的用户；
// 同一 openid 按最近更新的一条凭据去重计数；管理员自身也按凭据口径计入（不特殊排除）。
// 有效 = refreshExpireAt 未过期 且 未标记 credInvalid；否则计为无效（过期 / 续期失效）。

// kind: approve 批准申请 / set 修改天数 / cancel 取消授权 / reauthorize 重新授权

// ---------- 自助注销：立即删除本人（或管理员指定用户）的凭据与全部关联数据 ----------
// 级联删除范围与凌晨三点 cleanupStaleConfigs 完全一致：
//   lynk_config 登录凭据 + lynk_state 状态/签到历史/邮箱配置 + lynk_schedule 定时任务配置
// 区别：不走 7 天宽限期，立即删除；保留 lynk_auth / lynk_auth_log / lynk_notice。
const DELETE_CONFIRM_TEXT = '确认立即删除'

// 级联删除一个 OpenID 的全部关联数据。
// removeAuthDoc=false（自助注销）：匿名化保留授权到期记录，防止重复领取免费试用；
// removeAuthDoc=true（管理员清理未配置用户）：彻底删除 auth 文档，该微信用户下次注册重新获得 7 天免费试用。
async function deleteAccountData(targetOid, options) {
  const removeAuthDoc = !!(options && options.removeAuthDoc)
  const report = { target: targetOid, deletedConfig: 0, deletedState: 0, deletedSchedule: 0,
    deletedAuthLogs: 0, deletedAuth: 0, anonymizedAuth: 0, deletedPrivacyConsent: 0, deletedCaptchaFiles: 0,
    deletedBindings: 0, deletedBindCodes: 0, errors: [] }
  try {
    const cfgs = await db.collection(C_CONFIG).where({ _openid: targetOid }).limit(1000).get()
    for (const c of (cfgs.data || [])) {
      try {
        await db.collection(C_CONFIG).doc(c._id).remove()
        report.deletedConfig++
      } catch (e) {
        report.errors.push({ collection: C_CONFIG, id: c._id, error: e.message })
      }
    }
    for (const coll of [C_STATE, C_SCHEDULE]) {
      if (coll === C_STATE) {
        // 删除状态前清理云存储里的滑块辅助页（含手机号等待登录状态已保存在 lynk_state）
        try {
          const stRes = await db.collection(C_STATE).where({ _openid: targetOid }).limit(1000).get()
          for (const sdoc of (stRes.data || [])) {
            if (sdoc.pendingLogin && sdoc.pendingLogin.captchaFileId) {
              if (await deleteCaptchaFile(sdoc.pendingLogin.captchaFileId)) report.deletedCaptchaFiles++
              else report.errors.push({ collection: 'cloud_storage', id: sdoc.pendingLogin.captchaFileId, error: 'deleteFile failed' })
            }
          }
        } catch (e) {
          report.errors.push({ collection: 'cloud_storage', error: e.message })
        }
      }
      try {
        const r = await db.collection(coll).where({ _openid: targetOid }).remove()
        const n = (r && r.stats && r.stats.removed) || 0
        if (coll === C_STATE) report.deletedState += n
        else report.deletedSchedule += n
      } catch (e) {
        report.errors.push({ collection: coll, error: e.message })
      }
    }
    // 授权日志含脱敏手机号与申请备注，注销时一并删除
    try {
      const lr = await db.collection(C_AUTH_LOG).where({ uid: targetOid }).remove()
      report.deletedAuthLogs = (lr && lr.stats && lr.stats.removed) || 0
    } catch (e) {
      report.errors.push({ collection: C_AUTH_LOG, error: e.message })
    }
    // 授权记录：自助注销时匿名化保留（防重复领免费试用）；管理员清理未配置用户时彻底删除（下次注册照常给免费天数）
    try {
      const now = Date.now()
      const ar = await db.collection(C_AUTH).where({ uid: targetOid }).limit(100).get()
      for (const a of (ar.data || [])) {
        if (removeAuthDoc) {
          await db.collection(C_AUTH).doc(a._id).remove()
          report.deletedAuth++
        } else {
          await db.collection(C_AUTH).doc(a._id).update({ data: {
            mobile: '', requestDays: 0, requestAt: 0, requestNote: '',
            deletedAt: now, updatedAt: now
          } })
          report.anonymizedAuth++
        }
      }
    } catch (e) {
      report.errors.push({ collection: C_AUTH, error: e.message })
    }
    // 云端隐私同意记录（声明版本、同意时间、OpenID）一并删除
    try {
      const rec = await getPrivacyConsentRecord(targetOid)
      if (rec) {
        await db.collection(C_SETTINGS).doc(privacyConsentDocId(targetOid)).remove()
        report.deletedPrivacyConsent = 1
      }
    } catch (e) {
      report.errors.push({ collection: C_SETTINGS, error: e.message })
    }
    // 电脑设备绑定关系与绑定码一并清理，释放领克账号唯一占用
    try {
      const bindReport = await deviceBind.cleanupForOpenid(targetOid)
      report.deletedBindings = bindReport[C_BINDING] || 0
      report.deletedBindCodes = bindReport[C_BIND_CODE] || 0
    } catch (e) {
      report.errors.push({ collection: C_BINDING, error: e.message })
    }
  } catch (e) {
    return fail('注销失败：' + (e && e.message), 'DELETE_FAIL')
  }
  return report
}

async function selfDeleteAccount(oid, target, confirmText) {
  if (!oid) return fail('未登录', 'NO_LOGIN')
  if (String(confirmText || '').trim() !== DELETE_CONFIRM_TEXT) {
    return fail('请输入「' + DELETE_CONFIRM_TEXT + '」以确认', 'BAD_CONFIRM')
  }
  let targetOid = oid
  if (target && String(target) !== oid) {
    if (!(await isAdmin(oid))) return fail('仅管理员可注销其他用户', 'NO_PERMISSION')
    targetOid = String(target)
  }
  const report = await deleteAccountData(targetOid, { removeAuthDoc: false })
  if (!report || !Array.isArray(report.errors)) return report
  log.info('[selfDeleteAccount] ' + JSON.stringify(report))
  // 部分数据未删成功时不按成功返回，让前端停留在登录态并提示重试，避免误以为已彻底注销
  if (report.errors.length) {
    return { ok: false, code: 'DELETE_PARTIAL', msg: '部分数据删除失败，请稍后重试', data: report }
  }
  return ok(report)
}

// 管理员一键删除「未配置领克账号」的用户：
// 判定与授权列表 credStatus==='unconfigured' 一致——没有任何持有 token/refreshToken 的 lynk_config 文档。
// 彻底删除其 auth 文档及关联数据，该微信用户下次进入小程序时 ensureAuth 会重新赠送 7 天免费试用。
// 管理员本人与开发白名单账号永不清理。
async function adminDeleteUnconfigured(oid) {
  if (!(await isAdmin(oid))) return fail('仅管理员可用', 'NO_PERMISSION')
  const [authRes, cfgRes] = await Promise.all([
    db.collection(C_AUTH).limit(1000).get(),
    db.collection(C_CONFIG).limit(1000).get()
  ])
  const hasCred = {}
  ;(cfgRes.data || []).forEach(function (c) {
    const id = String(c && c._openid || '')
    if (id && (c.token || c.refreshToken)) hasCred[id] = true
  })
  const adminOids = {}
  ;(cfgRes.data || []).forEach(function (c) {
    if (c && c._openid && String(c.mobile || '').trim() === ADMIN_MOBILE) adminOids[String(c._openid)] = true
  })
  DEFAULT_DEV_OPENIDS.forEach(function (id) { adminOids[id] = true })
  adminOids[oid] = true
  const targets = (authRes.data || [])
    .filter(function (u) { return !!u && !!u.uid && !u.deletedAt && !hasCred[u.uid] && !adminOids[u.uid] })
    .map(function (u) { return String(u.uid) })
  const report = { count: targets.length, removed: 0, failed: 0, deletedAuth: 0 }
  for (const uid of targets) {
    const r = await deleteAccountData(uid, { removeAuthDoc: true })
    if (r && Array.isArray(r.errors) && !r.errors.length) {
      report.removed++
      report.deletedAuth += Number(r.deletedAuth || 0)
    } else {
      report.failed++
    }
  }
  log.info('[adminDeleteUnconfigured] ' + JSON.stringify({
    count: report.count, removed: report.removed, failed: report.failed, deletedAuth: report.deletedAuth
  }))
  return ok(report)
}

// ---------- 配置页 HAR 导入区上方两个全局展示框 ----------
// 存 lynk_settings 的独立文档 harBoxes，避免与 global（广告配置 set 覆盖）冲突。
// 所有人可读；仅管理员可编辑；第二个框在前端支持点击复制。

// ---------- 隐私同意云端存证（./lib/privacy.js，按 OpenID 隔离） ----------
const privacy = createPrivacy({
  db: db,
  collection: C_SETTINGS,
  policyVersion: PRIVACY_POLICY_VERSION,
  docPrefix: C_PRIVACY_PREFIX,
  fail: fail
})
const {
  privacyConsentDocId, getPrivacyConsentRecord,
  recordPrivacyConsent, privacyConsentGate, withdrawPrivacyConsent
} = privacy

// ---------- 领域模块装配（lib/*，依赖由此处统一注入） ----------
const sign = createSign({
  lynk: lynk, getReadyConfig: getReadyConfig,
  getState: getState, setState: setState, updateCred: updateCred
})
const { recordSignDay, backfillSignDays, doSign, getSignMonthCalendar, doSupplement, doAutoSupplement } = sign

const tasks = createTasks({
  lynk: lynk, getReadyConfig: getReadyConfig,
  getState: getState, setState: setState, updateCred: updateCred,
  credOf: sign.credOf, markCredInvalid: sign.markCredInvalid
})
const { doShare, doPartnerClockin, doComment } = tasks

const coupon = createCoupon({
  lynk: lynk, getReadyConfig: getReadyConfig,
  getState: getState, setState: setState, updateCred: updateCred,
  credOf: sign.credOf, markCredInvalid: sign.markCredInvalid
})
const { doCouponClaim } = coupon

const auth = createAuth({
  db: db, getConfigDoc: getConfigDoc, credentialDeleteInfo: credentialDeleteInfo,
  getDefaultMailSender: getDefaultMailSender
})
const { isAdmin, getAuthDoc, ensureAuth, authView, taskAuthGate } = auth

const timer = createTimer({
  lynk: lynk, db: db, getState: getState, setState: setState, getConfigDoc: getConfigDoc,
  resolveMail: resolveMail,
  updateCred: updateCred, deleteCaptchaFile: deleteCaptchaFile,
  credentialDeleteInfo: credentialDeleteInfo,
  authView: auth.authView, ensureAuth: auth.ensureAuth, isAdmin: auth.isAdmin,
  taskAuthGate: auth.taskAuthGate,
  queryStatus: queryStatus, doSign: doSign, doShare: doShare,
  doPartnerClockin: doPartnerClockin, doComment: doComment,
  doAutoSupplement: doAutoSupplement, doCouponClaim: doCouponClaim
})
const { checkAuthLowNotice, cleanupStaleConfigs, sendScheduleBatchMail, timerTrigger } = timer

// 控制台聚合读取（./lib/dashboard.js）
const dashboard = createDashboard({
  db: db,
  C_SCHEDULE: C_SCHEDULE,
  ok: ok,
  getNotice: function (oid) { return settings.getNotice(oid) },
  getQQGroup: function (oid) { return settings.getQQGroup(oid) },
  getConfigDoc: getConfigDoc,
  getState: getState,
  maskConfig: maskConfig,
  checkAuthLowNotice: checkAuthLowNotice,
  queryStatus: queryStatus,
  getSignMonthCalendar: getSignMonthCalendar
})
const {
  getConfigMasked, getTaskStatuses, getHistoryPayload,
  getSchedulePayload, getDashboard
} = dashboard

// 设置类接口（公告/邮箱/定时配置/令牌监听等）
const settings = createSettings({
  db: db, isAdmin: auth.isAdmin, getState: getState, setState: setState,
  taskAuthGate: auth.taskAuthGate, getSchedulePayload: getSchedulePayload,
  resolveMail: resolveMail, getDefaultMailSender: getDefaultMailSender,
  invalidateDefaultMailSender: invalidateDefaultMailSender
})

// 电脑设备绑定与领克账号唯一约束（./lib/device-bind.js）
const deviceBind = createDeviceBind({
  db: db,
  policyVersion: PRIVACY_POLICY_VERSION,
  getPrivacyConsentRecord: getPrivacyConsentRecord,
  prepareMiniProgramCredential: prepareMiniProgramCredential,
  saveConfig: saveConfig,
  maskConfig: maskConfig
})

// 统一 action 映射表
const actions = createActions({
  cloud: cloud, getState: getState, setState: setState,
  getConfigMasked: getConfigMasked, saveConfig: saveConfig,
  smsStart: smsStart, smsVerify: smsVerify, smsLogin: smsLogin, checkMobileOccupied: checkMobileOccupied,
  importLoginHar: importLoginHar,
  importMiniProgramToken: importMiniProgramToken, importCredential: importCredential,
  queryStatus: queryStatus, getTaskStatuses: getTaskStatuses, getHistoryPayload: getHistoryPayload,
  getDashboard: getDashboard, selfDeleteAccount: selfDeleteAccount,
  adminDeleteUnconfigured: adminDeleteUnconfigured,
  recordPrivacyConsent: recordPrivacyConsent, withdrawPrivacyConsent: withdrawPrivacyConsent,
  sign: sign, tasks: tasks, coupon: coupon, auth: auth, timer: timer, settings: settings,
  deviceBind: deviceBind
})

// =========================================================================
// 路由
// =========================================================================
async function route(event, context) {
  // HTTP 访问服务（云开发 HTTP 网关）：支持两类请求
  //   1) 滑块辅助页 ?captcha=...（供外部浏览器打开完成极验）
  //   2) 电脑软件自动绑定：仅开放 createBindCode / submitBoundCredential 两个设备端接口，
  //      解析 body JSON 后复用设备端绑定逻辑，统一返回 HTTP 响应结构。
  if (event && event.httpMethod) {
    const q = event.queryStringParameters || {}
    if (q.captcha) {
      const oid = q.openid || ''
      const st = oid ? (await getState(oid) || {}) : {}
      const pending = st.pendingLogin
      let html = '<!DOCTYPE html><html><body><h3>验证会话已失效，请返回小程序重新获取。</h3></body></html>'
      if (pending && pending.captchaToken === q.captcha) {
        const sec = { data: { captchaId: pending.captchaId, apiServer: pending.apiServer } }
        try { html = lynk.buildCaptchaHtml(sec) } catch (e) {}
      }
      return { statusCode: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: html }
    }
    const httpResp = function (result) {
      return {
        statusCode: result && result.ok ? 200 : 400,
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify(result)
      }
    }
    let body = event.body
    if (event.isBase64Encoded && body) {
      try { body = Buffer.from(body, 'base64').toString('utf8') } catch (e) { body = '' }
    }
    let parsed = {}
    try { parsed = typeof body === 'string' ? JSON.parse(body) : (body || {}) } catch (e) { parsed = {} }
    const httpAction = parsed.action || q.action || ''
    if (httpAction !== 'createBindCode' && httpAction !== 'submitBoundCredential') {
      return httpResp(fail('HTTP 通道仅支持电脑设备绑定接口', 'BAD_HTTP_ACTION'))
    }
    const httpEvent = Object.assign({}, parsed, { action: httpAction })
    try {
      return httpResp(await actions[httpAction]('', httpEvent))
    } catch (e) {
      log.error('[device-bind-http] error', httpAction, e)
      return httpResp(fail((e && e.message) || '设备绑定失败', 'BIND_EXCEPTION'))
    }
  }

  // 定时触发：微信文档推荐用 getWXContext().SOURCE==='wx_trigger' 判断，
  // 同时兼容 event.Type==='Timer' / TriggerName，避免单一判断失效导致定时不执行。
  const wxCtx = cloud.getWXContext()
  // __timer / __timerDebug：手动诊断入口，可在云开发控制台测试云函数时传
  // {"action":"__timerDebug"} 立即跑一次定时任务，无需等到 8 点
  const manualTimer = !!(event && (event.action === '__timer' || event.action === '__timerDebug'))
  const isTimer = wxCtx.SOURCE === 'wx_trigger' ||
    !!(event && (event.Type === 'Timer' || event.TriggerName)) || manualTimer
  if (isTimer) {
    log.info('[timer] fired', JSON.stringify({
      Type: event && event.Type, TriggerName: event && event.TriggerName,
      SOURCE: wxCtx.SOURCE, Time: event && event.Time, at: new Date().toISOString()
    }))
    try {
      const triggerName = (event && (event.TriggerName || event.triggerName)) || ''
      const results = await timerTrigger(triggerName)
      log.info('[timer] results', JSON.stringify(results))
      return { ok: true, timer: true, manual: manualTimer, triggerName: triggerName, results: results }
    } catch (e) {
      log.error('[timer] error', e)
      return { ok: false, timer: true, msg: (e && e.message) || '定时执行异常' }
    }
  }

  // 管理侧诊断（无微信上下文）：预览定时清理将删除哪些凭据，只读不删
  if (event && event.action === '__cleanupDry') {
    return ok(await cleanupStaleConfigs(true))
  }

  // 管理侧诊断（无微信上下文）：用示例数据立即发一封定时任务合集汇总邮件。
  // 用于验证邮件通路与内容开关效果，不影响任务执行。默认发给管理员，可传 openid 指定。
  if (event && event.action === '__batchMailDry') {
    const targetOid = event.openid || DEFAULT_DEV_OPENIDS[0]
    const st = await getState(targetOid) || {}
    if (!st.notifyEmail) return fail('目标用户未配置接收邮箱', 'NO_MAIL')
    const dummyTasks = {
      sign: { ok: true, msg: '签到成功（测试数据）', continueDays: 12 },
      share: { ok: true, data: { already: false, title: '示例文章：领克 Z10 深度体验', delta: 5 } },
      partner: { ok: true, data: { already: false, storeName: '示例领地伙伴门店', hbId: 'HB00123', delta: 20 } },
      comment: { ok: true, data: { already: false, title: '示例文章：周末自驾游记', delta: 10 } },
      supplement: { ok: true, data: { done: true, date: '2026-12-01', msg: '已补签 2026-12-01，补签卡剩余 2 张', signCards: 2 } },
      coupon: { ok: true, data: { scannedTotal: 20, freeEligibleCount: 9, claimedCount: 3, skippedPaidCount: 2,
        message: '已领取 3/9 张免费优惠券（跳过积分券 2 张）' } }
    }
    const dummyStatus = { signed: true, continueDays: 12, signCards: 3, energy: 1280,
      growth: 460, levelName: 'Lv.5', warnings: [] }
    const m = await sendScheduleBatchMail(targetOid, dummyStatus, dummyTasks)
    return ok({ sent: true, messageId: m.messageId, to: m.to,
      include: st.batchMailInclude || { sign: true, share: true, partner: true, comment: true, supplement: true, coupon: true } })
  }

  // 电脑设备端接口：以设备密钥（可选）+ 一次性绑定码鉴权，不依赖微信 OPENID 上下文。
  // 隐私同意仍由 claimBindCode 在小程序端校验，电脑端同意仅作审计记录。
  const action = event && event.action
  if (action === 'createBindCode' || action === 'submitBoundCredential') {
    try {
      return await actions[action]('', event)
    } catch (e) {
      log.error('[device-bind] error', action, e)
      return fail((e && e.message) || '设备绑定失败', 'BIND_EXCEPTION')
    }
  }

  const oid = oidOf()
  if (!oid) return fail('无法获取用户身份，请重新进入小程序', 'NO_OPENID')

  try {
    // 隐私同意闸门：敏感个人信息提交/保存前须有云端同意记录（本次携带有效同意可自动补写）
    if (PRIVACY_GATE_ACTIONS[action]) {
      const consentErr = await privacyConsentGate(oid, event)
      if (consentErr) return consentErr
    }

    // 任务授权闸门：每日任务（签到/分享/打卡/评论）必须有授权才能执行，与定时任务一致。
    // 管理员放行；状态查询(queryStatus / run:status)、配置、邮件等不受影响。
    // 定时器入口已在前面的 isTimer 分支返回，不受此处影响。
    const manualTaskActions = {
      doSign: 1, doShare: 1, doPartnerClockin: 1, doComment: 1,
      doSupplement: 1, doAutoSupplement: 1, doCouponClaim: 1
    }
    let needTaskGate = !!manualTaskActions[action]
    if (action === 'run' && ['sign', 'share', 'partner', 'comment', 'supplement', 'coupon'].indexOf(event.mode) >= 0) needTaskGate = true
    if (needTaskGate) {
      const manualGate = await taskAuthGate(oid)
      if (!manualGate.allowed) return fail(manualGate.reason, 'AUTH_REQUIRED')
    }

    const handler = actions[action]
    if (!handler) return fail('未知操作: ' + action, 'BAD_ACTION')
    return await handler(oid, event)
  } catch (e) {
    log.error('[lynkApi] error', action, e)
    return fail((e && e.message) || '云函数执行异常', 'EXCEPTION')
  }
}

// 统一出口：无论正常返回、定时触发还是异常，都先把本次采集到的错误日志落库；
// 落库本身绝不能覆盖或阻断主流程返回值。
exports.main = async function (event, context) {
  try {
    return await route(event, context)
  } finally {
    try { await flushErrorLogs() } catch (e) {
      console.warn('[lynkApi][errorlog] flush fail', e && e.message)
    }
  }
}
