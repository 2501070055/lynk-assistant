// pages/history/history.js — 任务历史（签到 / 补签 / 领券 / 分享 / 打卡 / 评论）
// 数据来自云函数 getHistory；展示由 components/history-panel 渲染，分类展开状态保存在页面内。
const api = require('../../utils/api.js')
const fmt = require('../../utils/dashboard-format.js')
const app = getApp()

Page({
  data: {
    logged: false,
    loading: false,
    error: '',
    sections: []
  },

  onLoad: function () {
    const self = this
    this._raw = {}
    this._expanded = {} // 任务历史默认全部折叠，用户点击分类标题再展开
    this._authCb = function () { self.onShow() }
    app.onAuthChange(this._authCb)
  },

  onUnload: function () {
    if (this._authCb) app.offAuthChange(this._authCb)
  },

  onShow: function () {
    const logged = !!(app.globalData && app.globalData.logged)
    this.setData({ logged: logged })
    if (logged) this.loadHistory()
    else this.setData({ sections: [], loading: false, error: '' })
  },

  onPullDownRefresh: function () {
    if (!(app.globalData && app.globalData.logged)) { wx.stopPullDownRefresh(); return }
    this.loadHistory(true, function () { wx.stopPullDownRefresh() })
  },

  loadHistory: function (force, cb) {
    const self = this
    const done = function () { if (typeof cb === 'function') cb() }
    if (!(app.globalData && app.globalData.logged)) { done(); return }
    if (force || !this.data.sections.length) this.setData({ loading: true, error: '' })
    api.getHistory(30).then(function (r) {
      self._raw = r || {}
      self.setData({
        loading: false,
        error: '',
        sections: fmt.buildHistorySections(self._raw, self._expanded)
      })
      done()
    }).catch(function (e) {
      self.setData({
        loading: false,
        error: (e && (e.msg || e.message)) || '历史记录读取失败'
      })
      done()
    })
  },

  reload: function () { this.loadHistory(true) },

  // 分类折叠切换（history-panel 的 toggle 事件：detail = { kind }）
  onToggle: function (e) {
    const kind = (e && e.detail && e.detail.kind) || ''
    if (!kind) return
    const exp = Object.assign({}, this._expanded)
    exp[kind] = !exp[kind]
    this._expanded = exp
    this.setData({ sections: fmt.buildHistorySections(this._raw, exp) })
  },

  quickLogin: function () { app.quickLogin('微信登录与身份识别') },
  goConsole: function () { wx.switchTab({ url: '/pages/index/index' }) },
  goHome: function () {
    wx.switchTab({ url: '/pages/index/index' })
  }
})
