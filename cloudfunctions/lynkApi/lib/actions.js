// cloudfunctions/lynkApi/lib/actions.js — 统一 action 映射表
// 把云函数所有对外 action 集中到一张表，按领域调用对应模块，替代入口里的长 switch。
// 各 handler 签名统一为 (oid, event) => Promise<响应对象>。
const { ok, fail } = require('./response.js')
const { redactErrorText } = require('./logger.js')
const log = require('./logger.js').scope('actions')
const { C_ERROR_LOG } = require('./constants.js')
const { bjDateStr } = require('./calendar.js')

module.exports = function createActions(ctx) {
  const cloud = ctx.cloud
  const getState = ctx.getState
  const setState = ctx.setState
  const getConfigMasked = ctx.getConfigMasked
  const saveConfig = ctx.saveConfig
  const smsStart = ctx.smsStart
  const smsVerify = ctx.smsVerify
  const smsLogin = ctx.smsLogin
  const checkMobileOccupied = ctx.checkMobileOccupied
  const importLoginHar = ctx.importLoginHar
  const importMiniProgramToken = ctx.importMiniProgramToken
  const importCredential = ctx.importCredential
  const queryStatus = ctx.queryStatus
  const getTaskStatuses = ctx.getTaskStatuses
  const getHistoryPayload = ctx.getHistoryPayload
  const getDashboard = ctx.getDashboard
  const selfDeleteAccount = ctx.selfDeleteAccount
  const adminDeleteUnconfigured = ctx.adminDeleteUnconfigured
  const recordPrivacyConsent = ctx.recordPrivacyConsent
  const withdrawPrivacyConsent = ctx.withdrawPrivacyConsent

  // 签到 / 日历 / 补签
  const doSign = ctx.sign.doSign
  const getSignMonthCalendar = ctx.sign.getSignMonthCalendar
  const getSignCalendar = ctx.sign.getSignCalendar
  const doSupplement = ctx.sign.doSupplement
  const doAutoSupplement = ctx.sign.doAutoSupplement
  // 每日任务
  const doShare = ctx.tasks.doShare
  const doPartnerClockin = ctx.tasks.doPartnerClockin
  const doComment = ctx.tasks.doComment
  // 领券
  const doCouponClaim = ctx.coupon.doCouponClaim
  // 授权
  const getAuthViewForClient = ctx.auth.getAuthViewForClient
  const getAdConfig = ctx.auth.getAdConfig
  const requestAuth = ctx.auth.requestAuth
  const watchAdReward = ctx.auth.watchAdReward
  const adminListAuth = ctx.auth.adminListAuth
  const adminAuthLogs = ctx.auth.adminAuthLogs
  const adminCredentialStats = ctx.auth.adminCredentialStats
  const adminTaskBoard = ctx.auth.adminTaskBoard
  const adminErrorLogs = ctx.auth.adminErrorLogs
  const adminGrant = ctx.auth.adminGrant
  const adminSetAdConfig = ctx.auth.adminSetAdConfig
  // 定时与令牌
  const checkAuthLowNotice = ctx.timer.checkAuthLowNotice
  const timerTrigger = ctx.timer.timerTrigger
  // 设置
  const settings = ctx.settings
  // 电脑设备绑定
  const deviceBind = ctx.deviceBind

  // 滑块 HTML 临时链接：优先用缓存 fileID 重新换取 30 分钟临时链接，避免用户重走验证码
  async function getCaptchaHtml(oid) {
    const st = await getState(oid) || {}
    const pending = st.pendingLogin
    if (!pending) return fail('请先获取安全验证', 'NO_PENDING')
    let captchaUrl = pending.captchaUrl || ''
    if (pending.captchaFileId) {
      try {
        const tmp = await cloud.getTempFileURL({ fileList: [{ fileID: pending.captchaFileId, maxAge: 1800 }] })
        const fresh = tmp.fileList && tmp.fileList[0] && tmp.fileList[0].tempFileURL
        if (fresh) {
          captchaUrl = fresh
          await setState(oid, { pendingLogin: Object.assign({}, pending, { captchaUrl: fresh }) })
        }
      } catch (e) { log.error('captcha refresh', e && e.message) }
    }
    return ok({ captchaUrl: captchaUrl, mobile: pending.mobile })
  }

  // 兼容旧版 /run 入口：按 mode 分发到各领域任务
  async function runByMode(oid, event) {
    const mode = (event && event.mode) || ''
    if (mode === 'sign') return await doSign(oid)
    if (mode === 'share') return await doShare(oid)
    if (mode === 'partner') return await doPartnerClockin(oid, !!event.force, { hbId: event.hbId, content: event.content, star: event.star })
    if (mode === 'comment') return await doComment(oid, !!event.force, { articleId: event.articleId, content: event.content })
    if (mode === 'supplement') return await doAutoSupplement(oid)
    if (mode === 'coupon') return await doCouponClaim(oid, false)
    if (mode === 'status') return await queryStatus(oid)
    return fail('未知 mode: ' + mode, 'BAD_MODE')
  }

  return {
    // ===== 隐私同意 =====
    recordPrivacyConsent: function (oid, event) { return recordPrivacyConsent(oid, event) },
    withdrawPrivacyConsent: function (oid) { return withdrawPrivacyConsent(oid) },

    // ===== 登录与配置 =====
    login: function (oid) { return ok({ openid: oid }) },
    smsStart: function (oid, event) { return smsStart(oid, event.mobile) },
    smsVerify: function (oid, event) { return smsVerify(oid, event) },
    smsLogin: function (oid, event) { return smsLogin(oid, event) },
    checkMobileOccupied: function (oid, event) { return checkMobileOccupied(oid, event) },
    importLoginHar: function (oid, event) { return importLoginHar(oid, event) },
    importMiniProgramToken: function (oid, event) { return importMiniProgramToken(oid, event) },
    importCredential: function (oid, event) { return importCredential(oid, event) },
    getCaptchaHtml: function (oid) { return getCaptchaHtml(oid) },
    saveConfig: async function (oid, event) {
      const saved = await saveConfig(oid, (event && event.config) || {})
      return saved || ok({ saved: true })
    },
    getConfig: async function (oid) { return ok(await getConfigMasked(oid)) },
    dashboard: function (oid, event) { return getDashboard(oid, event) },
    queryStatus: function (oid) { return queryStatus(oid) },
    selfDeleteAccount: function (oid, event) { return selfDeleteAccount(oid, event && event.target, event && event.confirmText) },
    adminDeleteUnconfigured: function (oid) { return adminDeleteUnconfigured(oid) },

    // ===== 签到 / 日历 / 补签 =====
    getSignCalendar: function (oid, event) { return getSignCalendar(oid, event && event.days) },
    getSignMonthCalendar: function (oid, event) { return getSignMonthCalendar(oid, event && event.year, event && event.month) },
    doSign: function (oid) { return doSign(oid) },
    doSupplement: function (oid, event) { return doSupplement(oid, String((event && event.date) || '')) },
    doAutoSupplement: function (oid) { return doAutoSupplement(oid) },
    getSupplementStatus: async function (oid) {
      const t = await getTaskStatuses(oid)
      return ok(t.supplementTask)
    },

    // ===== 每日任务 =====
    doCouponClaim: function (oid) { return doCouponClaim(oid, false) },
    getCouponStatus: async function (oid) {
      const t = await getTaskStatuses(oid)
      return ok(t.couponTask)
    },
    doShare: function (oid, event) { return doShare(oid, !!(event && event.force)) },
    getShareStatus: async function (oid) {
      const t = await getTaskStatuses(oid)
      return ok(t.shareTask)
    },
    doPartnerClockin: function (oid, event) {
      return doPartnerClockin(oid, !!(event && event.force), { hbId: event && event.hbId, content: event && event.content, star: event && event.star })
    },
    getPartnerStatus: async function (oid) {
      const t = await getTaskStatuses(oid)
      return ok(t.partnerTask)
    },
    doComment: function (oid, event) {
      return doComment(oid, !!(event && event.force), { articleId: event && event.articleId, content: event && event.content })
    },
    getCommentStatus: async function (oid) {
      const t = await getTaskStatuses(oid)
      return ok(t.commentTask)
    },
    getHistory: async function (oid, event) {
      return ok(await getHistoryPayload(oid, (event && event.limit) || 30))
    },
    run: function (oid, event) { return runByMode(oid, event) },

    // ===== 公告 =====
    getNotice: async function (oid) { return ok(await settings.getNotice(oid)) },
    saveNotice: function (oid, event) { return settings.saveNotice(oid, event && event.content) },

    // ===== QQ 群号（所有人可读可复制，仅管理员可编辑）=====
    getQQGroup: async function (oid) { return ok(await settings.getQQGroup(oid)) },
    saveQQGroup: function (oid, event) { return settings.saveQQGroup(oid, event && event.qqGroup) },

    // ===== 授权 =====
    getMyAuth: function (oid) { return getAuthViewForClient(oid) },
    requestAuth: function (oid, event) { return requestAuth(oid, event && event.months, event && event.days, event && event.note) },
    watchAdReward: function (oid) { return watchAdReward(oid) },
    checkAuthLow: async function (oid) { return ok(await checkAuthLowNotice(oid)) },
    getAdConfig: function (oid) { return getAdConfig(oid) },
    adminListAuth: function (oid, event) { return adminListAuth(oid, event && event.suffix) },
    adminAuthLogs: function (oid, event) { return adminAuthLogs(oid, event && event.suffix) },
    adminCredentialStats: function (oid) { return adminCredentialStats(oid) },
    adminTaskBoard: function (oid) { return adminTaskBoard(oid) },
    adminErrorLogs: function (oid) { return adminErrorLogs(oid) },
    adminGrant: function (oid, event) { return adminGrant(oid, event && event.target, event && event.kind, event && event.days) },
    adminSetAdConfig: function (oid, event) { return adminSetAdConfig(oid, event && event.adUnitId) },

    // 客户端激励视频异常上报：只写固定诊断字段到管理员错误日志看板，不触碰业务数据。
    // 只收异常类（中途关闭属正常操作，不上报）；限频按「用户 + 诊断文本」维度，避免相互挤占；写库失败静默。
    reportClientError: async function (oid, event) {
      const e = event || {}
      if (e.scene !== 'rewardedAd') return ok({ reported: false })
      const kind = String(e.kind || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32)
      if (['load_error', 'load_fail', 'init_fail', 'config_fail'].indexOf(kind) === -1) {
        return ok({ reported: false })
      }
      const errCode = e.errCode == null ? '' : String(e.errCode).replace(/[^a-zA-Z0-9_.:-]/g, '').slice(0, 40)
      const errMsg = e.errMsg == null ? '' : String(e.errMsg).slice(0, 180)
      const adUnitId = String(e.adUnitId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64)
      const oidText = oid ? (String(oid).slice(0, 6) + '****' + String(oid).slice(-4)) : 'anon'
      const tag = '[client][rewardedAd]'
      const text = redactErrorText(
        tag + ' oid=' + oidText +
        ' kind=' + kind +
        ' errCode=' + errCode +
        ' errMsg=' + errMsg +
        (adUnitId ? ' adUnitId=' + adUnitId : '')
      )
      const at = Date.now()
      try {
        const db = cloud.database()
        const _ = db.command
        // 同一用户、相同诊断文本 60 秒内最多记 3 条，避免广告位异常时刷屏
        const recent = await db.collection(C_ERROR_LOG).where({ at: _.gte(at - 60000), text: text }).count()
        if (Number(recent.total || 0) >= 3) return ok({ reported: false, throttled: true })
        await db.collection(C_ERROR_LOG).add({ data: {
          at: at, day: bjDateStr(at), tag: tag, text: text.slice(0, 1200)
        } })
      } catch (err) {
        log.warn('[reportClientError] write fail', err && err.message)
      }
      return ok({ reported: true })
    },

    // ===== 电脑设备绑定 =====
    createBindCode: function (oid, event) { return deviceBind.createBindCode(event) },
    submitBoundCredential: function (oid, event) { return deviceBind.submitBoundCredential(event) },
    claimBindCode: function (oid, event) { return deviceBind.claimBindCode(oid, event) },
    getBindStatus: function (oid) { return deviceBind.getBindStatus(oid) },
    unbindDevice: function (oid) { return deviceBind.unbindDevice(oid) },

    // ===== HAR 展示框 =====
    getHarBoxes: async function (oid) { return ok(await settings.getHarBoxes(oid)) },
    saveHarBoxes: function (oid, event) { return settings.saveHarBoxes(oid, event && event.box1, event && event.box2) },

    // ===== 通知与定时设置 =====
    setNotifyOnScheduleBatch: function (oid, event) { return settings.setNotifyOnScheduleBatch(oid, event) },
    getNotifyOnScheduleBatch: function (oid) { return settings.getNotifyOnScheduleBatch(oid) },
    setBatchMailInclude: function (oid, event) { return settings.setBatchMailInclude(oid, event) },
    getBatchMailInclude: function (oid) { return settings.getBatchMailInclude(oid) },
    setCredKeepAlive: function (oid, event) { return settings.setCredKeepAlive(oid, event) },
    getCredKeepAlive: function (oid) { return settings.getCredKeepAlive(oid) },
    // 老版本小程序契约兼容（定时保活已取消，不再写库或发旧监听邮件）
    setTokenCheck: function (oid, event) { return settings.setTokenCheck(oid, event) },
    getTokenCheck: function (oid) { return settings.getTokenCheck(oid) },
    checkTokenOnInvalid: function (oid) { return settings.checkTokenOnInvalid(oid) },
    setSchedule: function (oid, event) { return settings.setSchedule(oid, event) },
    getSchedule: function (oid) { return settings.getSchedule(oid) },
    saveMail: function (oid, event) { return settings.saveMail(oid, event) },
    getMail: function (oid) { return settings.getMail(oid) },
    sendTestMail: function (oid) { return settings.sendTestMail(oid) },
    __timer: async function () { return ok(await timerTrigger()) }
  }
}
