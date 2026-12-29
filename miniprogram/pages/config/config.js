// pages/config/config.js — 三种登录方式配置（v5）
// 方式①手机号+验证码（滑块在浏览器完成后回填）；方式②导入手机领克APP登录 HAR；
// 方式③导入小程序登录凭据（粘贴裸 token 或小程序抓包 HAR）。
// 三种方式都必须先完成「我的」页微信登录，全部数据与操作受登录态控制。
const api = require('../../utils/api.js')
const util = require('../../utils/util.js')
const har = require('../../utils/har.js')
const app = getApp()

// 北京时间 YYYY-MM-DD HH:mm
const fmtTime = function (ts) {
  if (!ts) return '-'
  const d = new Date(Number(ts) + 8 * 3600000)
  const p = function (n) { return n < 10 ? '0' + n : '' + n }
  return d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate()) + ' ' + p(d.getUTCHours()) + ':' + p(d.getUTCMinutes())
}

Page({
  data: {
    logged: false,
    splashShow: false,
    // 方式切换：sms / har / mini
    loginMode: 'sms',
    // ---- 方式①短信 ----
    mobile: '',
    mobileMask: '',
    deviceId: '',
    geetestText: '',
    geetestCharCount: 0,
    captchaUrl: '',
    showLink: false,
    code: '',
    busy: false,
    smsSending: false,
    smsSent: false,
    logging: false,
    // ---- 方式②HAR ----
    harText: '',
    harCharCount: 0,
    harPreview: null,
    harParsing: false,
    harImporting: false,
    // ---- 方式③小程序登录凭据（裸 token 或小程序 HAR）----
    miniToken: '',
    miniTokenCount: 0,
    miniMeta: null,
    miniCandidates: [],
    miniParsing: false,
    miniImporting: false,
    // ---- 配置状态 ----
    configured: false,
    configMask: null,
    maskDisplay: '',
    tokenExpireDisplay: '',
    sourceLabel: '',
    // token 失效提醒（与控制台同源）
    credInvalid: false,
    credInvalidDetail: '',
    // HAR 导入区两个全局展示框（所有人可读，仅管理员可编辑）
    harBoxes: { box1: '', box2: '', canEdit: false },
    harBoxEditing: false,
    harBox1Draft: '',
    harBox2Draft: '',
    harBoxSaving: false,
    // 布局折叠：滑块操作说明、导入说明默认收起
    smsGuideExpanded: false,
    harBoxesExpanded: false
  },

  onLoad: function () {
    const self = this
    this._authCb = function () { self.onShow() }
    app.onAuthChange(this._authCb)
    // 设备绑定状态或其他页面凭据变更时，即使停在本页也立即刷新顶部卡片
    this._busCb = function (evt) {
      if (evt && evt.from === 'config') return // 本页已通过 onShow 与延迟补刷刷新，避免重复请求
      if (app.globalData && app.globalData.logged) self.refreshConfig()
    }
    app.on('bindChanged', this._busCb)
    app.on('configChanged', this._busCb)
  },
  onUnload: function () {
    if (this._authCb) app.offAuthChange(this._authCb)
    if (this._busCb) { app.off('bindChanged', this._busCb); app.off('configChanged', this._busCb) }
  },

  onShow: function () {
    app.playSplash(this)
    if (typeof this.getTabBar === 'function' && this.getTabBar()) {
      this.getTabBar().setData({ active: 2 })
    }
    const logged = !!(app.globalData && app.globalData.logged)
    this.setData({ logged: logged })
    if (!logged) {
      // 退出登录后清空所有敏感数据，避免残留显示
      this.setData({
        configured: false, configMask: null, maskDisplay: '', tokenExpireDisplay: '', sourceLabel: '',
        credInvalid: false, credInvalidDetail: '',
        harText: '', harCharCount: 0, harPreview: null,
        miniToken: '', miniTokenCount: 0, miniMeta: null, miniCandidates: [],
        harBoxes: { box1: '', box2: '', canEdit: false },
        harBoxEditing: false
      })
      return
    }
    this.loadHarBoxes()
    this.refreshConfig()

    // 读取剪贴板回填的滑块结果（15 分钟内有效）
    try {
      const g = wx.getStorageSync('lynk_geetest_result')
      const gAt = wx.getStorageSync('lynk_geetest_at') || 0
      if (g && Date.now() - gAt < 15 * 60 * 1000) {
        self.setData({ geetestText: g, geetestCharCount: g.length })
        wx.removeStorageSync('lynk_geetest_result')
      }
    } catch (e) {}
  },

  // 刷新账号页顶部凭据卡片（可被登录/导入成功、绑定状态变化事件随时调用）
  refreshConfig: function () {
    const self = this
    return api.getConfig().then(function (cfg) {
      const src = (cfg && cfg.source) || ''
      self.setData({
        configured: !!(cfg && cfg.configured),
        configMask: cfg,
        maskDisplay: (cfg && cfg.refreshExpireAt)
          ? (fmtTime(cfg.refreshExpireAt) + (cfg.refreshRemainDays != null ? '（剩 ' + cfg.refreshRemainDays + ' 天）' : ''))
          : ((String(src || '').indexOf('miniprogram') === 0 || src === 'pc-bind-har') ? '未含 refreshToken（失效需重新导入）' : ''),
        tokenExpireDisplay: (cfg && cfg.expireAt) ? fmtTime(cfg.expireAt) : '',
        sourceLabel: src === 'pc-bind-har' ? '电脑绑定（HAR）'
          : (src === 'import-login-har' ? 'HAR 导入'
            : (src === 'sms-code-login' ? '短信验证码'
              : (src === 'miniprogram-token' ? '小程序凭据（Token）'
                : (src === 'miniprogram-har' ? '小程序凭据（HAR）' : '')))),
        credInvalid: !!(cfg && cfg.credInvalid),
        credInvalidDetail: (cfg && cfg.credInvalidDetail) || ''
      })
      return cfg
    }).catch(function (e) { util.softLoadFail(self, e, 'config'); return null })
  },

  // 凭据变更统一刷新：本页立即刷新 + 广播其他页面 + 延迟补刷一次防云函数写入时序
  afterConfigChanged: function () {
    const self = this
    this.onShow()
    app.emit('configChanged', { from: 'config' })
    setTimeout(function () {
      if (app.globalData && app.globalData.logged) self.refreshConfig()
    }, 600)
  },

  // 微信登录门禁
  requireLogin: function () {
    if (!(app.globalData && app.globalData.logged)) {
      wx.showToast({ title: '请先在「我的」页微信登录', icon: 'none' })
      return false
    }
    return true
  },

  switchMode: function (e) {
    const mode = e.currentTarget.dataset.mode === 'har' ? 'har' : 'sms'
    this.setData({ loginMode: mode })
  },

  goMine: function () { wx.switchTab({ url: '/pages/mine/mine' }) },
  goConsole: function () { wx.switchTab({ url: '/pages/index/index' }) },
  goBind: function () { wx.navigateTo({ url: '/pages/bind/bind' }) },

  // ================= 方式①短信 =================
  onMobile: function (e) {
    const v = (e.detail.value || '').replace(/\D/g, '')
    this.setData({ mobile: v, smsSent: false })
  },
  onGeetest: function (e) {
    const v = e.detail.value || ''
    this.setData({ geetestText: v, geetestCharCount: v.length })
  },
  onCode: function (e) {
    this.setData({ code: (e.detail.value || '').replace(/\D/g, '') })
  },

  // 敏感操作前统一征得个人信息处理单独同意
  withPrivacyConsent: function (scene, fn) {
    const self = this
    app.requestPrivacyConsent(scene).then(function (ok) {
      if (!ok) return
      fn.call(self)
    })
  },

  startCaptcha: function () {
    if (!this.requireLogin()) return
    const mobile = (this.data.mobile || '').trim()
    if (!/^1\d{10}$/.test(mobile)) {
      wx.showToast({ title: '请输入 11 位手机号', icon: 'none' }); return
    }
    this.withPrivacyConsent('短信验证码登录', this._startCaptcha)
  },

  _startCaptcha: function () {
    const self = this
    const mobile = (this.data.mobile || '').trim()
    this.setData({ busy: true, smsSent: false })
    wx.showLoading({ title: '获取安全验证…' })
    api.smsStart(mobile).then(function (r) {
      wx.hideLoading()
      self.setData({ busy: false, mobileMask: r.mobile })
      if (r.deviceId) self.setData({ deviceId: r.deviceId })
      if (!r.captchaUrl) {
        wx.showToast({ title: '滑块地址获取失败', icon: 'none' }); return
      }
      self.copyCaptchaLink(r.captchaUrl, false)
    }).catch(function (e) {
      wx.hideLoading()
      self.setData({ busy: false })
      wx.showModal({
        title: '安全验证获取失败',
        content: (e && (e.msg || e.message)) || '请稍后重试',
        showCancel: false
      })
    })
  },

  copyCaptchaLink: function (url, silent) {
    const self = this
    const u = url || this.data.captchaUrl
    if (!u) {
      wx.showToast({ title: '请先获取验证链接', icon: 'none' }); return
    }
    wx.setClipboardData({
      data: u,
      success: function () {
        self.setData({ captchaUrl: u })
        if (silent) {
          wx.showToast({ title: '验证链接已复制', icon: 'success' })
          return
        }
        wx.showModal({
          title: '请在浏览器完成安全验证',
          content: '验证链接已复制。请打开手机浏览器粘贴访问，完成滑块后结果会自动复制；回到本页点「粘贴滑块结果」即可。',
          confirmText: '知道了',
          showCancel: false
        })
      },
      fail: function () {
        self.setData({ captchaUrl: u, showLink: true })
        wx.showModal({
          title: '请手动复制验证链接',
          content: '长按页面下方链接复制，再用浏览器打开完成滑块。',
          showCancel: false
        })
      }
    })
  },

  toggleLink: function () {
    this.setData({ showLink: !this.data.showLink })
  },

  refreshCaptchaLink: function () {
    const self = this
    wx.showLoading({ title: '刷新链接…' })
    api.getCaptchaHtml().then(function (r) {
      wx.hideLoading()
      if (!r || !r.captchaUrl) {
        wx.showToast({ title: '请先重新获取安全验证', icon: 'none' }); return
      }
      self.copyCaptchaLink(r.captchaUrl, true)
    }).catch(function (e) {
      wx.hideLoading()
      wx.showModal({
        title: '刷新失败',
        content: (e && (e.msg || e.message)) || '请重新获取安全验证',
        showCancel: false
      })
    })
  },

  pasteGeetest: function () {
    const self = this
    wx.getClipboardData({
      success: function (res) {
        const v = (res.data || '').trim()
        if (!v) { wx.showToast({ title: '剪贴板为空', icon: 'none' }); return }
        self.setData({ geetestText: v, geetestCharCount: v.length })
        wx.showToast({ title: '已粘贴滑块结果', icon: 'success' })
      },
      fail: function () { wx.showToast({ title: '读取失败，请长按输入框粘贴', icon: 'none' }) }
    })
  },

  clearGeetest: function () {
    this.setData({ geetestText: '', geetestCharCount: 0, smsSent: false })
  },

  sendSms: function () {
    if (!this.requireLogin()) return
    const g = (this.data.geetestText || '').trim()
    if (!g) { wx.showToast({ title: '请先完成滑块验证', icon: 'none' }); return }
    this.withPrivacyConsent('短信验证码登录', this._sendSms)
  },

  _sendSms: function () {
    const self = this
    const g = (this.data.geetestText || '').trim()
    this.setData({ smsSending: true })
    wx.showLoading({ title: '校验并发送…' })
    api.smsVerify(this.data.mobile, this.data.deviceId, g).then(function () {
      wx.hideLoading()
      self.setData({ smsSending: false, smsSent: true })
      wx.showToast({ title: '验证码已发送', icon: 'success' })
    }).catch(function (e) {
      wx.hideLoading()
      self.setData({ smsSending: false, smsSent: false })
      wx.showModal({
        title: '发送失败',
        content: (e && (e.msg || e.message)) || '请重新完成滑块验证后重试',
        showCancel: false
      })
    })
  },

  login: function () {
    if (!this.requireLogin()) return
    const code = (this.data.code || '').trim()
    if (!code) { wx.showToast({ title: '请输入验证码', icon: 'none' }); return }
    this.withPrivacyConsent('登录并保存领克账号凭据', this._login)
  },

  _login: function () {
    const self = this
    const code = (this.data.code || '').trim()
    this.setData({ logging: true })
    wx.showLoading({ title: '登录中…' })
    api.smsLogin(this.data.mobile, this.data.deviceId, code).then(function () {
      wx.hideLoading()
      self.setData({ logging: false, configured: true, code: '', geetestText: '', geetestCharCount: 0, smsSent: false })
      wx.showToast({ title: '登录成功，凭据已保存', icon: 'success' })
      self.afterConfigChanged()
    }).catch(function (e) {
      wx.hideLoading()
      self.setData({ logging: false })
      wx.showModal({
        title: '登录失败',
        content: (e && (e.msg || e.message)) || '验证码错误或已过期，请重试',
        showCancel: false
      })
    })
  },

  // ================= 方式②HAR 导入 =================
  onHarText: function (e) {
    const v = e.detail.value || ''
    this.setData({ harText: v, harCharCount: v.length, harPreview: null })
  },

  // 从聊天会话选择 .har 文件并读取文本
  chooseHarFile: function () {
    if (!this.requireLogin()) return
    this.withPrivacyConsent('导入登录 HAR', this._chooseHarFile)
  },

  _chooseHarFile: function () {
    const self = this
    wx.chooseMessageFile({
      count: 1,
      type: 'file',
      extension: ['har'],
      success: function (res) {
        const f = res.tempFiles && res.tempFiles[0]
        if (!f) return
        wx.showLoading({ title: '读取 HAR…' })
        wx.getFileSystemManager().readFile({
          filePath: f.path,
          encoding: 'utf8',
          success: function (rr) {
            wx.hideLoading()
            const text = rr.data || ''
            self.setData({ harText: text, harCharCount: text.length, harPreview: null })
            wx.showToast({ title: '已载入 HAR，请点解析', icon: 'success' })
          },
          fail: function () {
            wx.hideLoading()
            wx.showToast({ title: '读取失败，请改用粘贴', icon: 'none' })
          }
        })
      },
      fail: function () {}
    })
  },

  // 前端解析 HAR：按有效期最长选凭据 + 检测有效性，有效则自动覆盖旧凭据
  parseHar: function () {
    if (!this.requireLogin()) return
    const text = (this.data.harText || '').trim()
    if (!text) { wx.showToast({ title: '请先选择或粘贴 HAR', icon: 'none' }); return }
    this.withPrivacyConsent('解析并保存登录 HAR 中的凭据', this._parseHar)
  },

  _parseHar: function () {
    const self = this
    const text = (this.data.harText || '').trim()
    this.setData({ harParsing: true })
    // 非 JSON：按粘贴 token 处理，由云端自动识别 APP / 小程序凭据
    if (text.charAt(0) !== '{') {
      // 保留服务端签发形态：bearer<token> 按 APP 凭据路径执行，裸 UUID 按小程序凭据路径执行
      let tok = text
      if (!/^bearer\s*[0-9a-f-]{8,}/i.test(tok) && !har.isUuidLike(tok)) {
        const m = text.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i)
        if (m) tok = m[0]
      }
      tok = tok.trim()
      if (tok.length < 16 || tok.length > 4096 || /\s/.test(tok)) {
        this.setData({ harParsing: false })
        wx.showModal({ title: '无法识别', content: '请粘贴小程序/APP HAR JSON，或粘贴登录 token（UUID / bearer<token>）', showCancel: false })
        return
      }
      this.setData({ harParsing: true })
      api.importCredential({ token: tok }).then(function (res) {
        self.setData({ harParsing: false, configured: true, harText: '', harCharCount: 0, harPreview: null })
        wx.showToast({ title: (res && res.source && String(res.source).indexOf('miniprogram') === 0)
          ? '已导入小程序凭据' : '已导入凭据', icon: 'success' })
        self.afterConfigChanged()
      }).catch(function (e) {
        self.setData({ harParsing: false })
        wx.showModal({ title: '导入失败', content: (e && (e.msg || e.message)) || '凭据校验未通过', showCancel: false })
      })
      return
    }
    let r
    try {
      r = har.parseCredentialHar(text)
    } catch (e) {
      this.setData({ harParsing: false, harPreview: null })
      wx.showModal({
        title: 'HAR 解析失败',
        content: (e && e.message) || '请确认是手机领克APP或领克小程序导出的登录 HAR',
        showCancel: false
      })
      return
    }
    const t = r.tokens
    const preview = {
      source: r.loginUrl,
      sourceLabel: r.sourceLabel || (r.source === 'miniprogram-har' ? '小程序 HAR' : 'APP HAR'),
      entries: r.entries,
      candidates: r.candidates,
      usedRefresh: r.usedRefresh,
      pickedLongest: r.pickedLongest,
      valid: !!r.valid,
      validReason: r.validReason || '',
      tokenMask: har.mask(t.token),
      refreshMask: har.mask(t.refreshToken),
      deviceId: t.deviceId || '-',
      accountId: t.accountId || '-',
      mobile: har.maskMobile(t.mobile) || '-',
      displayName: t.displayName || '-',
      expireText: t.expireAtMs ? fmtTime(t.expireAtMs) : '-',
      refreshExpireText: t.refreshExpireAtMs ? fmtTime(t.refreshExpireAtMs) : '-',
      _tokens: t
    }
    this.setData({ harParsing: false, harPreview: preview })
    // 有效性检测：无效拒绝覆盖；有效则自动覆盖已有凭据并刷新
    if (!r.valid) {
      wx.showModal({
        title: 'HAR 已失效，未覆盖现有凭据',
        content: r.validReason || '该 HAR 中的凭据已过期，请用手机领克APP重新登录后重新导出 HAR。',
        showCancel: false
      })
      return
    }
    wx.showModal({
      title: '检测到有效凭据',
      content: '已自动选取有效期最长的一份（到期 ' + preview.refreshExpireText + '），将覆盖当前凭据并刷新控制台。',
      confirmText: '确认覆盖',
      cancelText: '暂不覆盖',
      success: (res) => {
        if (res.confirm) this._doImport(t)
      }
    })
  },

  // 实际导入并保存凭据（供自动覆盖与手动确认共用）
  _doImport: function (tokens) {
    if (!this.requireLogin()) return
    this.withPrivacyConsent('保存领克账号凭据', function () { this._doImportNow(tokens) })
  },

  _doImportNow: function (tokens) {
    const self = this
    this.setData({ harImporting: true })
    wx.showLoading({ title: '覆盖中…' })
    api.importCredential(tokens).then(function (res) {
      wx.hideLoading()
      self.setData({ harImporting: false, configured: true, harText: '', harCharCount: 0, harPreview: null })
      wx.showToast({ title: (res && res.source && String(res.source).indexOf('miniprogram') === 0)
        ? '已导入小程序凭据' : '已导入 APP 凭据', icon: 'success' })
      // 刷新账号页顶部卡片 + 控制台状态
      self.afterConfigChanged()
    }).catch(function (e) {
      wx.hideLoading()
      self.setData({ harImporting: false })
      wx.showModal({
        title: '覆盖失败',
        content: (e && (e.msg || e.message)) || '请稍后重试',
        showCancel: false
      })
    })
  },

  clearHar: function () {
    this.setData({ harText: '', harCharCount: 0, harPreview: null })
  },

  // 手动确认导入（自动覆盖弹窗取消后，仍可在这里手动覆盖）
  importHar: function () {
    if (!this.requireLogin()) return
    const p = this.data.harPreview
    if (!p || !p._tokens || !p._tokens.token) {
      wx.showToast({ title: '请先解析 HAR', icon: 'none' }); return
    }
    if (!p.valid) {
      wx.showToast({ title: '该 HAR 已失效，不能覆盖', icon: 'none' }); return
    }
    this._doImport(p._tokens)
  },

  // ================= 方式③小程序登录凭据 =================
  onMiniToken: function (e) {
    const v = e.detail.value || ''
    this.setData({ miniToken: v, miniTokenCount: v.length, miniMeta: null, miniCandidates: [] })
  },

  chooseMiniHarFile: function () {
    if (!this.requireLogin()) return
    this.withPrivacyConsent('解析小程序登录 HAR', this._chooseMiniHarFile)
  },

  _chooseMiniHarFile: function () {
    const self = this
    wx.chooseMessageFile({
      count: 1,
      type: 'file',
      extension: ['har'],
      success: function (res) {
        const f = res.tempFiles && res.tempFiles[0]
        if (!f) return
        wx.showLoading({ title: '读取小程序 HAR…' })
        wx.getFileSystemManager().readFile({
          filePath: f.path,
          encoding: 'utf8',
          success: function (rr) {
            wx.hideLoading()
            const text = rr.data || ''
            self.setData({ miniToken: text, miniTokenCount: text.length, miniMeta: null })
            try {
              const p = har.parseMiniProgramHar(text)
              self.setData({
                miniToken: p.token,
                miniTokenCount: p.token.length,
                miniMeta: { source: '小程序 HAR', tokenMask: p.tokenMask,
                  mobile: har.maskMobile(p.mobile) || '-', displayName: p.displayName || '-', userId: p.userId || '-',
                  count: p.candidateCount || 1, renewable: !!(p.refreshToken && p.deviceId) },
                miniCandidates: p.candidates || []
              })
              wx.showToast({ title: '已解析出小程序 token', icon: 'success' })
            } catch (e) {
              wx.showModal({
                title: 'HAR 解析失败',
                content: (e && e.message) || '未找到小程序登录 token，可直接粘贴 token 再导入',
                showCancel: false
              })
            }
          },
          fail: function () {
            wx.hideLoading()
            wx.showToast({ title: '读取失败，请改用粘贴', icon: 'none' })
          }
        })
      },
      fail: function () {}
    })
  },

  // 输入归一化：HAR JSON 或裸 token / bearer<token>（也兼容复制的一段文本里含 UUID）
  _normalizeMiniInput: function (text) {
    const t = String(text || '').trim()
    if (!t) return { ok: false, msg: '请粘贴小程序登录 token 或小程序 HAR' }
    if (t.charAt(0) === '{') {
      const r = har.parseMiniProgramHar(t)
      return { ok: true, token: r.token, source: 'miniprogram-har',
        mobile: r.mobile || '', displayName: r.displayName || '', userId: r.userId || '',
        refreshToken: r.refreshToken || '', deviceId: r.deviceId || '',
        expireAt: r.expireAt || 0, refreshExpireAt: r.refreshExpireAt || 0,
        candidates: r.candidates || [],
        meta: { source: '小程序 HAR', tokenMask: r.tokenMask,
          mobile: har.maskMobile(r.mobile) || '-', displayName: r.displayName || '-', userId: r.userId || '-',
          count: r.candidateCount || 1, renewable: !!(r.refreshToken && r.deviceId) } }
    }
    // 保留服务端签发形态：bearer<token> 按 APP 凭据路径执行，裸 UUID 按小程序凭据路径执行
    let tok = t
    if (!/^bearer\s*[0-9a-f-]{8,}/i.test(tok) && !har.isUuidLike(tok)) {
      const m = t.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i)
      if (m) tok = m[0]
    }
    tok = tok.trim()
    if (tok.length < 16 || tok.length > 4096 || /\s/.test(tok)) {
      return { ok: false, msg: '未识别到有效的小程序登录 token（应为裸 UUID 或 bearer<token>）' }
    }
    return { ok: true, token: tok, source: 'miniprogram-token',
      meta: { source: '粘贴 Token', tokenMask: har.mask(tok), mobile: '-', displayName: '-', userId: '-' } }
  },

  importMiniToken: function () {
    if (!this.requireLogin()) return
    const text = (this.data.miniToken || '').trim()
    if (!text) { wx.showToast({ title: '请粘贴小程序登录 token 或选择 HAR', icon: 'none' }); return }
    this.withPrivacyConsent('导入小程序登录凭据', this._importMiniToken)
  },

  _importMiniToken: function () {
    const self = this
    let parsed
    try { parsed = this._normalizeMiniInput(this.data.miniToken) } catch (e) {
      parsed = { ok: false, msg: (e && e.message) || '输入解析失败' }
    }
    if (!parsed.ok) {
      self.setData({ miniParsing: false })
      wx.showModal({ title: '无法导入', content: parsed.msg || '请输入有效的小程序登录 token', showCancel: false })
      return
    }
    if (parsed.meta) self.setData({ miniMeta: parsed.meta })
    this.setData({ miniImporting: true })
    wx.showLoading({ title: '校验并导入…' })
    api.importMiniProgramToken({
      token: parsed.token, source: parsed.source,
      candidates: parsed.candidates || self.data.miniCandidates || [],
      refreshToken: parsed.refreshToken || '', deviceId: parsed.deviceId || '',
      expireAt: parsed.expireAt || 0, refreshExpireAt: parsed.refreshExpireAt || 0,
      mobile: parsed.mobile || '', displayName: parsed.displayName || '', userId: parsed.userId || ''
    }).then(function (r) {
      wx.hideLoading()
      self.setData({ miniImporting: false, configured: true, miniToken: '', miniTokenCount: 0, miniMeta: null, miniCandidates: [] })
      wx.showToast({ title: (r && r.refreshed) ? '已续期并导入小程序凭据' : '小程序凭据已导入', icon: 'success' })
      self.afterConfigChanged()
      if (r && r.warning) {
        setTimeout(function () {
          wx.showModal({ title: '提示', content: '凭据已保存，但云端探测返回：' + r.warning, showCancel: false })
        }, 300)
      }
    }).catch(function (e) {
      wx.hideLoading()
      self.setData({ miniImporting: false })
      wx.showModal({
        title: '导入失败',
        content: (e && (e.msg || e.message)) || '小程序登录凭据无效或已过期，请重新获取',
        showCancel: false
      })
    })
  },

  clearMiniToken: function () {
    this.setData({ miniToken: '', miniTokenCount: 0, miniMeta: null, miniCandidates: [] })
  },

  // ================= HAR 导入区两个全局展示框 =================
  loadHarBoxes: function () {
    const self = this
    api.getHarBoxes().then(function (r) {
      self.setData({ harBoxes: r || { box1: '', box2: '', canEdit: false } })
    }).catch(function (e) { util.softLoadFail(self, e, 'config') })
  },

  editHarBoxes: function () {
    const b = this.data.harBoxes || {}
    if (!b.canEdit) { wx.showToast({ title: '仅管理员可编辑', icon: 'none' }); return }
    this.setData({
      harBoxEditing: true,
      harBox1Draft: b.box1 || '',
      harBox2Draft: b.box2 || ''
    })
  },

  onHarBox1Input: function (e) { this.setData({ harBox1Draft: e.detail.value || '' }) },
  onHarBox2Input: function (e) { this.setData({ harBox2Draft: e.detail.value || '' }) },

  cancelHarBoxes: function () {
    if (this.data.harBoxSaving) return
    this.setData({ harBoxEditing: false })
  },

  saveHarBoxes: function () {
    const self = this
    const box1 = this.data.harBox1Draft || ''
    const box2 = this.data.harBox2Draft || ''
    this.setData({ harBoxSaving: true })
    api.saveHarBoxes(box1, box2).then(function (r) {
      self.setData({
        harBoxSaving: false,
        harBoxEditing: false,
        harBoxes: {
          box1: (r && r.box1) || '',
          box2: (r && r.box2) || '',
          canEdit: true
        }
      })
      wx.showToast({ title: '已保存', icon: 'success' })
    }).catch(function (e) {
      self.setData({ harBoxSaving: false })
      wx.showModal({
        title: '保存失败',
        content: (e && (e.msg || e.message)) || '请稍后重试',
        showCancel: false
      })
    })
  },

  copyHarBox2: function () {
    const text = (this.data.harBoxes && this.data.harBoxes.box2) || ''
    if (!text) { wx.showToast({ title: '暂无可复制内容', icon: 'none' }); return }
    wx.setClipboardData({
      data: text,
      success: function () { wx.showToast({ title: '已复制', icon: 'success' }) },
      fail: function () { wx.showToast({ title: '复制失败，请长按内容复制', icon: 'none' }) }
    })
  },

  toggleSmsGuide: function () {
    this.setData({ smsGuideExpanded: !this.data.smsGuideExpanded })
  },
  toggleHarBoxes: function () {
    this.setData({ harBoxesExpanded: !this.data.harBoxesExpanded })
  },
  quickLogin: function () { app.quickLogin('微信登录与身份识别') }
})
