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
    version: '3.2.41',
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
      version: (app.globalData && app.globalData.version) || '3.2.41',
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
    const d = new Date(Number(ts) + 8 * 3600000)
    const p = function (n) { return n < 10 ? '0' + n : '' + n }
    return (d.getUTCMonth() + 1) + '-' + p(d.getUTCDate()) + ' ' + p(d.getUTCHours()) + ':' + p(d.getUTCMinutes())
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
          ? (auth.onFreeTrial ? '免费试用中，到期后可申请授权或看广告' : '授权有效期内，可正常使用')
          : '已到期，申请授权或看广告后继续')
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

  // 广告异常诊断上报：只记录固定字段到管理员错误看板，30 秒内同类只报一次，
  // 上报失败完全静默，绝不影响用户看到的提示与领取流程。
  _reportAdIssue: function (kind, err) {
    const self = this
    const now = Date.now()
    if (!this._adReportAt) this._adReportAt = {}
    if (now - (this._adReportAt[kind] || 0) < 30000) return
    this._adReportAt[kind] = now
    try {
      api.reportClientError({
        scene: 'rewardedAd',
        kind: kind,
        errCode: err && err.errCode != null ? err.errCode : '',
        errMsg: err && err.errMsg ? String(err.errMsg).slice(0, 180) : '',
        adUnitId: self._rewardAdUnitId || ''
      }).catch(function () {})
    } catch (e) {}
  },

  // 广告加载失败可能同时触发 onError 与 load/show 的 catch，1.5 秒内同类提示只弹一次
  _adFailToast: function (title) {
    const now = Date.now()
    if (this._adLastToastTitle === title && now - (this._adLastToastAt || 0) < 1500) return
    this._adLastToastTitle = title
    this._adLastToastAt = now
    wx.showToast({ title: title, icon: 'none' })
  },

  // 离开页面时收尾：递增页面会话号并释放广告实例，使在途回调全部失效；
  // 回到页面后重新创建实例、重新注册 onClose/onError，隐藏全局 loading 并清空回调与执行锁
  onHide: function () {
    this._adSession = (this._adSession || 0) + 1
    this._adRunning = false
    this._adCloseHandler = null
    this._rewardAd = null
    this._rewardAdUnitId = ''
    wx.hideLoading()
  },

  // ---------- 普通用户：看激励视频广告 +3 天（每天最多 5 次）----------
  watchAd: function () {
    const self = this
    // 防连点：加载/播放/到账全程只允许一个广告流程
    if (this._adRunning) return
    if (!this.data.logged) { wx.showToast({ title: '请先微信登录', icon: 'none' }); return }
    if (this.data.authLoading) {
      wx.showToast({ title: '授权信息读取中，请稍后再试', icon: 'none' })
      return
    }
    const auth = this.data.auth || {}
    if (!auth || auth.adRemainToday == null) {
      this.loadAuth()
      wx.showToast({ title: '授权信息读取中，请稍后再试', icon: 'none' })
      return
    }
    // 当天已达上限则不加载广告，直接提示
    if (auth.adRemainToday <= 0) {
      wx.showModal({ title: '今日已达上限', content: '每天最多看 ' + (auth.adDailyLimit || 5) + ' 次广告增加授权天数，明天再来吧。', showCancel: false })
      return
    }
    // 页面会话号只在 onHide 变化；实例级 onClose/onError 捕获它，跨多次看广告仍有效
    const session = this._adSession || 0
    // 流程号每次点击递增，隔离单次广告的异步回调与错误标记
    const flow = (this._adFlow || 0) + 1
    this._adFlow = flow
    const alive = function () { return self._adSession === session }
    const current = function () { return alive() && self._adFlow === flow }
    const finish = function () {
      if (!current()) return
      self._adRunning = false
      self._adCloseHandler = null
      wx.hideLoading()
    }
    this._adRunning = true
    wx.showLoading({ title: '加载广告…' })
    api.getAdConfig().then(function (cfg) {
      if (!current()) return
      wx.hideLoading()
      const unitId = (cfg && cfg.adUnitId) || FALLBACK_AD_UNIT_ID
      if (!unitId) {
        finish()
        wx.showModal({
          title: '广告暂未开通',
          content: '管理员尚未配置激励视频广告位 ID，请联系管理员，或使用「申请授权」。',
          showCancel: false
        })
        return
      }
      if (!wx.createRewardedVideoAd) {
        finish()
        wx.showModal({ title: '版本过低', content: '当前微信版本不支持激励视频广告，请升级微信后重试。', showCancel: false })
        return
      }
      // 同一会话内创建一次并复用；onClose 只注册一次，回调通过实例变量传递
      if (!self._rewardAd || self._rewardAdUnitId !== unitId) {
        try { self._rewardAd = wx.createRewardedVideoAd({ adUnitId: unitId }) }
        catch (e) {
          finish()
          self._reportAdIssue('init_fail', e)
          wx.showModal({ title: '广告初始化失败', content: (e && e.errMsg) || '请稍后重试', showCancel: false })
          return
        }
        self._rewardAdUnitId = unitId
        self._rewardAd.onClose(function (res) {
          if (!alive()) return
          const cb = self._adCloseHandler
          if (cb) cb(res)
          else finish()
        })
        self._rewardAd.onError(function (err) {
          console.error('[rewarded ad]', err)
          if (!alive()) return
          self._reportAdIssue('load_error', err)
          // 标记当前流程出错并释放锁，阻止该流程后续 show 兜底；
          // 保留 _adCloseHandler，若广告仍成功展示，用户完整看完后照样能走领取
          self._adErrorFlow = self._adFlow
          self._adRunning = false
          wx.hideLoading()
          self._adFailToast('广告加载失败，请稍后重试')
        })
      }
      self._adCloseHandler = function (res) {
        if (!current()) return
        self._adCloseHandler = null
        // 完整看完（isEnded）才到账；中途关闭属正常操作，不计入也不污染错误看板
        if (!res || !res.isEnded) {
          finish()
          wx.showToast({ title: '需完整观看广告才增加天数', icon: 'none', duration: 2500 })
          return
        }
        wx.showLoading({ title: '到账中…' })
        api.watchAdReward().then(function (r) {
          if (!current()) return
          finish()
          const days = (r && r.rewardedDays) || 3
          const remain = r && r.adRemainToday != null ? r.adRemainToday : null
          wx.showToast({ title: '授权 +' + days + ' 天' + (remain != null && remain <= 0 ? '（今日已满）' : ''), icon: 'success', duration: 2000 })
          self.loadAuth()
        }).catch(function (e) {
          if (!current()) return
          finish()
          wx.showModal({ title: '领取失败', content: (e && e.msg) || '请稍后重试', showCancel: false })
        })
      }
      self._rewardAd.load().then(function () {
        if (!current() || self._adErrorFlow === flow) return
        return self._rewardAd.show()
      }).catch(function () {
        if (!current() || self._adErrorFlow === flow) return
        return self._rewardAd.show()
      }).catch(function (err) {
        if (!current() || self._adErrorFlow === flow) return
        finish()
        self._reportAdIssue('load_fail', err)
        self._adFailToast('广告加载失败，请稍后重试')
      })
    }).catch(function (err) {
      if (!current()) return
      finish()
      self._reportAdIssue('config_fail', err)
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
