// components/task-row/index.js — 每日任务行（数据驱动渲染）
// 属性 item 见 utils/dashboard-format.js buildTaskRows；点击按钮触发 action 事件 detail = { kind }。
Component({
  options: { styleIsolation: 'apply-shared' },
  properties: {
    item: { type: Object, value: {} }
  },
  methods: {
    onTap: function () {
      const item = this.data.item || {}
      if (item.disabled) return
      this.triggerEvent('action', { kind: item.kind })
    }
  }
})
