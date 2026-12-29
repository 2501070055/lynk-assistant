// pages/admin/admin.js — 管理员：授权管理（从「我的」页迁出，仅管理员可进入）
// 用户列表 / 授权记录 / 凭据统计 / 广告位配置 / 授权操作与按用户注销。
const app = getApp()
const api = require('../../utils/api.js')
const util = require('../../utils/util.js')

Page({
  data: {
    ready: false,
    denied: false,
    // 顶部四 Tab：看板 / 授权用户 / 授权记录 / 系统设置
    adminTab: 'users',
    pendingApprovalCount: 0,
    errorExpanded: false,
    boardNoteExpanded: false,
    moreExpanded: false,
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
    granting: false,
    credStats: { total: 0, valid: 0, invalid: 0 },
    board: null,
    boardTimeText: '',
    boardTaskRows: [],
    mailPage: 1,
    mailPages: 1,
    mailPageSize: 8,
    pageMailRows: [],
    // 一键删除未配置用户
    unconfiguredCount: 0,
    showUnconfiguredModal: false,
    unconfiguredDeleting: false,
    // 错误日志看板（今天与昨天，共用看板刷新）
    errorBoard: null,
    errorPage: 1,
    errorPages: 1,
    errorPageSize: 10,
    pageErrorRows: [],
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
    const d = new Date(Number(ts) + 8 * 3600000)
    const p = function (n) { return n < 10 ? '0' + n : '' + n }
    return (d.getUTCMonth() + 1) + '-' + p(d.getUTCDate()) + ' ' + p(d.getUTCHours()) + ':' + p(d.getUTCMinutes())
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
  loadAdminData: function (silent) {
    this.loadAdminUsers()
    this.loadAdminLogs()
    this.loadCredentialStats()
    this.loadAdConfig()
    return this.loadBoard(silent)
  },
  refreshAdminData: function () {
    if (this.data.adminLoading) return
    this.loadAdminData(false)
  },
  // 翻页后滚动到对应区块顶部，避免视口停留在区块中部
  scrollToBlock: function (selector) {
    try {
      if (selector && typeof wx.pageScrollTo === 'function') {
        wx.pageScrollTo({ selector: selector, duration: 180 })
      } else if (typeof wx.pageScrollTo === 'function') {
        wx.pageScrollTo({ scrollTop: 0, duration: 180 })
      }
    } catch (e) { /* 部分基础库不支持 selector，忽略滚动 */ }
  },
  toggleErrorBoard: function () {
    this.setData({ errorExpanded: !this.data.errorExpanded })
  },
  toggleBoardNote: function () {
    this.setData({ boardNoteExpanded: !this.data.boardNoteExpanded })
  },
  toggleMore: function () {
    this.setData({ moreExpanded: !this.data.moreExpanded })
  },
  onPullDownRefresh: function () {
    const self = this
    if (!(app.globalData && app.globalData.logged) || this.data.denied) {
      wx.stopPullDownRefresh()
      return
    }
    this.loadAdminData(false).then(function () { wx.stopPullDownRefresh() },
      function () { wx.stopPullDownRefresh() })
  },
  onHide: function () { this.stopBoardPolling() },
  onUnload: function () { this.stopBoardPolling() },
  startBoardPolling: function () {
    this.stopBoardPolling()
    const self = this
    this._boardTimer = setInterval(function () {
      if (!(app.globalData && app.globalData.logged)) return
      self.loadBoard(true)
    }, 20000)
  },
  stopBoardPolling: function () {
    if (this._boardTimer) { clearInterval(this._boardTimer); this._boardTimer = null }
  },
  // 实时任务与邮件看板 + 错误日志看板共用一次刷新（20 秒轮询 / 右上角刷新 / 下拉）
  loadBoard: function (silent) {
    const self = this
    return Promise.all([
      api.adminTaskBoard().catch(function () { return null }),
      api.adminErrorLogs().catch(function () { return null })
    ]).then(function (res) {
      if (res[0]) self.applyTaskBoard(res[0])
      if (res[1]) self.applyErrorBoard(res[1])
      if (!silent && !res[0]) util.softLoadFail(self, {}, 'mine')
    })
  },
  loadTaskBoard: function (silent) { return this.loadBoard(silent) },
  applyTaskBoard: function (r) {
    const self = this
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
  },
  applyErrorBoard: function (r) {
    this.setData({ errorBoard: r || null })
    this.applyErrorPage()
  },
  applyErrorPage: function () {
    const all = (this.data.errorBoard && this.data.errorBoard.logs) || []
    const size = this.data.errorPageSize || 10
    const pages = Math.max(1, Math.ceil(all.length / size))
    const page = Math.min(Math.max(1, this.data.errorPage), pages)
    const pageErrorRows = all.slice((page - 1) * size, page * size)
    this.setData({ errorPage: page, errorPages: pages, pageErrorRows: pageErrorRows })
  },
  prevErrorPage: function () {
    if (this.data.errorPage <= 1) return
    this.setData({ errorPage: this.data.errorPage - 1 })
    this.applyErrorPage()
    this.scrollToBlock('#errorBoard')
  },
  nextErrorPage: function () {
    if (this.data.errorPage >= this.data.errorPages) return
    this.setData({ errorPage: this.data.errorPage + 1 })
    this.applyErrorPage()
    this.scrollToBlock('#errorBoard')
  },
  copyErrorLogs: function () {
    const logs = (this.data.errorBoard && this.data.errorBoard.logs) || []
    if (!logs.length) { wx.showToast({ title: '暂无错误日志', icon: 'none' }); return }
    const text = logs.map(function (l) { return l.line || (l.timeText + ' ' + l.tag + ' ' + l.text) }).join('\n').slice(0, 100000)
    wx.setClipboardData({
      data: text,
      success: function () { wx.showToast({ title: '已复制 ' + logs.length + ' 条错误日志', icon: 'success' }) },
      fail: function () { wx.showToast({ title: '复制失败，请长按日志复制', icon: 'none' }) }
    })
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
    this.scrollToBlock('#mailBoard')
  },
  nextMailPage: function () {
    if (this.data.mailPage >= this.data.mailPages) return
    this.setData({ mailPage: this.data.mailPage + 1 })
    this.applyMailPage()
    this.scrollToBlock('#mailBoard')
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
    this.scrollToBlock()
  },
  goPending: function () {
    if (this._searchTimer) { clearTimeout(this._searchTimer); this._searchTimer = null }
    this.setData({ adminTab: 'users', authSearch: '', authPage: 1, logPage: 1 })
    this.loadAdminUsers()
    this.loadAdminLogs()
    this.scrollToBlock('#userSection')
  },
  copyNote: function (e) {
    const note = (e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.note) || ''
    if (!note) { wx.showToast({ title: '暂无备注', icon: 'none' }); return }
    wx.setClipboardData({
      data: note,
      success: function () { wx.showToast({ title: '备注已复制', icon: 'success' }) },
      fail: function () { wx.showToast({ title: '复制失败，请长按备注复制', icon: 'none' }) }
    })
  },
  loadAdminUsers: function () {
    const self = this
    const search = this.data.authSearch || ''
    this.setData({ adminLoading: true })
    // 搜索态下「待审人数」与「一键删除未配置」仍按全量统计，与云端删除范围一致
    const allReq = search ? api.adminListAuth('').catch(function () { return null }) : Promise.resolve(null)
    return Promise.all([api.adminListAuth(search), allReq]).then(function (res) {
      const r = res[0]
      const users = (r && r.users) || []
      const statUsers = (res[1] && res[1].users) || users
      users.forEach(function (u) {
        u.statusText = u.active ? (u.onFreeTrial ? '免费试用' : '已授权') : '已到期'
        u.freeUntilText = u.freeUntil ? self.fmtTime(u.freeUntil) : ''
        u.requestText = u.requestDays > 0 ? ('请求授权 ' + u.requestDays + ' 天') : ''
      })
      const unconfiguredCount = statUsers.filter(function (u) { return u.credStatus === 'unconfigured' }).length
      const pendingApprovalCount = statUsers.filter(function (u) { return u.requestDays > 0 }).length
      // 待审申请置顶，管理员进入即可处理
      users.sort(function (a, b) { return (b.requestDays > 0 ? 1 : 0) - (a.requestDays > 0 ? 1 : 0) })
      self.setData({ authUsers: users, authTotal: (r && r.total) || users.length,
        unconfiguredCount: unconfiguredCount, pendingApprovalCount: pendingApprovalCount, adminLoading: false })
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
    this.scrollToBlock('#userSection')
  },
  nextAuthPage: function () {
    if (this.data.authPage >= this.data.authPages) return
    this.setData({ authPage: this.data.authPage + 1 })
    this.applyAuthPage()
    this.scrollToBlock('#userSection')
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
    this.scrollToBlock('#logSection')
  },
  nextLogPage: function () {
    if (this.data.logPage >= this.data.logPages) return
    this.setData({ logPage: this.data.logPage + 1 })
    this.applyLogPage()
    this.scrollToBlock('#logSection')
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
    if (this.data.granting) return
    const d = e.currentTarget.dataset
    const kind = d.kind
    const target = d.target
    const run = function (days) {
      if (self.data.granting) return
      self.setData({ granting: true })
      wx.showLoading({ title: '处理中…', mask: true })
      api.adminGrant(target, kind, days).then(function () {
        self.setData({ granting: false })
        wx.hideLoading()
        wx.showToast({ title: '已处理', icon: 'success' })
        self.loadAdminData()
      }).catch(function (err) {
        self.setData({ granting: false })
        wx.hideLoading()
        wx.showModal({ title: '操作失败', content: (err && err.msg) || '请稍后重试', showCancel: false })
      })
    }
    if (kind === 'approve') {
      run(0)
    } else if (kind === 'cancel') {
      wx.showModal({
        title: '取消授权', content: '取消后该用户将失去管理员授权天数；免费 7 天与看广告获得的天数仍保留，确认取消？',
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
    if (this.data.daySaving) return
    this.setData({ showDayModal: false })
  },
  onDayInput: function (e) {
    this.setData({ dayInput: e.detail.value || '' })
  },
  submitDay: function () {
    const self = this
    const days = Math.round(Number(this.data.dayInput))
    if (!(days > 0)) { wx.showToast({ title: '请输入有效天数', icon: 'none' }); return }
    if (this.data.daySaving) return
    this.setData({ daySaving: true })
    wx.showLoading({ title: '处理中…', mask: true })
    api.adminGrant(this.data.dayTarget, this.data.dayKind, days).then(function () {
      self.setData({ daySaving: false, showDayModal: false })
      wx.hideLoading()
      wx.showToast({ title: '已处理', icon: 'success' })
      self.loadAdminData()
    }).catch(function (e) {
      self.setData({ daySaving: false })
      wx.hideLoading()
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
  },

  // ---------- 一键删除未配置用户（删除后下次注册仍获得免费天数） ----------
  openUnconfiguredModal: function () {
    if (!(this.data.unconfiguredCount > 0)) {
      wx.showToast({ title: '暂无未配置用户', icon: 'none' })
      return
    }
    this.setData({ showUnconfiguredModal: true, unconfiguredDeleting: false })
  },
  closeUnconfiguredModal: function () {
    if (this.data.unconfiguredDeleting) return
    this.setData({ showUnconfiguredModal: false })
  },
  submitDeleteUnconfigured: function () {
    const self = this
    this.setData({ unconfiguredDeleting: true })
    api.adminDeleteUnconfigured().then(function (r) {
      self.setData({ unconfiguredDeleting: false, showUnconfiguredModal: false })
      wx.showToast({ title: '已删除 ' + ((r && r.removed) || 0) + ' 位未配置用户', icon: 'success', duration: 2500 })
      self.loadAdminData(false)
    }).catch(function (e) {
      self.setData({ unconfiguredDeleting: false })
      wx.showModal({ title: '删除失败', content: (e && e.msg) || '请稍后重试', showCancel: false })
    })
  }
})
