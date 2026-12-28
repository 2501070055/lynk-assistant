// pages/mine/mine.js — 我的（微信登录 + 任务授权 + 自助注销 + 入口导航）
// 管理员授权管理迁到 pages/admin/admin，使用声明与隐私说明迁到 pages/declaration/declaration。
const app = getApp()
const api = require('../../utils/api.js')

// 激励视频广告位 ID：优先用管理员在云配置里填的；此处可作兜底（留空则由管理员在页面配置）
const FALLBACK_AD_UNIT_ID = ''

Page({
  data: {
    logged: false,
    splashShow: false,
    openidMask: '',
    version: '3.2.10',
    logging: false,

    // ===== 授权（普通用户）=====
    isAdmin: false,
    auth: null,
    authLoading: true,
    authStatusText: '',
    authHint: '',
    requestDays: 30,
    requestNote: '',
    submitting: false,
    authDetailExpanded: false,

    // ===== 弹窗 =====
    showRequest: false,
    showDeleteModal: false,
    deleteConfirmInput: '',
    deleting: false,

    // 是否已就个人信息处理给出同意（声明入口与独立声明页共用）
    consentGiven: false
  },

  toggleAuthDetail: function () {
    this.setData({ authDetailExpanded: !this.data.authDetailExpanded })
  },

  goAdmin: function () {
    wx.navigateTo({ url: '/pages/admin/admin' })
  },

  goDeclaration: function () {
    wx.navigateTo({ url: '/pages/declaration/declaration' })
  },

  onShow: function () {
    app.playSplash(this)
    if (typeof this.getTabBar === 'function' && this.getTabBar()) {
      this.getTabBar().setData({ active: 3 })
    }
    const self = this
    this.setData({
      logged: !!(app.globalData && app.globalData.logged),
      version: (app.globalData && app.globalData.version) || '3.2.10',
      openidMask: this.maskOpenid(app.globalData && app.globalData.openid),
      consentGiven: app.hasPrivacyConsent()
    })
    if (this.data.logged) {
      this.loadAuth()
      // 从独立声明页点击「撤回同意并删除数据」跳回本页时自动弹出注销确认框
      if (app.globalData && app.globalData.pendingDeleteModal) {
        app.globalData.pendingDeleteModal = false
        this.openDeleteModal({})
      }
    } else {
      this.setData({ auth: null, authLoading: false, isAdmin: false })
    }
  },

  maskOpenid: function (oid) {
    if (!oid) return ''
    return oid.slice(0, 6) + '****' + oid.slice(-4)
  },

  fmtTime: function (ts) {
    if (!ts) return ''
    const d = new Date(Number(ts))
    const p = function (n) { return n < 10 ? '0' + n : '' + n }
    return (d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes())
  },

  // ---------- 授权数据 ----------
  loadAuth: function () {
    const self = this
    this.setData({ authLoading: true })
    api.getMyAuth().then(function (r) {
      const isAdmin = !!(r && r.isAdmin)
      const auth = r || null
      if (auth && auth.expireAt) auth.expireAtText = self.fmtTime(auth.expireAt)
      self.setData({
        isAdmin: isAdmin,
        auth: auth,
        authLoading: false,
        authStatusText: isAdmin ? '无需授权' : (auth && auth.active ? (auth.onFreeTrial ? '免费试用中' : '已授权') : '已到期'),
        authHint: isAdmin ? '管理员账号可无限使用每日任务与定时任务' : (auth && auth.active
          ? (auth.onFreeTrial ? '免费试用期，到期后每日任务与定时任务将不可用，可申请授权或看广告' : '授权有效期内，可正常使用每日任务与定时任务')
          : '授权已到期，每日任务与定时任务均不可使用，申请授权或看广告后可继续')
      })
    }).catch(function (e) {
      self.setData({ authLoading: false })
      wx.showToast({ title: (e && e.msg) || '授权状态读取失败', icon: 'none' })
    })
  },

  // ---------- 普通用户：申请授权 ----------
  openRequest: function () {
    // 未配置领克账号不可申请授权，弹窗提示前往账号页
    if (this.data.auth && this.data.auth.configured === false) {
      wx.showModal({
        title: '需先配置领克账号',
        content: '请先在「账号」页面登录领克账号（短信验证码登录、导入 APP HAR 或小程序登录凭据）后，再申请授权。',
        showCancel: false
      })
      return
    }
    this.setData({ showRequest: true, requestDays: 30, requestNote: '' })
  },
  closeRequest: function () {
    this.setData({ showRequest: false })
  },
  pickDays: function (e) {
    this.setData({ requestDays: Number(e.currentTarget.dataset.days) || 30 })
  },
  onRequestNote: function (e) {
    this.setData({ requestNote: e.detail.value || '' })
  },
  submitRequest: function () {
    const self = this
    const days = this.data.requestDays
    if (!(days > 0)) return
    this.setData({ submitting: true })
    api.requestAuth(days / 30, this.data.requestNote).then(function () {
      self.setData({ submitting: false, showRequest: false })
      wx.showToast({ title: '已提交，等待管理员确认', icon: 'success', duration: 2500 })
      self.loadAuth()
    }).catch(function (e) {
      self.setData({ submitting: false })
      wx.showModal({ title: '申请失败', content: (e && e.msg) || '请稍后重试', showCancel: false })
    })
  },

  // ---------- 普通用户：看激励视频广告 +3 天（每天最多 5 次）----------
  watchAd: function () {
    const self = this
    if (!this.data.logged) { wx.showToast({ title: '请先微信登录', icon: 'none' }); return }
    // 当天已达上限则不加载广告，直接提示
    const auth = this.data.auth || {}
    if (auth.adRemainToday != null && auth.adRemainToday <= 0) {
      wx.showModal({ title: '今日已达上限', content: '每天最多看 ' + (auth.adDailyLimit || 5) + ' 次广告增加授权天数，明天再来吧。', showCancel: false })
      return
    }
    wx.showLoading({ title: '加载广告…' })
    api.getAdConfig().then(function (cfg) {
      wx.hideLoading()
      const unitId = (cfg && cfg.adUnitId) || FALLBACK_AD_UNIT_ID
      if (!unitId) {
        wx.showModal({
          title: '广告暂未开通',
          content: '管理员尚未配置激励视频广告位 ID，请联系管理员，或使用「申请授权」。',
          showCancel: false
        })
        return
      }
      if (!wx.createRewardedVideoAd) {
        wx.showModal({ title: '版本过低', content: '当前微信版本不支持激励视频广告，请升级微信后重试。', showCancel: false })
        return
      }
      // 创建一次并复用；onClose 只注册一次，回调通过实例变量传递
      if (!self._rewardAd || self._rewardAdUnitId !== unitId) {
        try { self._rewardAd = wx.createRewardedVideoAd({ adUnitId: unitId }) }
        catch (e) {
          wx.showModal({ title: '广告初始化失败', content: (e && e.errMsg) || '请稍后重试', showCancel: false })
          return
        }
        self._rewardAdUnitId = unitId
        self._rewardAd.onClose(function (res) {
          const cb = self._adCloseHandler
          self._adCloseHandler = null
          if (cb) cb(res)
        })
        self._rewardAd.onError(function (err) {
          console.error('[rewarded ad]', err)
          wx.hideLoading()
          wx.showToast({ title: '广告加载失败，请稍后重试', icon: 'none' })
        })
      }
      self._adCloseHandler = function (res) {
        // 完整看完（isEnded）才到账；中途关闭不计入
        if (!res || !res.isEnded) {
          wx.showToast({ title: '广告未看完，未增加天数', icon: 'none' })
          return
        }
        wx.showLoading({ title: '到账中…' })
        api.watchAdReward().then(function (r) {
          wx.hideLoading()
          const days = (r && r.rewardedDays) || 3
          const remain = r && r.adRemainToday != null ? r.adRemainToday : null
          wx.showToast({ title: '授权 +' + days + ' 天' + (remain != null && remain <= 0 ? '（今日已满）' : ''), icon: 'success', duration: 2000 })
          self.loadAuth()
        }).catch(function (e) {
          wx.hideLoading()
          wx.showModal({ title: '领取失败', content: (e && e.msg) || '请稍后重试', showCancel: false })
        })
      }
      self._rewardAd.load().then(function () { return self._rewardAd.show() })
        .catch(function () { return self._rewardAd.show() })
        .catch(function () {
          self._adCloseHandler = null
          wx.showToast({ title: '广告加载失败，请稍后重试', icon: 'none' })
        })
    }).catch(function () {
      wx.hideLoading()
      wx.showToast({ title: '广告配置读取失败', icon: 'none' })
    })
  },

  // ---------- 自助注销：立即删除（不保留 7 天，需输入确认文案） ----------
  openDeleteModal: function () {
    this.setData({
      showDeleteModal: true,
      deleteConfirmInput: '',
      deleting: false
    })
  },
  closeDeleteModal: function () {
    if (this.data.deleting) return
    this.setData({ showDeleteModal: false, deleteConfirmInput: '' })
  },
  onDeleteConfirmInput: function (e) {
    this.setData({ deleteConfirmInput: e.detail.value || '' })
  },
  submitDelete: function () {
    const self = this
    if (this.data.deleteConfirmInput !== '确认立即删除') {
      wx.showToast({ title: '请输入「确认立即删除」', icon: 'none' })
      return
    }
    this.setData({ deleting: true })
    api.selfDeleteAccount('', this.data.deleteConfirmInput).then(function () {
      self.setData({
        deleting: false, showDeleteModal: false, deleteConfirmInput: ''
      })
      wx.showToast({ title: '已立即注销并清除数据', icon: 'success', duration: 2500 })
      app.withdrawPrivacyConsent()
      app.logout()
      self.setData({
        logged: false, openidMask: '', auth: null, isAdmin: false, consentGiven: false
      })
    }).catch(function (e) {
      self.setData({ deleting: false })
      wx.showModal({ title: '注销失败', content: (e && e.msg) || '请稍后重试', showCancel: false })
    })
  },

  // ---------- 微信登录 ----------
  login: function () {
    const self = this
    const proceed = function () {
      self.setData({ logging: true })
      app.login().then(function () {
        self.setData({
          logging: false,
          logged: true,
          consentGiven: app.hasPrivacyConsent(),
          openidMask: self.maskOpenid(app.globalData.openid)
        })
        wx.showToast({ title: '微信登录成功', icon: 'success' })
        self.loadAuth()
      }).catch(function (e) {
        self.setData({ logging: false })
        wx.showModal({
          title: '登录失败',
          content: (e && (e.msg || e.message)) || '请确认云开发环境已部署 lynkApi 云函数',
          showCancel: false
        })
      })
    }
    if (app.hasPrivacyConsent()) { proceed(); return }
    app.requestPrivacyConsent('微信登录与身份识别').then(function (ok) {
      if (ok) proceed()
    })
  },

  logout: function () {
    const self = this
    wx.showModal({
      title: '退出登录',
      content: '退出后将无法配置数据与查看任务，确认退出？',
      success: function (r) {
        if (!r.confirm) return
        app.logout()
        self.setData({ logged: false, openidMask: '', auth: null, isAdmin: false })
        wx.showToast({ title: '已退出登录', icon: 'success' })
      }
    })
  }
})
