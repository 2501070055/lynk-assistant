// 定时任务面板（纯展示）：由 items 数据驱动六组任务的时间选择与开关
// items: [{ kind, label, desc, time, enabled }]
Component({
  options: { styleIsolation: 'apply-shared' },
  properties: {
    items: { type: Array, value: [] }
  },
  methods: {
    onToggle: function (e) {
      const kind = (e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.kind) || ''
      this.triggerEvent('toggle', { kind: kind })
    },
    onTimeChange: function (e) {
      const kind = (e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.kind) || ''
      const value = (e && e.detail && e.detail.value) || ''
      this.triggerEvent('timechange', { kind: kind, value: value })
    }
  }
})
