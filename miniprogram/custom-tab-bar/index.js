// 自定义 tabBar（dock 栏）
// 设计：液态玻璃底座 + 主色选中态 + 顶部 2rpx 指示条，尊重安全区。
Component({
  data: {
    active: 0,
    list: [
      { pagePath: '/pages/index/index', text: '控制台', icon: 'dashboard' },
      { pagePath: '/pages/notice/notice', text: '通知', icon: 'bell' },
      { pagePath: '/pages/config/config', text: '账号', icon: 'setting' },
      { pagePath: '/pages/mine/mine', text: '我的', icon: 'user' }
    ]
  },
  methods: {
    onTap: function (e) {
      const idx = e.currentTarget.dataset.index
      const url = this.data.list[idx].pagePath
      if (idx === this.data.active) return
      wx.switchTab({ url: url })
    }
  }
})
