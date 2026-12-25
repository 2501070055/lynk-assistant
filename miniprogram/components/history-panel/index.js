// components/history-panel/index.js — 可折叠历史记录面板
// 属性见 utils/dashboard-format.js buildHistorySections；点击折叠头触发 toggle 事件 detail = { kind }。
Component({
  options: { styleIsolation: 'apply-shared' },
  properties: {
    kind: { type: String, value: '' },
    title: { type: String, value: '' },
    countText: { type: String, value: '' },
    expanded: { type: Boolean, value: false },
    items: { type: Array, value: [] },
    emptyText: { type: String, value: '暂无记录' }
  },
  methods: {
    onToggle: function () {
      this.triggerEvent('toggle', { kind: this.data.kind })
    }
  }
})
