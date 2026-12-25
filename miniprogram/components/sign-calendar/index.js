// 月度签到日历组件（纯展示）：已签 / 已补签 / 漏签可补 / 今日 / 未来
// 数据由首页统一用 dashboard 聚合结果填充，组件只负责渲染与转发交互事件。
Component({
  options: { styleIsolation: 'apply-shared' },
  properties: {
    title: { type: String, value: '' },
    weekdays: { type: Array, value: ['一', '二', '三', '四', '五', '六', '日'] },
    cells: { type: Array, value: [] },
    signedCount: { type: Number, value: 0 },
    missedCount: { type: Number, value: 0 },
    loading: { type: Boolean, value: false },
    error: { type: String, value: '' },
    isCurrent: { type: Boolean, value: true },
    canPrev: { type: Boolean, value: false },
    canNext: { type: Boolean, value: false }
  },
  methods: {
    onPrev: function () { this.triggerEvent('prev') },
    onNext: function () { this.triggerEvent('next') },
    onBack: function () { this.triggerEvent('back') },
    onReload: function () { this.triggerEvent('reload') },
    onDayTap: function (e) {
      const ds = (e && e.currentTarget && e.currentTarget.dataset) || {}
      this.triggerEvent('daytap', {
        date: ds.date || '',
        signed: !!ds.signed,
        missed: !!ds.missed,
        today: !!ds.today,
        future: !!ds.future,
        supplemented: !!ds.supplemented
      })
    }
  }
})
