// pages/notice/notice.js — 通知配置（发件邮箱 + 接收邮箱）
const api = require('../../utils/api.js')
const util = require('../../utils/util.js')
const app = getApp()

function pad2(n) { return n < 10 ? '0' + n : '' + n }

// 发信失败时把 SMTP 英文原文转成可操作的中文提示
function mailErrorText(e) {
  const raw = String((e && (e.msg || e.message)) || '')
  if (/535|Invalid login|Authentication failed|授权码|密码/i.test(raw)) return '发件邮箱或授权码有误'
  if (/ECONN|ENOTFOUND|ETIMEDOUT|getaddrinfo|socket|connect/i.test(raw)) return 'SMTP 主机或端口有误'
  if (/recipient|收件人/i.test(raw)) return '接收邮箱有误'
  return raw || '发送失败'
}

Page({
  data: {
    logged: false,
    splashShow: false,
    notifyEmail: '',
    mailUser: '',
    mailPass: '',
    smtpHost: 'smtp.qq.com',
    smtpPort: '465',
    hasMailPass: false,
    mailConfigured: false, // 接收邮箱 + 有效发件配置（自有或管理员默认）齐全，邮件功能前置条件
    mailTesting: false,
    isAdmin: false,
    hasOwnSender: false,
    mailFromAdmin: false,
    adminMailReady: false,
    // 普通用户自有发件配置（留空表示继续用管理员默认；授权码不回显明文）
    ownMailUser: '',
    savedOwnMailUser: '', // 云端已存的自有发件邮箱，用于识别「更换邮箱」
    ownMailPass: '',
    ownSmtpHost: '',
    ownSmtpPort: '',
    hasOwnPass: false,
    senderSaving: false,
    restoringSender: false,
    saving: false,
    // 定时任务合集监听（默认关闭）：4 个定时任务不单独发邮件，统一汇总成一封
    notifyOnScheduleBatch: false,
    scheduleBatchSwitching: false,
    lastBatchMailAt: '',
    // 六个定时任务开关（与控制台「定时任务」共用同一份配置）
    schedule: { enabled: false, hour: 8, minute: 0, shareEnabled: false, shareHour: 9, shareMinute: 0,
      partnerEnabled: false, partnerHour: 10, partnerMinute: 0, commentEnabled: false, commentHour: 11, commentMinute: 0,
      supplementEnabled: false, supplementHour: 12, supplementMinute: 0,
      couponEnabled: false, couponHour: 13, couponMinute: 0 },
    scheduleTime: '08:00',
    shareScheduleTime: '09:00',
    partnerScheduleTime: '10:00',
    commentScheduleTime: '11:00',
    supplementScheduleTime: '12:00',
    couponScheduleTime: '13:00',
    // 折叠交互（纯前端，默认收起）
    senderExpanded: false,         // 发件邮箱配置（管理员 SMTP / 默认发件说明）默认折叠，接收邮箱始终展开
    scheduleTasksExpanded: false,  // 定时任务合集下的四个定时任务
    enabledScheduleCount: 0,       // 四个定时任务中已开启的数量（执行开关，来自控制台）
    // 合集邮件内容开关：只决定汇总邮件里是否包含该任务信息，不影响任务执行
    batchMailInclude: { sign: true, share: true, partner: true, comment: true, supplement: true, coupon: true },
    batchMailIncludeCount: 6
  },

  onLoad: function () {
    const self = this
    this._authCb = function () { self.onShow() }
    app.onAuthChange(this._authCb)
  },
  onUnload: function () {
    if (this._authCb) app.offAuthChange(this._authCb)
  },

  onShow: function () {
    app.playSplash(this)
    if (typeof this.getTabBar === 'function' && this.getTabBar()) {
      this.getTabBar().setData({ active: 1 })
    }
    const logged = !!(app.globalData && app.globalData.logged)
    this.setData({ logged: logged })
    if (!logged) {
      this.setData({
        notifyEmail: '', mailUser: '', mailPass: '', smtpHost: 'smtp.qq.com', smtpPort: '465',
        hasMailPass: false, mailConfigured: false,
        isAdmin: false, hasOwnSender: false, mailFromAdmin: false, adminMailReady: false,
        ownMailUser: '', savedOwnMailUser: '', ownMailPass: '', ownSmtpHost: '', ownSmtpPort: '',
        hasOwnPass: false, senderSaving: false, restoringSender: false,
        notifyOnScheduleBatch: false, lastBatchMailAt: '',
        schedule: { enabled: false, hour: 8, minute: 0, shareEnabled: false, shareHour: 9, shareMinute: 0,
          partnerEnabled: false, partnerHour: 10, partnerMinute: 0, commentEnabled: false, commentHour: 11, commentMinute: 0,
          supplementEnabled: false, supplementHour: 12, supplementMinute: 0,
          couponEnabled: false, couponHour: 13, couponMinute: 0 },
        scheduleTime: '08:00', shareScheduleTime: '09:00', partnerScheduleTime: '10:00', commentScheduleTime: '11:00',
        supplementScheduleTime: '12:00', couponScheduleTime: '13:00',
        senderExpanded: false, scheduleTasksExpanded: false, enabledScheduleCount: 0,
        batchMailInclude: { sign: true, share: true, partner: true, comment: true, supplement: true, coupon: true },
        batchMailIncludeCount: 6
      })
      return
    }
    const self = this
    api.getMail().then(function (r) {
      if (!r) return
      self.setData({
        notifyEmail: r.notifyEmail || '',
        mailUser: r.mailUser || '',
        smtpHost: r.smtpHost || 'smtp.qq.com',
        smtpPort: String(r.smtpPort || 465),
        hasMailPass: !!r.hasMailPass,
        mailConfigured: !!(r.notifyEmail && r.mailUser && r.hasMailPass),
        isAdmin: !!r.isAdmin,
        hasOwnSender: !!r.hasOwnSender,
        mailFromAdmin: !!r.fromAdmin,
        adminMailReady: !!r.adminMailReady,
        ownMailUser: r.ownMailUser || '',
        savedOwnMailUser: r.ownMailUser || '',
        ownSmtpHost: r.ownSmtpHost || '',
        ownSmtpPort: r.ownSmtpPort ? String(r.ownSmtpPort) : '',
        hasOwnPass: !!r.hasOwnPass,
        mailPass: '',
        ownMailPass: ''
      })
    }).catch(function (e) { util.softLoadFail(self, e, 'notice') })
    // 读取定时任务合集监听开关
    api.getNotifyOnScheduleBatch().then(function (r) {
      if (!r) return
      self.setData({
        notifyOnScheduleBatch: !!r.enabled,
        lastBatchMailAt: r.lastBatchMailAt ? util.fmtTime(r.lastBatchMailAt) : ''
      })
    }).catch(function (e) { util.softLoadFail(self, e, 'notice') })
    // 读取合集邮件内容开关（只决定汇总邮件包含哪些任务信息）
    api.getBatchMailInclude().then(function (r) {
      if (!r || !r.include) return
      const inc = r.include
      self.setData({
        batchMailInclude: inc,
        batchMailIncludeCount: [!!inc.sign, !!inc.share, !!inc.partner, !!inc.comment, !!inc.supplement, !!inc.coupon].filter(Boolean).length
      })
    }).catch(function (e) { util.softLoadFail(self, e, 'notice') })
    // 读取四个定时任务的执行开关与时间（与控制台共用同一份配置）
    self.loadSchedule()
  },

  requireLogin: function () {
    if (!(app.globalData && app.globalData.logged)) {
      wx.showToast({ title: '请先在「我的」页微信登录', icon: 'none' })
      return false
    }
    return true
  },

  // 邮件未就绪时的准确提示：区分「本人没填接收邮箱」「管理员首次未配发件」与「管理员尚未配默认发件」
  showMailNotReady: function () {
    const d = this.data
    let title
    if (!String(d.notifyEmail || '').trim()) {
      title = '请先在上方设置并保存接收邮箱'
    } else if (d.isAdmin && (!String(d.mailUser || '').trim() || !d.hasMailPass)) {
      title = '请先展开发件邮箱配置'
    } else if (d.hasOwnSender || d.adminMailReady) {
      title = '请先在上方设置并保存接收邮箱'
    } else {
      title = '管理员尚未配置发件邮箱，可展开自行配置'
    }
    wx.showToast({ title: title, icon: 'none' })
    return false
  },

  // 邮件类监听的统一前置校验：接收邮箱 + 有效发件配置（自有或管理员默认）齐全
  requireMailConfigured: function () {
    if (!this.data.mailConfigured) return this.showMailNotReady()
    return true
  },

  onInput: function (e) {
    if (!this.requireLogin()) return
    const f = e.currentTarget.dataset.field
    this.setData({ [f]: e.detail.value })
  },

  save: function () {
    if (!this.requireLogin()) return
    const d = this.data
    if (!/^\S+@\S+\.\S+$/.test((d.notifyEmail || '').trim())) {
      wx.showToast({ title: '请输入正确的接收邮箱', icon: 'none' }); return
    }
    // 接收邮箱保存不影响发件配置：普通用户默认继承管理员发件，可在下方单独配置自有发件
    if (d.isAdmin) {
      if (!String(d.mailUser || '').trim()) {
        wx.showToast({ title: '请先展开发件邮箱配置', icon: 'none' }); return
      }
      if (!/^\S+@\S+\.\S+$/.test((d.mailUser || '').trim())) {
        wx.showToast({ title: '请输入正确的发件邮箱', icon: 'none' }); return
      }
      if (!d.mailPass && !d.hasMailPass) {
        wx.showToast({ title: '请输入发件邮箱授权码', icon: 'none' }); return
      }
    }
    const self = this
    const consentScene = d.isAdmin ? '邮箱通知与 SMTP 授权码保存' : '接收邮箱保存'
    app.requestPrivacyConsent(consentScene).then(function (ok) {
      if (ok) self._saveMail()
    })
  },

  _saveMail: function () {
    const self = this
    const d = this.data
    this.setData({ saving: true })
    const payload = { notifyEmail: d.notifyEmail.trim() }
    if (d.isAdmin) {
      payload.mailUser = d.mailUser.trim()
      payload.mailPass = d.mailPass
      payload.smtpHost = (d.smtpHost || 'smtp.qq.com').trim()
      payload.smtpPort = Number(d.smtpPort || 465)
    }
    api.saveMail(payload).then(function (r) {
      self.setData({
        saving: false,
        hasMailPass: !!(r && r.mailUser && r.hasMailPass !== false),
        mailConfigured: !!(r && r.mailUser),
        mailFromAdmin: !!(r && r.fromAdmin),
        hasOwnSender: !!(r && r.hasOwnSender),
        mailPass: ''
      })
      wx.showToast({ title: d.isAdmin ? '邮箱配置已保存' : '接收邮箱已保存', icon: 'success' })
      self._syncMail()
    }).catch(function (e) {
      self.setData({ saving: false })
      wx.showToast({ title: (e && (e.msg || e.message)) || '保存失败', icon: 'none' })
    })
  },

  // 静默刷新邮件状态（自有发件、管理员默认、生效发件人均以云端为准）
  _syncMail: function () {
    const self = this
    api.getMail().then(function (r) {
      if (!r) return
      self.setData({
        mailUser: r.mailUser || '',
        smtpHost: r.smtpHost || 'smtp.qq.com',
        smtpPort: String(r.smtpPort || 465),
        hasMailPass: !!r.hasMailPass,
        mailConfigured: !!(r.notifyEmail && r.mailUser && r.hasMailPass),
        hasOwnSender: !!r.hasOwnSender,
        mailFromAdmin: !!r.fromAdmin,
        adminMailReady: !!r.adminMailReady,
        ownMailUser: r.ownMailUser || '',
        savedOwnMailUser: r.ownMailUser || '',
        ownSmtpHost: r.ownSmtpHost || '',
        ownSmtpPort: r.ownSmtpPort ? String(r.ownSmtpPort) : '',
        hasOwnPass: !!r.hasOwnPass,
        ownMailPass: ''
      })
    }).catch(function () {})
  },

  // 普通用户保存/修改自有发件邮箱；留空授权码表示沿用已保存授权码
  saveOwnSender: function () {
    if (!this.requireLogin()) return
    if (this.data.isAdmin || this.data.senderSaving) return
    const d = this.data
    const own = String(d.ownMailUser || '').trim()
    if (!/^\S+@\S+\.\S+$/.test(own)) {
      wx.showToast({ title: '请输入正确的发件邮箱', icon: 'none' }); return
    }
    const passInput = String(d.ownMailPass || '').trim()
    const changed = !!d.savedOwnMailUser && own !== d.savedOwnMailUser
    // 授权码与发件邮箱绑定，换邮箱时必须重填，避免保存成功却发不出邮件
    if (!passInput && (!d.hasOwnPass || changed)) {
      wx.showToast({ title: changed ? '更换邮箱请重填授权码' : '请输入发件邮箱授权码', icon: 'none' }); return
    }
    const self = this
    this.setData({ senderSaving: true })
    app.requestPrivacyConsent('邮箱通知与 SMTP 授权码保存').then(function (ok) {
      if (!ok) { self.setData({ senderSaving: false }); return }
      api.saveMail({
        saveSenderOnly: true,
        mailUser: own,
        mailPass: passInput,
        smtpHost: (d.ownSmtpHost || 'smtp.qq.com').trim(),
        smtpPort: Number(d.ownSmtpPort || 465)
      }).then(function () {
        self.setData({ senderSaving: false })
        wx.showToast({ title: '发件邮箱已保存', icon: 'success' })
        self._syncMail()
      }).catch(function (e) {
        self.setData({ senderSaving: false })
        wx.showToast({ title: (e && (e.msg || e.message)) || '保存失败', icon: 'none' })
      })
    })
  },

  // 普通用户恢复使用管理员默认发件邮箱
  restoreDefaultSender: function () {
    if (!this.requireLogin()) return
    if (this.data.isAdmin || !this.data.hasOwnSender || this.data.restoringSender) return
    const self = this
    wx.showModal({
      title: '恢复管理员默认',
      content: '将清除你自己的发件邮箱配置，之后使用管理员默认发件；接收邮箱不变。',
      confirmText: '恢复默认',
      success: function (res) {
        if (!res.confirm) return
        self.setData({ restoringSender: true })
        api.saveMail({ clearOwnSender: true }).then(function () {
          self.setData({ restoringSender: false })
          wx.showToast({ title: '已恢复管理员默认发件', icon: 'success' })
          self._syncMail()
        }).catch(function (e) {
          self.setData({ restoringSender: false })
          wx.showToast({ title: (e && (e.msg || e.message)) || '恢复失败', icon: 'none' })
        })
      }
    })
  },

  testMail: function () {
    if (!this.requireLogin()) return
    if (this.data.mailTesting) return
    if (!this.data.mailConfigured) {
      this.showMailNotReady(); return
    }
    const self = this
    this.setData({ mailTesting: true })
    app.requestPrivacyConsent('发送测试邮件').then(function (ok) {
      if (!ok) { self.setData({ mailTesting: false }); return }
      wx.showLoading({ title: '发送中…', mask: true })
      api.sendTestMail().then(function () {
        self.setData({ mailTesting: false })
        wx.hideLoading(); wx.showToast({ title: '测试邮件已发送', icon: 'success' })
      }).catch(function (e) {
        self.setData({ mailTesting: false })
        wx.hideLoading(); wx.showToast({ title: mailErrorText(e), icon: 'none' })
      })
    })
  },

  // 定时任务合集监听：定时任务不单独发邮件，统一汇总成一封
  toggleNotifyScheduleBatch: function () {
    if (!this.requireLogin()) return
    if (this.data.scheduleBatchSwitching) return
    const self = this
    // 开启前要求接收邮箱 + 有效发件配置（自有或继承管理员）齐全，否则邮件发不出去
    if (!this.data.notifyOnScheduleBatch && !this.data.mailConfigured) {
      this.showMailNotReady(); return
    }
    const next = !this.data.notifyOnScheduleBatch
    this.setData({ scheduleBatchSwitching: true })
    api.setNotifyOnScheduleBatch(next).then(function () {
      self.setData({ scheduleBatchSwitching: false, notifyOnScheduleBatch: next })
      wx.showToast({ title: next ? '定时任务合集监听已开启' : '定时任务合集监听已关闭', icon: 'success' })
    }).catch(function (e) {
      self.setData({ scheduleBatchSwitching: false })
      wx.showToast({ title: (e && (e.msg || e.message)) || '设置失败', icon: 'none' })
    })
  },

  // ===== 四个定时任务开关（与控制台「定时任务」共用同一份配置）=====
  loadSchedule: function () {
    const self = this
    api.getSchedule().then(function (s) {
      if (!s) return
      const hour = s.hour != null ? s.hour : 8
      const minute = s.minute != null ? s.minute : 0
      const sh = s.shareHour != null ? s.shareHour : 9
      const sm = s.shareMinute != null ? s.shareMinute : 0
      const ph = s.partnerHour != null ? s.partnerHour : 10
      const pm = s.partnerMinute != null ? s.partnerMinute : 0
      const ch = s.commentHour != null ? s.commentHour : 11
      const cm = s.commentMinute != null ? s.commentMinute : 0
      const suph = s.supplementHour != null ? s.supplementHour : 12
      const supm = s.supplementMinute != null ? s.supplementMinute : 0
      const cph = s.couponHour != null ? s.couponHour : 13
      const cpm = s.couponMinute != null ? s.couponMinute : 0
      const enabledCount = [!!s.enabled, !!s.shareEnabled, !!s.partnerEnabled, !!s.commentEnabled, !!s.supplementEnabled, !!s.couponEnabled]
        .filter(Boolean).length
      self.setData({
        schedule: s,
        scheduleTime: pad2(hour) + ':' + pad2(minute),
        shareScheduleTime: pad2(sh) + ':' + pad2(sm),
        partnerScheduleTime: pad2(ph) + ':' + pad2(pm),
        commentScheduleTime: pad2(ch) + ':' + pad2(cm),
        supplementScheduleTime: pad2(suph) + ':' + pad2(supm),
        couponScheduleTime: pad2(cph) + ':' + pad2(cpm),
        enabledScheduleCount: enabledCount
      })
    }).catch(function (e) { util.softLoadFail(self, e, 'notice') })
  },

  // 构造完整定时任务配置（四个字段一起传，避免互相覆盖）
  _schedulePayload: function (patch) {
    const cur = this.data.schedule || {}
    return {
      enabled: patch.enabled != null ? patch.enabled : !!cur.enabled,
      hour: patch.hour != null ? patch.hour : (cur.hour != null ? cur.hour : 8),
      minute: patch.minute != null ? patch.minute : (cur.minute != null ? cur.minute : 0),
      shareEnabled: patch.shareEnabled != null ? patch.shareEnabled : !!cur.shareEnabled,
      shareHour: patch.shareHour != null ? patch.shareHour : (cur.shareHour != null ? cur.shareHour : 9),
      shareMinute: patch.shareMinute != null ? patch.shareMinute : (cur.shareMinute != null ? cur.shareMinute : 0),
      partnerEnabled: patch.partnerEnabled != null ? patch.partnerEnabled : !!cur.partnerEnabled,
      partnerHour: patch.partnerHour != null ? patch.partnerHour : (cur.partnerHour != null ? cur.partnerHour : 10),
      partnerMinute: patch.partnerMinute != null ? patch.partnerMinute : (cur.partnerMinute != null ? cur.partnerMinute : 0),
      commentEnabled: patch.commentEnabled != null ? patch.commentEnabled : !!cur.commentEnabled,
      commentHour: patch.commentHour != null ? patch.commentHour : (cur.commentHour != null ? cur.commentHour : 11),
      commentMinute: patch.commentMinute != null ? patch.commentMinute : (cur.commentMinute != null ? cur.commentMinute : 0),
      supplementEnabled: patch.supplementEnabled != null ? patch.supplementEnabled : !!cur.supplementEnabled,
      supplementHour: patch.supplementHour != null ? patch.supplementHour : (cur.supplementHour != null ? cur.supplementHour : 12),
      supplementMinute: patch.supplementMinute != null ? patch.supplementMinute : (cur.supplementMinute != null ? cur.supplementMinute : 0),
      couponEnabled: patch.couponEnabled != null ? patch.couponEnabled : !!cur.couponEnabled,
      couponHour: patch.couponHour != null ? patch.couponHour : (cur.couponHour != null ? cur.couponHour : 13),
      couponMinute: patch.couponMinute != null ? patch.couponMinute : (cur.couponMinute != null ? cur.couponMinute : 0)
    }
  },

  _saveSchedule: function (patch, toast, pickedKind) {
    if (!this.requireLogin()) return
    const self = this
    const payload = this._schedulePayload(patch)
    // 用户主动改时间时标记任务类型：云端允许选择默认整点（如签到 08:00）生效
    if (pickedKind) payload.pickedKind = pickedKind
    api.setSchedule(payload).then(function () {
      self.loadSchedule()
      wx.showToast({ title: toast, icon: 'success' })
    }).catch(function (e) {
      wx.showToast({ title: (e && (e.msg || e.message)) || '设置失败', icon: 'none' })
    })
  },

  onScheduleTimeChange: function (e) {
    const v = e.detail.value || '08:00'
    const p = v.split(':')
    const self = this
    this.setData({ scheduleTime: v })
    this._saveSchedule({ hour: Number(p[0]), minute: Number(p[1]) }, '签到时间已设为 ' + v, 'sign')
  },
  toggleSchedule: function () {
    const next = !this.data.schedule.enabled
    this._saveSchedule({ enabled: next }, next ? '定时签到已开启' : '定时签到已关闭')
  },
  onShareScheduleTimeChange: function (e) {
    const v = e.detail.value || '09:00'
    const p = v.split(':')
    this.setData({ shareScheduleTime: v })
    this._saveSchedule({ shareHour: Number(p[0]), shareMinute: Number(p[1]) }, '分享时间已设为 ' + v, 'share')
  },
  toggleShareSchedule: function () {
    const next = !this.data.schedule.shareEnabled
    this._saveSchedule({ shareEnabled: next }, next ? '定时分享已开启' : '定时分享已关闭')
  },
  onPartnerScheduleTimeChange: function (e) {
    const v = e.detail.value || '10:00'
    const p = v.split(':')
    this.setData({ partnerScheduleTime: v })
    this._saveSchedule({ partnerHour: Number(p[0]), partnerMinute: Number(p[1]) }, '打卡时间已设为 ' + v, 'partner')
  },
  togglePartnerSchedule: function () {
    const next = !this.data.schedule.partnerEnabled
    this._saveSchedule({ partnerEnabled: next }, next ? '定时打卡已开启' : '定时打卡已关闭')
  },
  onCommentScheduleTimeChange: function (e) {
    const v = e.detail.value || '11:00'
    const p = v.split(':')
    this.setData({ commentScheduleTime: v })
    this._saveSchedule({ commentHour: Number(p[0]), commentMinute: Number(p[1]) }, '评论时间已设为 ' + v, 'comment')
  },
  toggleCommentSchedule: function () {
    const next = !this.data.schedule.commentEnabled
    this._saveSchedule({ commentEnabled: next }, next ? '定时评论已开启' : '定时评论已关闭')
  },
  onSupplementScheduleTimeChange: function (e) {
    const v = e.detail.value || '12:00'
    const p = v.split(':')
    this.setData({ supplementScheduleTime: v })
    this._saveSchedule({ supplementHour: Number(p[0]), supplementMinute: Number(p[1]) }, '补签时间已设为 ' + v, 'supplement')
  },
  toggleSupplementSchedule: function () {
    const next = !this.data.schedule.supplementEnabled
    this._saveSchedule({ supplementEnabled: next }, next ? '定时补签已开启' : '定时补签已关闭')
  },
  onCouponScheduleTimeChange: function (e) {
    const v = e.detail.value || '13:00'
    const p = v.split(':')
    this.setData({ couponScheduleTime: v })
    this._saveSchedule({ couponHour: Number(p[0]), couponMinute: Number(p[1]) }, '领券时间已设为 ' + v, 'coupon')
  },
  toggleCouponSchedule: function () {
    const next = !this.data.schedule.couponEnabled
    this._saveSchedule({ couponEnabled: next }, next ? '定时领券已开启' : '定时领券已关闭')
  },

  // ===== 合集邮件内容开关（只决定汇总邮件是否包含该任务信息，不影响任务执行）=====
  toggleBatchInclude: function (e) {
    if (!this.requireLogin()) return
    const key = e.currentTarget.dataset.key
    if (['sign', 'share', 'partner', 'comment', 'supplement', 'coupon'].indexOf(key) < 0) return
    const self = this
    const cur = Object.assign({}, this.data.batchMailInclude)
    cur[key] = !cur[key]
    const count = [!!cur.sign, !!cur.share, !!cur.partner, !!cur.comment, !!cur.supplement, !!cur.coupon].filter(Boolean).length
    this.setData({ batchMailInclude: cur, batchMailIncludeCount: count })
    api.setBatchMailInclude(cur).then(function () {
      wx.showToast({ title: cur[key] ? '已加入汇总邮件' : '已从汇总邮件移除', icon: 'success' })
    }).catch(function (err) {
      // 回滚
      const back = Object.assign({}, self.data.batchMailInclude)
      back[key] = !back[key]
      const backCount = [!!back.sign, !!back.share, !!back.partner, !!back.comment, !!back.supplement, !!back.coupon].filter(Boolean).length
      self.setData({ batchMailInclude: back, batchMailIncludeCount: backCount })
      wx.showToast({ title: (err && (err.msg || err.message)) || '设置失败', icon: 'none' })
    })
  },

  // ===== 折叠交互（纯前端）=====
  toggleSenderFold: function () {
    this.setData({ senderExpanded: !this.data.senderExpanded })
  },
  toggleScheduleTasksFold: function () {
    this.setData({ scheduleTasksExpanded: !this.data.scheduleTasksExpanded })
  },

  quickLogin: function () { app.quickLogin('微信登录与身份识别') },
  goConsole: function () { wx.switchTab({ url: '/pages/index/index' }) },
  goMine: function () { wx.switchTab({ url: '/pages/mine/mine' }) },
  goConfig: function () { wx.switchTab({ url: '/pages/config/config' }) }
})
