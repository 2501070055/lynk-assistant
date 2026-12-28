// pages/admin/admin.js — 管理员：授权管理（从「我的」页迁出，仅管理员可进入）
// 用户列表 / 授权记录 / 凭据统计 / 广告位配置 / 授权操作与按用户注销。
const app = getApp()
const api = require('../../utils/api.js')
const util = require('../../utils/util.js')

Page({
  data: {
    ready: false,
    denied: false,
    adminTab: 'users',
    authUsers: [],
    pageUsers: [],
    authTotal: 0,
    authPage: 1,
    authPages: 1,
    authPageSize: 10,
    expandedUids: {},
    authSearch: '',
    authLogs: [],
    pageLogs: [],
    logTotal: 0,
    logPage: 1,
    logPages: 1,
    logPageSize: 10,
    logCategory: 'request',
    adminLoading: false,
    credStats: { total: 0, valid: 0, invalid: 0 },
    board: null,
    boardTimeText: '',
    boardTaskRows: [],
    mailPage: 1,
    mailPages: 1,
    mailPageSize: 8,
    pageMailRows: [],
    adUnitId: '',
    adUnitInput: '',
    savingAdUnit: false,
    // 天数弹窗
    showDayModal: false,
    dayTarget: '',
    dayTargetLabel: '',
    dayKind: '',
    dayInput: '',
    daySaving: false,
    // 按用户注销弹窗
    showDeleteModal: false,
    deleteTarget: '',
    deleteTargetLabel: '',
    deleteConfirmInput: '',
    deleting: false
  },

  onShow: function () {
    if (!(app.globalData && app.globalData.logged)) {
      this.setData({ ready: true, denied: true })
      return
    }
    this.checkAdmin()
  },

  checkAdmin: function () {
    const self = this
    api.getMyAuth().then(function (r) {
      if (!(r && r.isAdmin)) {
        self.setData({ ready: true, denied: true })
        return
      }
      self.setData({ ready: true, denied: false })
      self.loadAdminData()
      self.startBoardPolling()
    }).catch(function (e) {
      self.setData({ ready: true, denied: true })
      wx.showToast({ title: (e && e.msg) || '权限校验失败', icon: 'none' })
    })
  },

  fmtTime: function (ts) {
    if (!ts) return ''
    const d = new Date(Number(ts))
    const p = function (n) { return n < 10 ? '0' + n : '' + n }
    return (d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes())
  },

  fmtClock: function (ts) {
    if (!ts) return ''
    const d = new Date(Number(ts) + 8 * 3600000)
    const p = function (n) { return n < 10 ? '0' + n : '' + n }
    return p(d.getUTCHours()) + ':' + p(d.getUTCMinutes()) + ':' + p(d.getUTCSeconds())
  },

  fmtMailDayTime: function (ts, day, days) {
    if (!ts) return ''
    const d = new Date(Number(ts) + 8 * 3600000)
    const p = function (n) { return n < 10 ? '0' + n : '' + n }
    const hm = p(d.getUTCHours()) + ':' + p(d.getUTCMinutes())
    const list = days || []
    if (day && list[0] === day) return '昨天 ' + hm
    if (day && list[1] === day) return '今天 ' + hm
    return (d.getUTCMonth() + 1) + '-' + p(d.getUTCDate()) + ' ' + hm
  },

  // ---------- 管理员数据 ----------
  loadAdminData: function () {
    this.loadAdminUsers()
    this.loadAdminLogs()
    this.loadCredentialStats()
    this.loadAdConfig()
    return this.loadTaskBoard()
  },
  refreshAdminData: function () {
    if (this.data.adminLoading) return
    this.loadAdminData()
  },
  onPullDownRefresh: function () {
    const self = this
    if (!(app.globalData && app.globalData.logged) || this.data.denied) {
      wx.stopPullDownRefresh()
      return
    }
    this.loadAdminData().then(function () { wx.stopPullDownRefresh() },
      function () { wx.stopPullDownRefresh() })
  },
  onHide: function () { this.stopBoardPolling() },
  onUnload: function () { this.stopBoardPolling() },
  startBoardPolling: function () {
    this.stopBoardPolling()
    const self = this
    this._boardTimer = setInterval(function () {
      if (!(app.globalData && app.globalData.logged)) return
      self.loadTaskBoard(true)
    }, 20000)
  },
  stopBoardPolling: function () {
    if (this._boardTimer) { clearInterval(this._boardTimer); this._boardTimer = null }
  },
  loadTaskBoard: function (silent) {
    const self = this
    return api.adminTaskBoard().then(function (r) {
      if (!r) return
      const auto = (r.tasks && r.tasks.auto) || {}
      const any = (r.tasks && r.tasks.any) || {}
      const rows = [
        ['sign', '定时签到'], ['share', '文章分享'], ['partner', '领地打卡'],
        ['comment', '文章评论'], ['supplement', '一键补签'], ['coupon', '领券中心']
      ].map(function (x) {
        return { key: x[0], label: x[1], auto: Number(auto[x[0]]) || 0, any: Number(any[x[0]]) || 0 }
      })
      const mail = Object.assign({}, r.mail || {})
      const days = mail.recentDays || []
      mail.recent = (mail.recent || []).map(function (m) {
        return Object.assign({}, m, {
          atText: self.fmtTime(m.at),
          dayText: self.fmtMailDayTime(m.at, m.day, days),
          hasLive: m.liveOk != null
        })
      })
      const board = Object.assign({}, r, { mail: mail })
      self.setData({ board: board, boardTaskRows: rows, boardTimeText: self.fmtClock(board.updatedAt) })
      self.applyMailPage()
    }).catch(function (e) { if (!silent) util.softLoadFail(self, e, 'mine') })
  },
  applyMailPage: function () {
    const all = (this.data.board && this.data.board.mail && this.data.board.mail.recent) || []
    const size = this.data.mailPageSize || 8
    const pages = Math.max(1, Math.ceil(all.length / size))
    const page = Math.min(Math.max(1, this.data.mailPage), pages)
    const pageMailRows = all.slice((page - 1) * size, page * size)
    this.setData({ mailPage: page, mailPages: pages, pageMailRows: pageMailRows })
  },
  prevMailPage: function () {
    if (this.data.mailPage <= 1) return
    this.setData({ mailPage: this.data.mailPage - 1 })
    this.applyMailPage()
  },
  nextMailPage: function () {
    if (this.data.mailPage >= this.data.mailPages) return
    this.setData({ mailPage: this.data.mailPage + 1 })
    this.applyMailPage()
  },
  loadCredentialStats: function () {
    const self = this
    api.adminCredentialStats().then(function (r) {
      if (!r) return
      self.setData({ credStats: {
        total: Number(r.total) || 0,
        valid: Number(r.valid) || 0,
        invalid: Number(r.invalid) || 0
      } })
    }).catch(function (e) { util.softLoadFail(self, e, 'mine') })
  },
  switchAdminTab: function (e) {
    this.setData({ adminTab: e.currentTarget.dataset.tab })
  },
  copyNote: function (e) {
    const note = (e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.note) || ''
    if (!note) { wx.showToast({ title: '暂无备注', icon: 'none' }); return }
    wx.setClipboardData({
      data: note,
      success: function () { wx.showToast({ title: '备注已复制', icon: 'success' }) }
    })
  },
  loadAdminUsers: function () {
    const self = this
    this.setData({ adminLoading: true })
    api.adminListAuth(this.data.authSearch).then(function (r) {
      const users = (r && r.users) || []
      users.forEach(function (u) {
        u.statusText = u.active ? (u.onFreeTrial ? '免费试用' : '已授权') : '已到期'
        u.freeUntilText = u.freeUntil ? self.fmtTime(u.freeUntil) : ''
        u.requestText = u.requestDays > 0 ? ('请求授权 ' + u.requestDays + ' 天') : ''
      })
      self.setData({ authUsers: users, authTotal: (r && r.total) || users.length, adminLoading: false })
      self.applyAuthPage()
    }).catch(function (e) {
      self.setData({ adminLoading: false })
      wx.showToast({ title: (e && e.msg) || '用户列表读取失败', icon: 'none' })
    })
  },
  loadAdminLogs: function () {
    const self = this
    api.adminAuthLogs(this.data.authSearch).then(function (r) {
      const logs = (r && r.logs) || []
      logs.forEach(function (l) {
        l.timeText = self.fmtTime(l.createdAt)
        l.category = l.category || (l.type === 'request' ? 'request' : 'system')
        if (l.category === 'request') {
          if (!l.copyNote) {
            const idx = String(l.note || '').indexOf('备注：')
            l.copyNote = idx >= 0 ? String(l.note).slice(idx + 3) : ''
          }
        } else {
          // 系统分配授权（含广告）不提供复制
          l.copyNote = ''
        }
      })
      self.setData({ authLogs: logs })
      self.applyLogPage()
    }).catch(function (e) { util.softLoadFail(self, e, 'mine') })
  },

  // ---------- 搜索 / 分页 / 折叠 ----------
  onAuthSearchInput: function (e) {
    const self = this
    const v = (e.detail.value || '').replace(/\D/g, '').slice(-4)
    this.setData({ authSearch: v, authPage: 1, logPage: 1 })
    if (this._searchTimer) clearTimeout(this._searchTimer)
    this._searchTimer = setTimeout(function () {
      self.loadAdminUsers()
      self.loadAdminLogs()
    }, 350)
  },
  clearAuthSearch: function () {
    const self = this
    this.setData({ authSearch: '', authPage: 1, logPage: 1 })
    this.loadAdminUsers()
    this.loadAdminLogs()
  },
  applyAuthPage: function () {
    const all = this.data.authUsers || []
    const size = this.data.authPageSize || 10
    const pages = Math.max(1, Math.ceil(all.length / size))
    let page = Math.min(Math.max(1, this.data.authPage), pages)
    const expanded = this.data.expandedUids || {}
    const pageUsers = all.slice((page - 1) * size, page * size).map(function (u) {
      u.expanded = !!expanded[u.uid]
      return u
    })
    this.setData({ authPage: page, authPages: pages, pageUsers: pageUsers })
  },
  toggleUserExpand: function (e) {
    const uid = e.currentTarget.dataset.uid
    const expanded = this.data.expandedUids || {}
    expanded[uid] = !expanded[uid]
    this.setData({ expandedUids: expanded })
    this.applyAuthPage()
  },
  prevAuthPage: function () {
    if (this.data.authPage <= 1) return
    this.setData({ authPage: this.data.authPage - 1 })
    this.applyAuthPage()
  },
  nextAuthPage: function () {
    if (this.data.authPage >= this.data.authPages) return
    this.setData({ authPage: this.data.authPage + 1 })
    this.applyAuthPage()
  },
  switchLogCategory: function (e) {
    const cat = e.currentTarget.dataset.cat || 'request'
    this.setData({ logCategory: cat, logPage: 1 })
    this.applyLogPage()
  },
  applyLogPage: function () {
    const cat = this.data.logCategory || 'request'
    const all = (this.data.authLogs || []).filter(function (l) {
      return (l.category || 'system') === cat
    })
    const size = this.data.logPageSize || 10
    const pages = Math.max(1, Math.ceil(all.length / size))
    let page = Math.min(Math.max(1, this.data.logPage), pages)
    const pageLogs = all.slice((page - 1) * size, page * size)
    this.setData({ logPage: page, logPages: pages, logTotal: all.length, pageLogs: pageLogs })
  },
  prevLogPage: function () {
    if (this.data.logPage <= 1) return
    this.setData({ logPage: this.data.logPage - 1 })
    this.applyLogPage()
  },
  nextLogPage: function () {
    if (this.data.logPage >= this.data.logPages) return
    this.setData({ logPage: this.data.logPage + 1 })
    this.applyLogPage()
  },
  loadAdConfig: function () {
    const self = this
    api.getAdConfig().then(function (r) {
      const id = (r && r.adUnitId) || ''
      self.setData({ adUnitId: id, adUnitInput: id })
    }).catch(function (e) { util.softLoadFail(self, e, 'mine') })
  },
  onAdUnitInput: function (e) {
    this.setData({ adUnitInput: e.detail.value || '' })
  },
  saveAdUnit: function () {
    const self = this
    this.setData({ savingAdUnit: true })
    api.adminSetAdConfig(this.data.adUnitInput.trim()).then(function (r) {
      self.setData({ savingAdUnit: false, adUnitId: (r && r.adUnitId) || '' })
      wx.showToast({ title: '广告 ID 已保存', icon: 'success' })
    }).catch(function (e) {
      self.setData({ savingAdUnit: false })
      wx.showModal({ title: '保存失败', content: (e && e.msg) || '请稍后重试', showCancel: false })
    })
  },

  // ---------- 授权操作 ----------
  doGrant: function (e) {
    const self = this
    const d = e.currentTarget.dataset
    const kind = d.kind
    const target = d.target
    const run = function (days) {
      wx.showLoading({ title: '处理中…' })
      api.adminGrant(target, kind, days).then(function () {
        wx.hideLoading()
        wx.showToast({ title: '已处理', icon: 'success' })
        self.loadAdminData()
      }).catch(function (err) {
        wx.hideLoading()
        wx.showModal({ title: '操作失败', content: (err && err.msg) || '请稍后重试', showCancel: false })
      })
    }
    if (kind === 'approve') {
      run(0)
    } else if (kind === 'cancel') {
      wx.showModal({
        title: '取消授权', content: '取消后该用户将无法使用每日任务与定时任务，确认取消？',
        success: function (r) { if (r.confirm) run(0) }
      })
    } else {
      this.setData({ showDayModal: true, dayTarget: target, dayTargetLabel: d.label || '', dayKind: kind, dayInput: '30' })
    }
  },
  openDayModal: function (e) {
    const d = e.currentTarget.dataset
    this.setData({ showDayModal: true, dayTarget: d.target, dayTargetLabel: d.label || '', dayKind: d.kind, dayInput: '30' })
  },
  closeDayModal: function () {
    this.setData({ showDayModal: false })
  },
  onDayInput: function (e) {
    this.setData({ dayInput: e.detail.value || '' })
  },
  submitDay: function () {
    const self = this
    const days = Math.round(Number(this.data.dayInput))
    if (!(days > 0)) { wx.showToast({ title: '请输入有效天数', icon: 'none' }); return }
    this.setData({ daySaving: true })
    api.adminGrant(this.data.dayTarget, this.data.dayKind, days).then(function () {
      self.setData({ daySaving: false, showDayModal: false })
      wx.showToast({ title: '已处理', icon: 'success' })
      self.loadAdminData()
    }).catch(function (e) {
      self.setData({ daySaving: false })
      wx.showModal({ title: '操作失败', content: (e && e.msg) || '请稍后重试', showCancel: false })
    })
  },

  // ---------- 按用户注销（管理员操作，不可恢复） ----------
  openDeleteModal: function (e) {
    const d = (e && e.currentTarget && e.currentTarget.dataset) || {}
    this.setData({
      showDeleteModal: true,
      deleteTarget: d.target || '',
      deleteTargetLabel: d.label || '',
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
    if (!this.data.deleteTarget) return
    if (this.data.deleteConfirmInput !== '确认立即删除') {
      wx.showToast({ title: '请输入「确认立即删除」', icon: 'none' })
      return
    }
    this.setData({ deleting: true })
    api.selfDeleteAccount(this.data.deleteTarget, this.data.deleteConfirmInput).then(function () {
      self.setData({
        deleting: false, showDeleteModal: false, deleteConfirmInput: '',
        deleteTarget: '', deleteTargetLabel: ''
      })
      wx.showToast({ title: '已立即注销并清除数据', icon: 'success', duration: 2500 })
      self.loadAdminData()
    }).catch(function (e) {
      self.setData({ deleting: false })
      wx.showModal({ title: '注销失败', content: (e && e.msg) || '请稍后重试', showCancel: false })
    })
  }
})
