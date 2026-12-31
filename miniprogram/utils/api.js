// utils/api.js — 前端调用云函数 lynkApi 的封装
// 所有领克接口调用、签名、邮件发送都在云函数里完成，前端只传 action 与参数。

const CONSENT_KEY = 'lynk_privacy_consent_v1'

// 前端允许调用的 action 白名单，须与 cloudfunctions/lynkApi/lib/actions.js 注册表一致；
// scripts/check-action-contract.js 会校验「前端调用 / 白名单 / 云端注册」三者严格一致。
const ACTION_WHITELIST = Object.freeze([
  'adminAuthLogs', 'adminCredentialStats', 'adminDeleteUnconfigured', 'adminErrorLogs', 'adminGrant',
  'adminListAuth', 'adminSetAdConfig', 'adminTaskBoard', 'checkAuthLow', 'checkMobileOccupied',
  'claimBindCode', 'dashboard', 'doAutoSupplement', 'doComment', 'doCouponClaim', 'doPartnerClockin',
  'doShare', 'doSign', 'doSupplement', 'getAdConfig', 'getBatchMailInclude', 'getBindStatus',
  'getCaptchaHtml', 'getCommentStatus', 'getConfig', 'getCouponStatus', 'getHistory', 'getMail',
  'getMyAuth', 'getNotice', 'getNotifyOnScheduleBatch', 'getPartnerStatus', 'getQQGroup',
  'getSchedule', 'getShareStatus', 'getSignCalendar', 'getSignMonthCalendar', 'getSupplementStatus',
  'importCredential', 'importLoginHar', 'importMiniProgramToken', 'queryStatus', 'reportClientError', 'requestAuth',
  'run', 'saveConfig', 'saveMail', 'saveNotice', 'saveQQGroup', 'selfDeleteAccount', 'sendTestMail',
  'setBatchMailInclude', 'setNotifyOnScheduleBatch', 'setSchedule', 'smsLogin', 'smsStart',
  'smsVerify', 'unbindDevice', 'watchAdReward'
])

// 读取本机有效同意记录；云端无存证时随请求附带，由云函数补写同意记录
function consentPayload() {
  try {
    const c = wx.getStorageSync(CONSENT_KEY)
    if (!c || c.agreed !== true || !c.policyVersion || !c.agreedAt) return null
    const oid = wx.getStorageSync('lynk_openid') || ''
    if (c.openid) {
      if (!oid || c.openid !== oid) return null
    } else if (oid) {
      return null
    }
    return { policyVersion: c.policyVersion, agreedAt: c.agreedAt }
  } catch (e) { return null }
}

function call(action, data) {
  data = data || {}
  if (ACTION_WHITELIST.indexOf(action) === -1) {
    return Promise.reject({ code: 'BAD_ACTION', msg: '未知操作' })
  }
  return new Promise((resolve, reject) => {
    if (!wx.cloud) {
      reject({ code: 'NO_CLOUD', msg: '当前环境不支持云开发' })
      return
    }
    const payload = Object.assign({ action: action }, data)
    const consent = consentPayload()
    if (consent && !payload.consent) payload.consent = consent
    wx.cloud.callFunction({
      name: 'lynkApi',
      data: payload,
      success(res) {
        const r = res && res.result
        if (r && r.ok) {
          resolve(r.data)
        } else {
          // 云端要求重新同意时清除本机旧同意记录，下一次操作会重新弹窗征得同意
          if (r && r.code === 'NEED_PRIVACY_CONSENT') {
            try { wx.removeStorageSync(CONSENT_KEY) } catch (e) {}
          }
          reject(r || { code: 'UNKNOWN', msg: '云函数返回异常' })
        }
      },
      fail(err) {
        reject({ code: 'CALL_FAIL', msg: (err && err.errMsg) || '云函数调用失败' })
      }
    })
  })
}

module.exports = {
  ACTION_WHITELIST: ACTION_WHITELIST,
  // ===== 短信验证码登录（v2 主流程）=====
  smsStart: function (mobile) { return call('smsStart', { mobile: mobile }) },
  smsVerify: function (mobile, deviceId, geetest) {
    return call('smsVerify', { mobile: mobile, deviceId: deviceId, geetest: geetest })
  },
  smsLogin: function (mobile, deviceId, code) {
    return call('smsLogin', { mobile: mobile, deviceId: deviceId, code: code })
  },
  checkMobileOccupied: function (mobile) { return call('checkMobileOccupied', { mobile: mobile }) },
  // 手机领克APP 登录 HAR 导入（凭据由前端 har.js 解析，这里传解析结果）
  importLoginHar: function (tokens) { return call('importLoginHar', tokens || {}) },
  // 小程序登录凭据导入（粘贴裸 token 或小程序 HAR 解析结果，云端探测有效后保存）
  importMiniProgramToken: function (p) { return call('importMiniProgramToken', p || {}) },
  importCredential: function (p) { return call('importCredential', p || {}) },
  // 滑块临时链接过期后重新生成（无需重新获取验证码配置）
  getCaptchaHtml: function () { return call('getCaptchaHtml', {}) },

  // 用户配置（登录后可用）
  saveConfig: function (cfg) { return call('saveConfig', { config: cfg }) },
  getConfig: function () { return call('getConfig', {}) },

  // 状态查询 + 签到（每日任务）
  queryStatus: function () { return call('queryStatus', {}) },
  doSign: function (notify) { return call('doSign', { notify: notify }) },
  // 文章分享（每日任务之一）
  doShare: function () { return call('doShare', {}) },
  // 手动强制重新分享（跳过本地幂等，用于纠正被误判锁死的当日记录）
  forceShare: function () { return call('doShare', { force: true }) },
  getShareStatus: function () { return call('getShareStatus', {}) },
  // 领地伙伴打卡（每日任务之一，到账为能量体 +2）
  doPartner: function (opts) { return call('doPartnerClockin', opts || {}) },
  forcePartner: function (opts) { return call('doPartnerClockin', Object.assign({ force: true }, opts || {})) },
  getPartnerStatus: function () { return call('getPartnerStatus', {}) },
  // 文章评论（每日任务之一，评论加精可能 +2 能量体）
  doComment: function (opts) { return call('doComment', opts || {}) },
  forceComment: function (opts) { return call('doComment', Object.assign({ force: true }, opts || {})) },
  getCommentStatus: function () { return call('getCommentStatus', {}) },
  // 签到日历（最近 N 天，兼容旧版）
  getSignCalendar: function (days) { return call('getSignCalendar', { days: days || 35 }) },
  // 月度签到日历（周一开头，含漏签可补；按 year/month 翻月）
  getSignMonthCalendar: function (year, month) {
    return call('getSignMonthCalendar', { year: year, month: month })
  },
  // 补签：日历点击指定日期补签 / 每日任务一键补签最近漏签一天
  doSupplement: function (date) { return call('doSupplement', { date: date }) },
  doAutoSupplement: function () { return call('doAutoSupplement', {}) },
  getSupplementStatus: function () { return call('getSupplementStatus', {}) },
  // 领券中心一键领取（仅免费券，强制跳过 Co 积分券）
  doCouponClaim: function () { return call('doCouponClaim', {}) },
  getCouponStatus: function () { return call('getCouponStatus', {}) },

  // 首页公告（所有人可读，仅开发者可编辑）
  getNotice: function () { return call('getNotice', {}) },
  // 控制台首页聚合读取：一次云函数调用返回公告/配置/授权提醒/状态/日历/任务/定时/历史
  getDashboard: function (year, month) { return call('dashboard', { year: year, month: month }) },
  saveNotice: function (content) { return call('saveNotice', { content: content }) },
  // QQ 群号（所有人可读可复制，仅管理员可编辑）
  getQQGroup: function () { return call('getQQGroup', {}) },
  saveQQGroup: function (qqGroup) { return call('saveQQGroup', { qqGroup: qqGroup }) },
  // 签到历史 / 分享历史 / 打卡历史 / 补签历史 / 领券历史
  getHistory: function (limit) { return call('getHistory', { limit: limit || 30 }) },

  // 统一执行入口（兼容）
  run: function (mode, accountId, notify) {
    return call('run', { mode: mode, accountId: accountId || '', notify: notify })
  },

  // 定时执行开关与时间
  setSchedule: function (s) { return call('setSchedule', { schedule: s }) },
  getSchedule: function () { return call('getSchedule', {}) },

  // 通知邮箱（收发配置）
  saveMail: function (mail) { return call('saveMail', { mail: mail }) },
  getMail: function () { return call('getMail', {}) },
  sendTestMail: function () { return call('sendTestMail', {}) },
  // 定时任务合集监听（默认关闭；开启后所有定时任务统一汇总成一封邮件）
  setNotifyOnScheduleBatch: function (enabled) { return call('setNotifyOnScheduleBatch', { enabled: enabled }) },
  getNotifyOnScheduleBatch: function () { return call('getNotifyOnScheduleBatch', {}) },
  setBatchMailInclude: function (include) { return call('setBatchMailInclude', { include: include }) },
  getBatchMailInclude: function () { return call('getBatchMailInclude', {}) },
  // ===== 定时任务授权 =====
  getMyAuth: function () { return call('getMyAuth', {}) },
  requestAuth: function (months, note) { return call('requestAuth', { months: months, note: note || '' }) },
  watchAdReward: function () { return call('watchAdReward', {}) },
  // 广告异常诊断上报（只写错误日志，失败静默，绝不影响用户提示）
  reportClientError: function (p) { return call('reportClientError', p || {}) },
  checkAuthLow: function () { return call('checkAuthLow', {}) },
  getAdConfig: function () { return call('getAdConfig', {}) },
  // 管理员（suffix：手机号后四位，云端按后四位过滤）
  adminListAuth: function (suffix) { return call('adminListAuth', { suffix: suffix || '' }) },
  adminAuthLogs: function (suffix) { return call('adminAuthLogs', { suffix: suffix || '' }) },
  adminCredentialStats: function () { return call('adminCredentialStats', {}) },
  adminTaskBoard: function () { return call('adminTaskBoard', {}) },
  adminErrorLogs: function () { return call('adminErrorLogs', {}) },
  adminDeleteUnconfigured: function () { return call('adminDeleteUnconfigured', {}) },
  adminGrant: function (target, kind, days) { return call('adminGrant', { target: target, kind: kind, days: days }) },
  adminSetAdConfig: function (adUnitId) { return call('adminSetAdConfig', { adUnitId: adUnitId }) },
  // 电脑软件同步绑定：小程序输入绑定码并同意隐私，把凭据绑定到当前 OpenID
  claimBindCode: function (code, replaceExisting) {
    return call('claimBindCode', { code: code, replaceExisting: !!replaceExisting })
  },
  getBindStatus: function () { return call('getBindStatus', {}) },
  unbindDevice: function () { return call('unbindDevice', {}) },
  // 自助注销（立即删除凭据与关联数据；target 仅管理员可传）
  selfDeleteAccount: function (target, confirmText) {
    return call('selfDeleteAccount', { target: target || '', confirmText: confirmText || '' })
  }
}
