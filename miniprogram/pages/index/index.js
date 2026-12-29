// pages/index/index.js — 控制台
// 状态字段来自云函数 queryStatus / dashboard：签到 / 连续天数 / 补签卡 / Co 积分 / 成长值 / 任务进度
// 数据格式化在 utils/dashboard-format.js，进度解析在 utils/progress.js，缓存与单飞在 utils/cache.js；
// 每日任务行由 components/task-row 渲染，日历与定时任务由 components/sign-calendar、components/schedule-panel 渲染。
const api = require('../../utils/api.js')
const util = require('../../utils/util.js')
const fmt = require('../../utils/dashboard-format.js')
const cacheUtil = require('../../utils/cache.js')
const app = getApp()

const pad2 = fmt.pad2
const bjYMD = fmt.bjYMD
const fmtMonthDay = fmt.fmtMonthDay

// 聚合数据短缓存：切回首页先渲染快照再后台刷新，减少重复云函数调用
const DASHBOARD_TTL_MS = 45000

// 每日任务（分享 / 打卡 / 评论）统一动作配置，避免三份近乎相同的提交流程
const DAILY_ACTIONS = {
  share: {
    busyKey: 'sharing', loadingText: '分享中…', forceLoadingText: '重新分享中…',
    run: function (force) { return force ? api.forceShare() : api.doShare() },
    reload: function (page) { page.loadShareStatus() },
    successMsg: function (r) {
      return (r && r.delta > 0) ? ('分享成功 +' + r.delta + ' 积分')
        : (r && r.already ? '今日分享已完成' : ((r && r.detail) || '分享成功'))
    },
    failTitle: '文章分享失败'
  },
  partner: {
    busyKey: 'partnering', loadingText: '打卡中…', forceLoadingText: '重新打卡中…',
    run: function (force) { return force ? api.forcePartner() : api.doPartner() },
    reload: function (page) { page.loadPartnerStatus() },
    successMsg: function (r) {
      return (r && r.delta > 0) ? ('打卡成功 +' + r.delta + ' 能量体')
        : (r && r.already ? '今日打卡已完成' : ((r && r.detail) || '打卡成功'))
    },
    failTitle: '领地伙伴打卡失败'
  },
  comment: {
    busyKey: 'commenting', loadingText: '评论中…', forceLoadingText: '重新评论中…',
    run: function (force) { return force ? api.forceComment() : api.doComment() },
    reload: function (page) { page.loadCommentStatus() },
    successMsg: function (r) {
      return (r && r.delta > 0) ? ('评论成功 +' + r.delta + ' 能量体')
        : (r && r.already ? '今日评论已完成' : ((r && r.detail) || '评论成功'))
    },
    failTitle: '文章评论失败'
  }
}

const TASK_STATUS_LOADERS = {
  share: function () { return api.getShareStatus() },
  partner: function () { return api.getPartnerStatus() },
  comment: function () { return api.getCommentStatus() }
}

Page({
  data: {
    splashShow: false,
    logged: false,
    guestLoginCollapsed: false,
    loading: false,
    signing: false,
    configured: false,
    // 状态（Python 结构）
    signed: false,
    signStatus: null,
    signStatusText: '',
    continueDays: '—',
    signCards: '—',
    energy: '—',
    income: '—',
    levelName: '—',
    growth: '—',
    tasks: [],
    warnings: [],
    displayName: '',
    fetchedAt: '',
    queryVia: '',
    // 月度签到 / 漏签 / 补签（每日任务：一键补签）
    latestMissed: '',
    latestMissedText: '',
    missedCount: 0,
    supplementing: false,
    supplementText: '补最近漏签（耗 1 张卡）',
    supplementTask: {},
    // 领券中心一键领取（每日任务）
    couponClaiming: false,
    couponText: '仅领免费券，跳过积分券',
    couponTask: {},
    // 文章分享（每日任务）
    sharing: false,
    shareText: '可得 Co 积分',
    shareTask: {},
    // 领地伙伴打卡（每日任务，到账为能量体 +2）
    partnering: false,
    partnerText: '可得能量体',
    partnerTask: {},
    // 文章评论（每日任务，评论加精可能 +2 能量体）
    commenting: false,
    commentText: '可能得能量体',
    commentTask: {},
    // 每日任务行（components/task-row 数据源，由 buildTaskRows 计算）
    taskRows: [],
    // 定时任务：签到 + 分享 + 打卡 + 评论 + 补签 + 领券，时间分开
    schedule: Object.assign({}, fmt.DEFAULT_SCHEDULE),
    scheduleToggling: false,
    scheduleItems: [],
    scheduleText: '未开启',
    scheduleTime: '08:00',
    shareScheduleTime: '09:00',
    partnerScheduleTime: '10:00',
    commentScheduleTime: '11:00',
    supplementScheduleTime: '12:00',
    couponScheduleTime: '13:00',
    // 任务完成态（用于按钮置为「已完成」并避免重复提交）
    shareDone: false,
    partnerDone: false,
    commentDone: false,
    // 月度签到日历（融合漏签补签）
    calendar: [],
    calendarSigned: 0,
    calendarMissed: 0,
    calendarTitle: '',
    calendarYear: 0,
    calendarMonth: 0,
    calendarLoading: false,
    calendarError: '',
    calendarLoaded: false,
    calendarIsCurrent: true,
    calCanPrev: false,
    calCanNext: false,
    calendarWeekdays: ['一', '二', '三', '四', '五', '六', '日'],
    // 首页公告
    notice: { content: '', canEdit: false, updatedAt: 0 },
    noticeEditing: false,
    noticeDraft: '',
    noticeSaving: false,
    // QQ 群号：公告下方，所有人可一键复制，管理员可编辑
    qqGroup: { qqGroup: '', canEdit: false, updatedAt: 0 },
    qqGroupEditing: false,
    qqGroupDraft: '',
    qqGroupSaving: false,
    // 卡片折叠：每日任务默认展开，定时任务与公告默认折叠
    dailyTasksExpanded: true,
    scheduleTasksExpanded: false,
    noticeExpanded: false,
    pendingExpanded: false,
    // 授权不足 3 天提醒 / 邮箱配置提示
    authLow: false,
    authLowDays: 0,
    mailConfigured: true,
    tip: '',
    // token 失效且续期失败：刷新置灰、每日任务禁用、自动触发一次令牌有效性检测
    tokenInvalid: false,
    // 凭据过期后 7 天宽限期：首页显示还有几天删除
    credentialExpired: false,
    credentialDeleteDays: 0,
    credentialDeleteAt: 0
  },

  onLoad: function () {
    this._dashCache = cacheUtil.createTtlCache(DASHBOARD_TTL_MS)
    this._dashFlight = cacheUtil.createSingleFlight()
    this._dashSeq = 0
    this._calSeq = 0
    const self = this
    this._authCb = function () { self.refresh({ force: true }) }
    app.onAuthChange(this._authCb)
    // 凭据导入/短信登录成功后立即刷新控制台
    this._configCb = function () { self.refresh({ force: true }) }
    app.on('configChanged', this._configCb)
  },
  onUnload: function () {
    if (this._authCb) app.offAuthChange(this._authCb)
    if (this._configCb) app.off('configChanged', this._configCb)
  },

  onShow: function () {
    app.playSplash(this)
    if (typeof this.getTabBar === 'function' && this.getTabBar()) {
      this.getTabBar().setData({ active: 0 })
    }
    this.refresh()
  },

  onPullDownRefresh: function () {
    const done = function () { wx.stopPullDownRefresh() }
    if (!(app.globalData && app.globalData.logged)) {
      this.loadPublicInfo()
      done()
      return
    }
    this.loadDashboard(done, { force: true })
  },

  // 游客态只读信息：公告与 QQ 群号不依赖个人身份，失败静默降级不打扰浏览
  loadPublicInfo: function () {
    const self = this
    api.getNotice().then(function (n) {
      if (app.globalData && app.globalData.logged) return
      self.setData({ notice: n || { content: '', canEdit: false, updatedAt: 0 } })
    }).catch(function () {})
    api.getQQGroup().then(function (q) {
      if (app.globalData && app.globalData.logged) return
      self.setData({ qqGroup: q || { qqGroup: '', canEdit: false, updatedAt: 0 } })
    }).catch(function () {})
  },

  // 「暂不登录，先浏览」：收起登录卡并回到公告，不退出、不弹窗
  stayGuest: function () {
    this.setData({ guestLoginCollapsed: true })
    try { wx.pageScrollTo({ selector: '.notice-card', duration: 250, fail: function () {} }) } catch (e) {}
  },

  refresh: function (opts) {
    const logged = !!(app.globalData && app.globalData.logged)
    const wasLogged = !!this.data.logged
    this.setData({ logged: logged })
    if (wasLogged && !logged) {
      // 退出登录后回到游客态：恢复完整登录引导卡
      this.setData({ guestLoginCollapsed: false })
    }
    if (!logged) {
      // 未登录/退出登录：清空个人查询数据并清理缓存，仅保留游客可浏览的公告与群号
      if (this._dashCache) this._dashCache.invalidate()
      this._calSeq = (this._calSeq || 0) + 1
      this._applyPatch(fmt.emptyStatePatch())
      this.loadPublicInfo()
      return
    }
    // 公告 / 授权提醒 / 配置 / 状态 / 日历 / 任务 / 定时 / 历史：一次聚合读取（带短缓存）
    this.loadDashboard(null, opts || {})
  },

  // 统一 setData：同步计算每日任务行数据，避免每个字段更新处重复手写 taskRows
  _applyPatch: function (patch, cb) {
    const p = patch || {}
    const nextState = Object.assign({}, this.data, p)
    p.taskRows = fmt.buildTaskRows(nextState)
    if (typeof cb === 'function') this.setData(p, cb)
    else this.setData(p)
  },

  // 任务执行/配置变更后让聚合缓存失效，下次切回首页重新读取
  _invalidateDashboard: function () {
    if (this._dashCache) this._dashCache.invalidate()
  },

  // 首页聚合读取：一次云函数调用渲染公告/授权提醒/配置/状态/日历/任务/定时；
  // - 45 秒 TTL 内先用缓存快照渲染，再后台刷新（stale-while-revalidate）
  // - 同一 key 并发调用共享同一个请求（单飞）
  // - 请求序号递增，过期响应直接丢弃
  loadDashboard: function (cb, opts) {
    const self = this
    const done = function () { if (typeof cb === 'function') cb() }
    if (!(app.globalData && app.globalData.logged)) { done(); return }
    const force = !!(opts && opts.force)
    const now = bjYMD()
    const key = now.y + '-' + now.m
    const cached = force ? null : this._dashCache.get(key)

    if (cached) {
      // 命中缓存：立即渲染快照，不发 loading 骨架
      this._applyDashboard(cached.value, now, true)
    } else {
      this.setData({ loading: true })
    }

    const alreadyRunning = this._dashFlight.isRunning(key)
    const req = this._dashFlight.run(key, function () {
      self._dashSeq = (self._dashSeq || 0) + 1
      const seq = self._dashSeq
      return api.getDashboard(now.y, now.m).then(function (d) {
        return { seq: seq, data: d || {} }
      }, function (e) {
        return { seq: seq, error: e || {} }
      })
    })

    if (alreadyRunning) {
      // 已有在途请求：复用它，不再重复发起
      req.then(done, done)
      return
    }

    req.then(function (res) {
      if (!res || res.seq !== self._dashSeq) { done(); return }
      if (res.error) {
        self._applyPatch({ loading: false, tip: (res.error && res.error.msg) || '读取配置失败' })
        done()
        return
      }
      self._dashCache.set(key, res.data)
      self._applyDashboard(res.data, now, false)
      done()
    }).catch(function (e) {
      self._applyPatch({ loading: false, tip: (e && e.msg) || '读取配置失败' })
      done()
    })
  },

  // 把聚合返回数据折算为页面补丁（silent 仅用于缓存快照渲染，结果一致）
  _applyDashboard: function (d, now, silent) {
    const self = this
    d = d || {}
    const patch = { loading: false }
    // 公告与 QQ 群号（所有登录用户可读，不依赖领克账号配置）
    patch.notice = d.notice || { content: '', canEdit: false, updatedAt: 0 }
    patch.qqGroup = d.qqGroup || { qqGroup: '', canEdit: false, updatedAt: 0 }
    // 授权不足提醒 / 凭据过期宽限
    Object.assign(patch, fmt.authLowPatch(d.authLow))
    if (!d.configured) {
      Object.assign(patch, {
        configured: false,
        tip: '请先在「账号」页用短信验证码登录领克账号',
        tasks: []
      })
      if (d.calendar) {
        Object.assign(patch, fmt.buildCalendarPatch(d.calendar, now.y, now.m))
      } else {
        Object.assign(patch, {
          calendar: [], calendarSigned: 0, calendarMissed: 0,
          calendarLoading: false, calendarLoaded: false,
          calendarError: (d.calendarError && d.calendarError.msg) || ''
        })
      }
      self._applyPatch(patch)
      return
    }
    patch.configured = true
    // 状态（含任务进度）；失败时展示错误，token 失效则自动触发一次令牌有效性检测
    if (d.status) {
      Object.assign(patch, fmt.buildStatusPatch(d.status))
    } else {
      const se = d.statusError || {}
      const invalid = se.code === 'TOKEN_INVALID'
      Object.assign(patch, {
        tip: se.msg || '查询失败，请检查登录状态或网络',
        tokenInvalid: invalid
      })
    }
    // 月度签到日历
    if (d.calendar) {
      Object.assign(patch, fmt.buildCalendarPatch(d.calendar, d.year || now.y, d.month || now.m))
    } else {
      const ce = d.calendarError || {}
      Object.assign(patch, {
        calendar: [], calendarSigned: 0, calendarMissed: 0,
        calendarLoading: false, calendarLoaded: false,
        calendarError: ce.msg || '签到日历加载失败'
      })
    }
    // 最近任务记录（分享 / 打卡 / 评论 / 补签 / 领券）
    const t = d.tasks || {}
    Object.assign(patch, fmt.taskStatusPatch('share', t.shareTask))
    Object.assign(patch, fmt.taskStatusPatch('partner', t.partnerTask))
    Object.assign(patch, fmt.taskStatusPatch('comment', t.commentTask))
    Object.assign(patch, fmt.supplementStatusPatch(t.supplementTask))
    Object.assign(patch, fmt.couponStatusPatch(t.couponTask))
    // 定时任务配置
    if (d.schedule) Object.assign(patch, fmt.schedulePatch(d.schedule))
    self._applyPatch(patch)
  },

  // 授权不足 3 天：云端每天发一次邮件；未配邮箱时首页提示去配置
  loadAuthLow: function () {
    const self = this
    if (!(app.globalData && app.globalData.logged)) {
      self.setData({ authLow: false, authLowDays: 0, mailConfigured: true,
        credentialExpired: false, credentialDeleteDays: 0, credentialDeleteAt: 0 })
      return
    }
    api.checkAuthLow().then(function (r) {
      self.setData(fmt.authLowPatch(r))
    }).catch(function (e) { self._softLoadFail(e) })
  },

  goNotice: function () {
    wx.switchTab({ url: '/pages/notice/notice' })
  },
  goHistory: function () {
    wx.navigateTo({ url: '/pages/history/history' })
  },

  // 首页公告
  loadNotice: function () {
    const self = this
    api.getNotice().then(function (n) {
      self.setData({ notice: n || { content: '', canEdit: false, updatedAt: 0 } })
    }).catch(function (e) { self._softLoadFail(e) })
  },
  editNotice: function () {
    const n = this.data.notice || {}
    const q = this.data.qqGroup || {}
    if (!n.canEdit && !q.canEdit) return
    this.setData({ noticeEditing: true, noticeExpanded: true, noticeDraft: n.content || '' })
  },
  onNoticeInput: function (e) {
    this.setData({ noticeDraft: e.detail.value })
  },
  cancelNotice: function () {
    if (this.data.noticeSaving) return
    this.setData({ noticeEditing: false, noticeDraft: '' })
  },
  saveNotice: function () {
    const self = this
    if (this.data.noticeSaving) return
    const content = this.data.noticeDraft || ''
    this.setData({ noticeSaving: true })
    wx.showLoading({ title: '保存中…', mask: true })
    api.saveNotice(content).then(function () {
      wx.hideLoading()
      self._invalidateDashboard()
      self.setData({ noticeSaving: false, noticeEditing: false, noticeDraft: '' })
      wx.showToast({ title: '公告已保存', icon: 'success' })
      self.loadNotice()
    }).catch(function (e) {
      wx.hideLoading()
      self.setData({ noticeSaving: false })
      wx.showToast({ title: (e && e.msg) || '保存失败', icon: 'none' })
    })
  },

  // QQ 群号：所有人一键复制，管理员可编辑
  editQQGroup: function () {
    const q = this.data.qqGroup || {}
    if (!q.canEdit) return
    this.setData({ qqGroupEditing: true, qqGroupDraft: q.qqGroup || '' })
  },
  onQQGroupInput: function (e) {
    this.setData({ qqGroupDraft: e.detail.value })
  },
  cancelQQGroup: function () {
    if (this.data.qqGroupSaving) return
    this.setData({ qqGroupEditing: false, qqGroupDraft: '' })
  },
  saveQQGroup: function () {
    const self = this
    if (!(this.data.qqGroup && this.data.qqGroup.canEdit) || this.data.qqGroupSaving) return
    const text = String(this.data.qqGroupDraft || '').trim()
    this.setData({ qqGroupSaving: true })
    wx.showLoading({ title: '保存中…', mask: true })
    api.saveQQGroup(text).then(function () {
      wx.hideLoading()
      self.setData({
        qqGroupSaving: false, qqGroupEditing: false, qqGroupDraft: '',
        qqGroup: Object.assign({}, self.data.qqGroup, { qqGroup: text, updatedAt: Date.now() })
      })
      self._invalidateDashboard()
      wx.showToast({ title: 'QQ 群号已保存', icon: 'success' })
    }).catch(function (e) {
      wx.hideLoading()
      self.setData({ qqGroupSaving: false })
      wx.showToast({ title: (e && e.msg) || '保存失败', icon: 'none' })
    })
  },
  copyQQGroup: function () {
    const text = (this.data.qqGroup && this.data.qqGroup.qqGroup) || ''
    if (!text) { wx.showToast({ title: '尚未设置 QQ 群号', icon: 'none' }); return }
    wx.setClipboardData({
      data: text,
      success: function () { wx.showToast({ title: '已复制 QQ 群号', icon: 'success' }) },
      fail: function () { wx.showToast({ title: '复制失败，请长按群号复制', icon: 'none' }) }
    })
  },

  // 卡片折叠：每日任务 / 定时任务
  toggleDailyTasksFold: function () {
    this.setData({ dailyTasksExpanded: !this.data.dailyTasksExpanded })
  },
  toggleScheduleTasksFold: function () {
    this.setData({ scheduleTasksExpanded: !this.data.scheduleTasksExpanded })
  },
  toggleNoticeFold: function () {
    this.setData({ noticeExpanded: !this.data.noticeExpanded })
  },
  togglePending: function () {
    this.setData({ pendingExpanded: !this.data.pendingExpanded })
  },

  // 月度签到日历（融合补签：已签 / 漏签可补 / 今日 / 未来 / 已补签）
  // 请求序号防乱序：快速翻月时旧响应不会覆盖新月份
  loadCalendar: function (y, m) {
    const self = this
    const now = bjYMD()
    const yy = typeof y === 'number' ? y : now.y
    const mm = typeof m === 'number' ? m : now.m
    const seq = (this._calSeq || 0) + 1
    this._calSeq = seq
    this.setData({ calendarLoading: true, calendarError: '' })
    api.getSignMonthCalendar(yy, mm).then(function (r) {
      if (seq !== self._calSeq) return
      self._applyPatch(fmt.buildCalendarPatch(r, yy, mm))
    }).catch(function (e) {
      if (seq !== self._calSeq) return
      self._applyPatch({
        calendarLoading: false,
        calendarLoaded: false,
        calendarError: (e && (e.msg || e.message)) || '签到日历加载失败',
        calendar: [], calendarSigned: 0, calendarMissed: 0
      })
    })
  },

  reloadCalendarView: function () {
    const y = this.data.calendarYear
    const m = this.data.calendarMonth
    if (y > 0 && m > 0) this.loadCalendar(y, m)
    else this.loadCalendar()
  },

  // 从历史月份回到当前自然月
  backToCurrentMonth: function () {
    if (this.data.calendarLoading) return
    this.loadCalendar()
  },

  prevMonth: function () {
    if (this.data.calendarLoading) return
    if (!this.data.calCanPrev) { wx.showToast({ title: '已经是可查询的最早月份', icon: 'none' }); return }
    let y = this.data.calendarYear, m = this.data.calendarMonth - 1
    if (m < 1) { m = 12; y -= 1 }
    this.loadCalendar(y, m)
  },

  nextMonth: function () {
    if (this.data.calendarLoading) return
    if (!this.data.calCanNext) { wx.showToast({ title: '不能查看未来月份', icon: 'none' }); return }
    let y = this.data.calendarYear, m = this.data.calendarMonth + 1
    if (m > 12) { m = 1; y += 1 }
    this.loadCalendar(y, m)
  },

  // 点击日历（组件事件 detail）：漏签日期二次确认后补签；其他状态仅提示
  onCalendarDayTap: function (e) {
    const ds = (e && e.detail) || {}
    const date = ds.date
    if (!date) return
    if (ds.today) { wx.showToast({ title: '今天无需补签', icon: 'none' }); return }
    if (ds.future) { wx.showToast({ title: '未来日期不可补签', icon: 'none' }); return }
    if (ds.signed) {
      wx.showToast({ title: ds.supplemented ? '该日已补签' : '该日已签到', icon: 'none' })
      return
    }
    if (!ds.missed) return
    if (!(app.globalData && app.globalData.logged)) { wx.showToast({ title: '请先微信登录', icon: 'none' }); return }
    if (!this.data.configured) { wx.showToast({ title: '请先完成配置', icon: 'none' }); return }
    if (this.data.tokenInvalid) { wx.showToast({ title: '登录凭据已失效，请重新登录', icon: 'none' }); return }
    if (this.data.supplementing) return
    const self = this
    const cards = this.data.signCards
    let content = '将使用 1 张补签卡补签 ' + fmtMonthDay(date) + ' 的漏签记录，确认补签吗？'
    if (cards !== '—' && cards !== '' && cards != null) content += '\n当前补签卡：' + cards + ' 张'
    wx.showModal({
      title: '确认补签',
      content: content,
      confirmText: '确认补签',
      confirmColor: '#1F3A5F',
      cancelText: '取消',
      success: function (res) {
        if (res && res.confirm) self._doSupplement(date)
      }
    })
  },

  _doSupplement: function (date) {
    const self = this
    this._applyPatch({ supplementing: true })
    wx.showLoading({ title: '补签中…' })
    api.doSupplement(date).then(function (r) {
      wx.hideLoading()
      self._invalidateDashboard()
      self._applyPatch({ supplementing: false })
      wx.showToast({ title: (r && r.msg) || '补签成功', icon: 'success', duration: 2500 })
      self.loadStatus()
      self.reloadCalendarView()
      self.loadSupplementStatus()
    }).catch(function (err) {
      wx.hideLoading()
      self._applyPatch({ supplementing: false })
      wx.showModal({ title: '补签失败', content: (err && (err.msg || err.message)) || '请稍后重试', showCancel: false })
    })
  },

  // 每日任务：一键补签最近漏签的一天
  supplementAuto: function () {
    if (!(app.globalData && app.globalData.logged)) { wx.showToast({ title: '请先微信登录', icon: 'none' }); return }
    if (!this.data.configured) { wx.showToast({ title: '请先完成配置', icon: 'none' }); return }
    if (this.data.tokenInvalid) { wx.showToast({ title: '登录凭据已失效，请重新登录', icon: 'none' }); return }
    if (this.data.supplementing) return
    const self = this
    this._applyPatch({ supplementing: true })
    wx.showLoading({ title: '一键补签中…' })
    api.doAutoSupplement().then(function (r) {
      wx.hideLoading()
      self._invalidateDashboard()
      self._applyPatch({ supplementing: false })
      if (r && r.done) {
        wx.showToast({ title: (r.msg) || '补签成功', icon: 'success', duration: 2500 })
      } else {
        wx.showToast({ title: (r && r.msg) || '暂无可补签的漏签日期', icon: 'none', duration: 2500 })
      }
      self.loadStatus()
      self.reloadCalendarView()
      self.loadSupplementStatus()
    }).catch(function (err) {
      wx.hideLoading()
      self._applyPatch({ supplementing: false })
      wx.showModal({ title: '一键补签失败', content: (err && (err.msg || err.message)) || '请稍后重试', showCancel: false })
    })
  },

  // 读取最近补签记录，生成一行简述
  loadSupplementStatus: function () {
    const self = this
    api.getSupplementStatus().then(function (t) {
      self._applyPatch(fmt.supplementStatusPatch(t))
    }).catch(function (e) { self._softLoadFail(e) })
  },

  // 领券中心一键领取（仅免费券）
  couponClaim: function () {
    if (!(app.globalData && app.globalData.logged)) { wx.showToast({ title: '请先微信登录', icon: 'none' }); return }
    if (!this.data.configured) { wx.showToast({ title: '请先完成配置', icon: 'none' }); return }
    if (this.data.tokenInvalid) { wx.showToast({ title: '登录凭据已失效，请重新登录', icon: 'none' }); return }
    if (this.data.couponClaiming) return
    const self = this
    this._applyPatch({ couponClaiming: true })
    wx.showLoading({ title: '领取中…' })
    api.doCouponClaim().then(function (r) {
      wx.hideLoading()
      self._invalidateDashboard()
      self._applyPatch({ couponClaiming: false })
      const msg = (r && (r.msg || r.message)) || '领取完成'
      wx.showToast({ title: msg, icon: (r && r.claimedCount > 0) ? 'success' : 'none', duration: 2500 })
      self.loadCouponStatus()
      self.loadStatus()
    }).catch(function (err) {
      wx.hideLoading()
      self._applyPatch({ couponClaiming: false })
      wx.showToast({ title: (err && (err.msg || err.message)) || '领取失败', icon: 'none', duration: 2500 })
      self.loadCouponStatus()
    })
  },

  // 读取最近领券记录，生成一行简述
  loadCouponStatus: function () {
    const self = this
    api.getCouponStatus().then(function (t) {
      self._applyPatch(fmt.couponStatusPatch(t))
    }).catch(function (e) { self._softLoadFail(e) })
  },

  loadStatus: function (cb) {
    const self = this
    this._invalidateDashboard()
    this.setData({ loading: true })
    api.queryStatus().then(function (s) {
      const patch = fmt.buildStatusPatch(s)
      patch.loading = false
      self._applyPatch(patch)
      if (typeof cb === 'function') cb()
    }).catch(function (e) {
      const invalid = !!(e && e.code === 'TOKEN_INVALID')
      self._applyPatch({ loading: false, tip: (e && e.msg) || '查询失败，请检查登录状态或网络', tokenInvalid: invalid })
      if (typeof cb === 'function') cb()
    })
  },

  // 一键签到：成功后立即重新查询状态（实时更新）
  sign: function () {
    if (!(app.globalData && app.globalData.logged)) { wx.showToast({ title: '请先微信登录', icon: 'none' }); return }
    const self = this
    if (!this.data.configured) {
      wx.showToast({ title: '请先完成配置', icon: 'none' }); return
    }
    if (this.data.tokenInvalid) { wx.showToast({ title: '登录凭据已失效，请重新登录', icon: 'none' }); return }
    if (this.data.signing) return
    this._applyPatch({ signing: true })
    wx.showLoading({ title: '签到中…' })
    api.doSign().then(function (r) {
      wx.hideLoading()
      self._invalidateDashboard()
      self._applyPatch({ signing: false })
      const msg = (r && r.msg) || (r && r.already ? '今天已签到' : '签到成功')
      wx.showToast({ title: msg, icon: 'success' })
      // 签到成功 → 实时刷新状态、定时任务与日历（保留正在查看的日历月份）
      self.loadStatus()
      self.loadSchedule()
      self.reloadCalendarView()
    }).catch(function (e) {
      wx.hideLoading()
      self._applyPatch({ signing: false })
      wx.showToast({ title: (e && e.msg) || '签到失败', icon: 'none' })
    })
  },

  // 每日任务通用动作：分享 / 打卡 / 评论共用加锁、加载态、失败弹窗与后续刷新
  _runDailyAction: function (kind, e) {
    if (!(app.globalData && app.globalData.logged)) { wx.showToast({ title: '请先微信登录', icon: 'none' }); return }
    const self = this
    if (!this.data.configured) {
      wx.showToast({ title: '请先完成配置', icon: 'none' }); return
    }
    const def = DAILY_ACTIONS[kind]
    if (!def) return
    if (this.data[def.busyKey]) return
    const force = !!(e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.force)
    const startPatch = {}
    startPatch[def.busyKey] = true
    this._applyPatch(startPatch)
    wx.showLoading({ title: force ? def.forceLoadingText : def.loadingText })
    const req = def.run(force)
    const stop = function () {
      const endPatch = {}
      endPatch[def.busyKey] = false
      self._applyPatch(endPatch)
    }
    req.then(function (r) {
      wx.hideLoading()
      self._invalidateDashboard()
      stop()
      def.reload(self)
      self.loadStatus()
      wx.showToast({ title: def.successMsg(r), icon: 'success', duration: 2500 })
    }).catch(function (err) {
      wx.hideLoading()
      stop()
      wx.showModal({ title: def.failTitle, content: (err && err.msg) || '请稍后重试', showCancel: false })
    })
  },

  // 文章分享：[v8] 一键完成。native 签名拿码 + 匿名上报闭环，直接到账。
  share: function (e) { this._runDailyAction('share', e) },

  // 领地伙伴打卡：一键自动选店 + 评分 + 提交，能量体 +2
  partnerClockin: function (e) { this._runDailyAction('partner', e) },

  // 文章评论：自动取文章 + 详情拿作者/封面 + 发表评论，评论加精可能 +2 能量体
  commentArticle: function (e) { this._runDailyAction('comment', e) },

  // 每日任务行统一动作入口（components/task-row 的 action 事件：detail = { kind }）
  onTaskAction: function (e) {
    const kind = (e && e.detail && e.detail.kind) || ''
    if (kind === 'sign') return this.sign(e)
    if (kind === 'supplement') return this.supplementAuto(e)
    if (kind === 'coupon') return this.couponClaim(e)
    if (DAILY_ACTIONS[kind]) return this._runDailyAction(kind, e)
  },

  // 分享 / 打卡 / 评论状态读取共用逻辑
  _loadTaskStatus: function (kind) {
    const self = this
    const req = TASK_STATUS_LOADERS[kind]
    if (!req) return
    req().then(function (t) {
      self._applyPatch(fmt.taskStatusPatch(kind, t))
    }).catch(function (e) { self._softLoadFail(e) })
  },
  loadShareStatus: function () { this._loadTaskStatus('share') },
  loadPartnerStatus: function () { this._loadTaskStatus('partner') },
  loadCommentStatus: function () { this._loadTaskStatus('comment') },

  loadSchedule: function () {
    const self = this
    api.getSchedule().then(function (s) {
      self._applyPatch(fmt.schedulePatch(s))
    }).catch(function (e) { self._softLoadFail(e) })
  },

  // 构造完整的定时任务配置（六组字段一起传，避免互相覆盖），字段来自 SCHEDULE_TASKS 元数据
  _schedulePayload: function (patch) {
    const cur = this.data.schedule || {}
    const out = {}
    fmt.SCHEDULE_TASKS.forEach(function (meta) {
      const p = patch || {}
      out[meta.enabled] = p[meta.enabled] != null ? !!p[meta.enabled] : !!cur[meta.enabled]
      out[meta.hour] = p[meta.hour] != null ? Number(p[meta.hour])
        : (cur[meta.hour] != null ? Number(cur[meta.hour]) : meta.defHour)
      out[meta.minute] = p[meta.minute] != null ? Number(p[meta.minute])
        : (cur[meta.minute] != null ? Number(cur[meta.minute]) : meta.defMinute)
    })
    return out
  },

  // 次要加载失败统一提示：同一轮内多次失败只弹一次，避免并发请求刷屏
  _softLoadFail: function (e) {
    util.softLoadFail(this, e, 'index')
  },

  // 定时任务时间变更（组件 timechange 事件：detail = { kind, value }）
  onScheduleTimeChange: function (e) {
    if (!(app.globalData && app.globalData.logged)) { wx.showToast({ title: '请先微信登录', icon: 'none' }); return }
    const detail = (e && e.detail) || {}
    const meta = fmt.scheduleMeta(detail.kind)
    const v = detail.value || meta.def
    const parts = v.split(':')
    const hour = Number(parts[0]), minute = Number(parts[1])
    const patch = {}
    patch[meta.hour] = hour
    patch[meta.minute] = minute
    const self = this
    const payload = this._schedulePayload(patch)
    // 标记该任务时间是用户主动选择：云端据此允许落在默认整点（08:00 等）
    payload.pickedKind = meta.kind
    api.setSchedule(payload).then(function () {
      self._invalidateDashboard()
      const timePatch = {}
      timePatch[meta.kind === 'sign' ? 'scheduleTime' : (meta.kind + 'ScheduleTime')] = pad2(hour) + ':' + pad2(minute)
      self._applyPatch(timePatch)
      self.loadSchedule()
      wx.showToast({ title: meta.label.replace('定时', '') + '时间已设为 ' + v, icon: 'success' })
    }).catch(function (err) {
      wx.showToast({ title: (err && (err.msg || err.message)) || '设置失败', icon: 'none' })
    })
  },

  // 定时任务开关（组件 toggle 事件：detail = { kind }）
  onScheduleToggle: function (e) {
    if (!(app.globalData && app.globalData.logged)) { wx.showToast({ title: '请先微信登录', icon: 'none' }); return }
    if (this.data.scheduleToggling) return
    const detail = (e && e.detail) || {}
    const meta = fmt.scheduleMeta(detail.kind)
    const self = this
    const next = !this.data.schedule[meta.enabled]
    const patch = {}
    patch[meta.enabled] = next
    this.setData({ scheduleToggling: true })
    api.setSchedule(this._schedulePayload(patch)).then(function () {
      self.setData({ scheduleToggling: false })
      self._invalidateDashboard()
      self.loadSchedule()
      wx.showToast({ title: meta.label + (next ? '已开启' : '已关闭'), icon: 'success' })
    }).catch(function (err) {
      self.setData({ scheduleToggling: false })
      self.loadSchedule()
      wx.showToast({ title: (err && (err.msg || err.message)) || '设置失败', icon: 'none' })
    })
  },

  goConfig: function () { wx.switchTab({ url: '/pages/config/config' }) },
  quickLogin: function () { app.quickLogin('微信登录与身份识别') },
  goMine: function () { wx.switchTab({ url: '/pages/mine/mine' }) }
})
