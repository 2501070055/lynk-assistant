// pages/declaration/declaration.js — 使用声明与隐私说明（独立合规页）
// 从「我的」页迁出：正文完整展示 + 同意状态与撤回入口（仅撤回 / 撤回并删除数据）。
const app = getApp()

Page({
  data: {
    splashShow: false,
    consentGiven: false
  },

  onLoad: function () {},

  onShow: function () {
    app.playSplash(this)
    this.setData({ consentGiven: app.hasPrivacyConsent() })
  },

  // 仅撤回同意：删除云端同意记录并清除本机缓存，保留已保存的账号凭据与任务数据
  withdrawConsentOnly: function () {
    if (!this.data.consentGiven) { wx.showToast({ title: '尚未记录同意', icon: 'none' }); return }
    const self = this
    wx.showModal({
      title: '仅撤回同意',
      content: '撤回后仅删除云端同意记录并清除本机同意状态，不会删除已保存的领克凭据、任务历史、邮箱配置或定时任务；再次提交敏感信息或使用相关功能时，会重新征询你的同意。确认撤回吗？',
      confirmText: '确认撤回',
      cancelText: '取消',
      success: function (res) {
        if (!res || !res.confirm) return
        wx.showLoading({ title: '撤回中…' })
        app.withdrawConsentOnly().then(function (ok) {
          wx.hideLoading()
          if (!ok) {
            wx.showModal({ title: '撤回失败', content: '请检查网络后重试', showCancel: false })
            return
          }
          self.setData({ consentGiven: false })
          wx.showToast({ title: '已撤回同意', icon: 'success' })
        })
      }
    })
  },

  // 撤回同意并删除数据：跳转到「我的」页并自动弹出自助注销确认框（需输入确认文案）
  withdrawConsent: function () {
    if (!this.data.consentGiven) { wx.showToast({ title: '尚未记录同意', icon: 'none' }); return }
    app.globalData.pendingDeleteModal = true
    wx.switchTab({ url: '/pages/mine/mine' })
  }
})
