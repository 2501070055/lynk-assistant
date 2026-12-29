// pages/bind/bind.js — 电脑软件同步绑定
// 电脑端生成一次性绑定码 -> 小程序输入绑定码并同意隐私 -> 电脑端上传脱敏凭据 -> 按 OpenID 落库。
const api = require('../../utils/api.js')
const app = getApp()

// 北京时间 YYYY-MM-DD HH:mm
function fmtTime(ts) {
  if (!ts) return '-'
  const d = new Date(Number(ts) + 8 * 3600000)
  const p = function (n) { return n < 10 ? '0' + n : '' + n }
  return d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate()) + ' ' + p(d.getUTCHours()) + ':' + p(d.getUTCMinutes())
}

Page({
  data: {
    splashShow: false,
    logged: false,
    code: '',
    replaceExisting: false,
    submitting: false,
    unbinding: false,
    bindStatus: { bound: false }
  },

  onLoad: function () {
    const self = this
    this._authCb = function () { self.onShow() }
    app.onAuthChange(this._authCb)
    // 账号页导入凭据/短信登录，或设备绑定状态变化时，即使停在本页也立即刷新
    this._busCb = function (evt) {
      if (!(app.globalData && app.globalData.logged)) return
      if (evt && evt.from === 'bind') return // 本页刚完成绑定/解绑并已刷新，避免重复查询覆盖新状态
      self.refreshBindStatus().then(function (r) {
        if (r && r.bound) {
          self._waitBound = false
          self.stopStatusPolling()
        } else if (self._waitBound && Date.now() < self._pollDeadline) {
          self.startStatusPolling()
        }
      })
    }
    app.on('configChanged', this._busCb)
    app.on('bindChanged', this._busCb)
    this._pollTimer = null
    this._waitBound = false
    this._pollDeadline = 0
  },

  onHide: function () { this.stopStatusPolling() },

  onUnload: function () {
    this.stopStatusPolling()
    if (this._authCb) app.offAuthChange(this._authCb)
    if (this._busCb) { app.off('configChanged', this._busCb); app.off('bindChanged', this._busCb) }
  },

  onShow: function () {
    const self = this
    app.playSplash(this)
    const logged = !!(app.globalData && app.globalData.logged)
    this.setData({ logged: logged })
    if (!logged) {
      this.stopStatusPolling()
      this.setData({ bindStatus: { bound: false } })
      return
    }
    this.refreshBindStatus().then(function (r) {
      if (r && r.bound) {
        self._waitBound = false
        self.stopStatusPolling()
      } else if (self._waitBound && Date.now() < self._pollDeadline) {
        // 已确认绑定码、仍在等待电脑上传凭据：回到本页也继续轮询
        self.startStatusPolling()
      }
    })
  },

  // 读取当前绑定状态；返回 Promise<object>
  refreshBindStatus: function () {
    const self = this
    if (!(app.globalData && app.globalData.logged)) {
      this.setData({ bindStatus: { bound: false } })
      return Promise.resolve({ bound: false })
    }
    return api.getBindStatus().then(function (r) {
      if (r && r.boundAt) r.boundAtText = fmtTime(r.boundAt)
      self.setData({ bindStatus: r || { bound: false } })
      return r || { bound: false }
    }).catch(function () { return null })
  },

  // 确认绑定码后轮询绑定状态，电脑上传凭据成功即刷新页面，无需切换页面
  startStatusPolling: function () {
    const self = this
    this.stopStatusPolling()
    if (!this._waitBound || Date.now() >= this._pollDeadline) return
    this._pollTimer = setInterval(function () {
      if (!self._waitBound || Date.now() >= self._pollDeadline) { self.stopStatusPolling(); return }
      self.refreshBindStatus().then(function (r) {
        if (r && r.bound) {
          self._waitBound = false
          self.stopStatusPolling()
          app.emit('bindChanged', { from: 'bind' })
          wx.showToast({ title: '电脑凭据已上传，绑定成功', icon: 'success' })
        }
      })
    }, 3000)
  },

  stopStatusPolling: function () {
    if (this._pollTimer) { clearInterval(this._pollTimer); this._pollTimer = null }
  },

  onCode: function (e) {
    const v = String(e.detail.value || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8)
    this.setData({ code: v })
  },

  toggleReplace: function () {
    this.setData({ replaceExisting: !this.data.replaceExisting })
  },

  // 先完成小程序内隐私同意，再确认绑定码
  submit: function () {
    const self = this
    const code = (this.data.code || '').trim()
    if (code.length !== 8) {
      wx.showToast({ title: '请输入 8 位绑定码', icon: 'none' })
      return
    }
    app.requestPrivacyConsent('电脑设备同步绑定').then(function (agreed) {
      if (!agreed) return
      self.setData({ submitting: true })
      wx.showLoading({ title: '确认中…' })
      return api.claimBindCode(code, self.data.replaceExisting).then(function (r) {
        wx.hideLoading()
        // 「允许替换」仅对本次确认生效，确认后复位，避免下次绑定自动沿用
        self.setData({ submitting: false, code: '', replaceExisting: false })
        wx.showModal({
          title: '绑定码已确认',
          content: '已关联设备：' + (r.deviceName || '电脑软件') + '。请回到电脑软件完成凭据上传，上传成功后本页会自动显示已绑定。',
          showCancel: false
        })
        // 进入等待电脑上传凭据状态，5 分钟内每 3 秒自动刷新绑定状态
        self._waitBound = true
        self._pollDeadline = Date.now() + 5 * 60 * 1000
        self.refreshBindStatus().then(function (st) {
          if (st && st.bound) {
            self._waitBound = false
            self.stopStatusPolling()
          } else {
            self.startStatusPolling()
          }
        })
      }).catch(function (e) {
        wx.hideLoading()
        self.setData({ submitting: false })
        wx.showModal({ title: '确认失败', content: (e && e.msg) || '绑定码无效或已过期', showCancel: false })
        self.onShow()
      })
    })
  },

  unbind: function () {
    const self = this
    wx.showModal({
      title: '解除设备绑定',
      content: '解绑后将释放领克账号唯一占用，电脑软件不能再向本微信账号推送凭据；已保存的领克凭据与定时任务不受影响。确认解绑吗？',
      confirmText: '确认解绑',
      cancelText: '取消',
      success: function (res) {
        if (!res || !res.confirm) return
        self.setData({ unbinding: true })
        wx.showLoading({ title: '解绑中…' })
        api.unbindDevice().then(function () {
          wx.hideLoading()
          self.setData({ unbinding: false, replaceExisting: false })
          self._waitBound = false
          self.stopStatusPolling()
          app.emit('bindChanged', { from: 'bind' })
          wx.showToast({ title: '已解绑', icon: 'success' })
          self.onShow()
        }).catch(function (e) {
          wx.hideLoading()
          self.setData({ unbinding: false })
          wx.showToast({ title: (e && e.msg) || '解绑失败', icon: 'none' })
        })
      }
    })
  },

  quickLogin: function () { app.quickLogin('微信登录与身份识别') },
  goConsole: function () { wx.switchTab({ url: '/pages/index/index' }) },
  goMine: function () { wx.switchTab({ url: '/pages/mine/mine' }) },
  goConfig: function () { wx.switchTab({ url: '/pages/config/config' }) }
})
