// app.js — Ly-ZR助手
const ENV_ID = 'your-cloud-env-id'
const VERSION = '3.2.34'
const PRIVACY_CONSENT_KEY = 'lynk_privacy_consent_v1'
// 隐私声明版本：须与《使用声明与隐私说明》最近更新日期、云函数 PRIVACY_POLICY_VERSION 一致
const PRIVACY_POLICY_VERSION = '2026-12-24'

App({
  globalData: {
    openid: '',
    logged: false,
    version: VERSION,
    envId: ENV_ID,
    cloudReady: false,
    nickname: '微信用户',
    // 每次小程序进入前台递增，用于开屏动效每次都播放（切 Tab 不重播）
    splashToken: 0
  },

  onLaunch() {
    if (wx.cloud) {
      try {
        wx.cloud.init({ env: ENV_ID, traceUser: true })
        this.globalData.cloudReady = true
      } catch (e) {
        console.error('[app] wx.cloud.init 失败', e)
      }
    } else {
      console.warn('[app] 当前基础库不支持云开发')
    }
    // 恢复登录态：首次打开没有缓存所以未登录；登录成功后下次打开保持登录，不会掉线
    try {
      const cached = wx.getStorageSync('lynk_openid')
      if (cached) {
        this.globalData.openid = cached
        this.globalData.logged = true
      }
    } catch (e) {}
  },

  // 每次从后台回到前台（含冷启动）都递增一次，页面据此播放开屏动效
  onShow() {
    this.globalData.splashToken = (this.globalData.splashToken || 0) + 1
  },

  // 页面在 onShow 调用：同一 token 只播一次，切 Tab 不会重复播放
  playSplash(page) {
    if (!page || typeof page.setData !== 'function') return
    const token = this.globalData.splashToken || 0
    if (!token || page._splashToken === token) return
    page._splashToken = token
    page.setData({ splashShow: true })
    setTimeout(function () {
      if (page._splashToken === token) page.setData({ splashShow: false })
    }, 1000)
  },

  // 微信登录：wx.login -> 云函数拿 openid
  login() {
    const self = this
    return new Promise((resolve, reject) => {
      wx.login({
        success(res) {
          if (!res.code) {
            reject(new Error('wx.login 未返回 code'))
            return
          }
          wx.cloud.callFunction({
            name: 'lynkApi',
            data: { action: 'login', code: res.code }
          }).then(cres => {
            const r = cres.result || {}
            const payload = r.data || {}
            const openid = payload.openid || r.openid
            if (r.ok && openid) {
              self.globalData.openid = openid
              self.globalData.logged = true
              try { wx.setStorageSync('lynk_openid', openid) } catch (e) {}
              self.bindPrivacyConsent()
              self.notifyAuthChange()
              resolve(r)
            } else {
              reject(new Error(r.msg || '登录失败：云函数未返回 openid'))
            }
          }).catch(reject)
        },
        fail: reject
      })
    })
  },

  // 门禁页一键微信登录：复用隐私同意与登录结果提示
  quickLogin(scene) {
    const self = this
    const proceed = function () {
      self.login().then(function () {
        wx.showToast({ title: '微信登录成功', icon: 'success' })
      }).catch(function (e) {
        wx.showModal({ title: '登录失败', content: (e && (e.msg || e.message)) || '请确认云开发环境已部署 lynkApi 云函数', showCancel: false })
      })
    }
    if (this.hasPrivacyConsent()) { proceed(); return }
    this.requestPrivacyConsent(scene || '微信登录与身份识别').then(function (ok) { if (ok) proceed() })
  },

  // 登录态变更订阅：各页面 onLoad 注册，登录/退出时立即通知刷新
  _authListeners: [],
  onAuthChange: function (fn) {
    if (typeof fn === 'function' && this._authListeners.indexOf(fn) < 0) this._authListeners.push(fn)
  },
  offAuthChange: function (fn) {
    const i = this._authListeners.indexOf(fn)
    if (i >= 0) this._authListeners.splice(i, 1)
  },
  notifyAuthChange() {
    const logged = !!this.globalData.logged
    this._authListeners.slice().forEach(function (fn) {
      try { fn(logged) } catch (e) {}
    })
  },

  // 通用事件广播：凭据导入/登录后通知控制台等页面刷新（配置变更）
  _bus: {},
  on: function (name, fn) {
    if (!name || typeof fn !== 'function') return
    if (!this._bus[name]) this._bus[name] = []
    if (this._bus[name].indexOf(fn) < 0) this._bus[name].push(fn)
  },
  off: function (name, fn) {
    const list = this._bus[name]
    if (!list) return
    const i = list.indexOf(fn)
    if (i >= 0) list.splice(i, 1)
  },
  emit: function (name, data) {
    const list = (this._bus && this._bus[name]) || []
    list.slice().forEach(function (fn) { try { fn(data) } catch (e) {} })
  },

  // ===== 个人信息保护：敏感操作前单独征得同意 =====
  hasPrivacyConsent() {
    try {
      const c = wx.getStorageSync(PRIVACY_CONSENT_KEY)
      if (!c || c.agreed !== true) return false
      // 声明已更新时旧版本同意失效，需重新确认
      if (c.policyVersion !== PRIVACY_POLICY_VERSION) return false
      const oid = this.globalData.openid || ''
      // 已绑定身份的记录只对同一微信账号有效；未绑定记录只允许未登录时使用（登录成功后会绑定）
      if (c.openid) {
        if (!oid || c.openid !== oid) return false
      } else if (oid) {
        return false
      }
      return true
    } catch (e) { return false }
  },

  // 将同意记录绑定到当前微信登录用户，避免同设备切换微信账号时沿用
  bindPrivacyConsent() {
    try {
      const c = wx.getStorageSync(PRIVACY_CONSENT_KEY)
      const oid = this.globalData.openid || ''
      if (c && c.agreed === true && c.policyVersion === PRIVACY_POLICY_VERSION && oid && c.openid !== oid) {
        wx.setStorageSync(PRIVACY_CONSENT_KEY, Object.assign({}, c, { openid: oid, boundAt: Date.now() }))
      }
    } catch (e) {}
  },

  // 仅清除本机同意记录缓存；云端同意记录与个人信息在自助注销时由云函数一并删除
  withdrawPrivacyConsent() {
    try { wx.removeStorageSync(PRIVACY_CONSENT_KEY) } catch (e) {}
  },

  // 仅撤回同意（不注销账号）：删除云端同意存证并清除本机缓存；已保存的凭据/任务数据保留
  withdrawConsentOnly() {
    const self = this
    return new Promise(function (resolve) {
      if (!wx.cloud) { resolve(false); return }
      wx.cloud.callFunction({
        name: 'lynkApi',
        data: { action: 'withdrawPrivacyConsent', scene: 'mine' },
        success: function (res) {
          const r = res && res.result
          if (r && r.ok) {
            self.withdrawPrivacyConsent()
            resolve(true)
          } else {
            resolve(false)
          }
        },
        fail: function () { resolve(false) }
      })
    })
  },

  // 云端同意存证（按当前微信 OpenID 保存版本与同意时间）；成功返回云端同意记录，失败返回 null，不抛错
  syncPrivacyConsent(rec, scene) {
    return new Promise(function (resolve) {
      if (!rec || !wx.cloud) { resolve(null); return }
      wx.cloud.callFunction({
        name: 'lynkApi',
        data: {
          action: 'recordPrivacyConsent',
          consent: { policyVersion: rec.policyVersion, agreedAt: rec.agreedAt },
          scene: scene || ''
        },
        success: function (res) {
          const r = res && res.result
          resolve(r && r.ok ? r.data : null)
        },
        fail: function () { resolve(null) }
      })
    })
  },

  // 返回 Promise<boolean>：同意才继续；已同意则直接放行不重复弹窗
  requestPrivacyConsent(scene) {
    const self = this
    return new Promise(function (resolve) {
      if (self.hasPrivacyConsent()) { resolve(true); return }
      const oid = self.globalData.openid || ''
      wx.showModal({
        title: '个人信息保护提示',
        content: '为提供' + (scene || '本程序') + '功能，本程序需处理你的微信身份标识、领克账号凭据（访问令牌、刷新令牌、小程序登录 token 等敏感个人信息）、领克账号手机号（由你手动输入或从 HAR 导入）、设备标识、一次性绑定码及邮箱 SMTP 授权码，用于登录、电脑软件同步绑定、任务执行、日历与历史展示及邮件通知；不获取微信手机号、头像、昵称，不用于商业目的，存储于微信云开发环境并按微信身份隔离。电脑端同意仅作审计记录，不能替代你在小程序内的单独同意。你的同意记录（声明版本与同意时间）将与当前微信身份关联保存在云端，用于留存同意凭证。请确认你已阅读并同意《使用声明与隐私说明》，且仅对你本人的账号使用。',
        confirmText: '同意',
        cancelText: '不同意',
        success: function (res) {
          if (!res.confirm) {
            wx.showToast({ title: '不同意将无法使用该功能', icon: 'none' })
            resolve(false)
            return
          }
          const now = Date.now()
          const rec = {
            agreed: true, version: VERSION, policyVersion: PRIVACY_POLICY_VERSION,
            openid: oid, agreedAt: now
          }
          try { wx.setStorageSync(PRIVACY_CONSENT_KEY, rec) } catch (e) {}
          // 云端存证完成（或失败）后再继续；失败不阻断，后续敏感请求会携带同意参数由云端补写
          self.syncPrivacyConsent(rec, scene).then(function (serverRec) {
            if (serverRec) {
              try {
                const cur = wx.getStorageSync(PRIVACY_CONSENT_KEY)
                if (cur && cur.agreedAt === now) {
                  // 同意时间以云端服务器时间为准，避免手机系统时钟不准影响凭证一致性
                  wx.setStorageSync(PRIVACY_CONSENT_KEY, Object.assign({}, cur, {
                    agreedAt: serverRec.agreedAt || cur.agreedAt, syncedAt: Date.now()
                  }))
                }
              } catch (e2) {}
            }
            resolve(true)
          })
        },
        fail: function () { resolve(false) }
      })
    })
  },

  logout() {
    this.globalData.openid = ''
    this.globalData.logged = false
    try { wx.removeStorageSync('lynk_openid') } catch (e) {}
    // 退出登录清除本机同意记录缓存，重新登录需重新确认同意；云端同意记录保留至撤回/注销
    this.withdrawPrivacyConsent()
    this.notifyAuthChange()
  }
})
