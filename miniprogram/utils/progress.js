// 领克任务进度解析（纯函数，无页面/网络依赖，可单独复用与测试）
// 负责把任务中心返回的各种 process 形态换算成「当前值 / 目标值 / 百分比 / 是否完成」。

// 从任务名称里提取目标值：如「连续签到7天」→7、「本月签到到25天」→25
function targetFromName(name) {
  const m = String(name || '').match(/(\d+(?:\.\d+)?)\s*(?:天|次|个|篇|条|级|回)/)
  return m ? Number(m[1]) : 0
}

// 「连续签到N天」任务的分子要用账号状态里的连续签到天数，
// 而不是任务接口返回的 process（该值可能是历史累计，会虚高到 361）。
function taskCurrent(process, name, continueDays) {
  if (/连续签到/.test(String(name || '')) && continueDays != null && continueDays !== '') {
    const d = Number(continueDays)
    if (isFinite(d) && d >= 0) return d
  }
  return process
}

// 把领克任务进度字段解析成百分比
// 关键：process 是「已完成数量」（如 3），目标值写在任务名称里（如「连续签到7天」），
//       不能把纯数字当成状态枚举，否则 3/12/34 都会被误判为 100%。
function parseProgress(process, name) {
  if (process == null) return { percent: 0, done: false }
  if (typeof process === 'boolean') return process ? { percent: 100, done: true } : { percent: 0, done: false }
  if (typeof process === 'object') {
    const src = process
    const keys = ['taskProcess', 'process', 'progress', 'progressValue', 'percent', 'percentage',
      'value', 'current', 'num', 'count', 'finished', 'completed', 'done', 'status', 'state']
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]
      if (src[k] != null && typeof src[k] !== 'object') {
        if (k === 'progress' || k === 'progressValue' || k === 'percent' || k === 'percentage') {
          const n = Number(src[k])
          if (!isNaN(n)) {
            const p = Math.min(100, Math.max(0, Math.round(n <= 1 ? n * 100 : n)))
            return { percent: p, done: p >= 100 }
          }
        }
        if ((k === 'current' || k === 'num' || k === 'count' || k === 'finished' || k === 'completed' || k === 'value' || k === 'progressValue') && src.total != null) {
          return parseProgress(String(src[k]) + '/' + String(src.total), name)
        }
        return parseProgress(src[k], name)
      }
    }
    return { percent: 0, done: false }
  }
  const v = String(process).trim()
  if (!v) return { percent: 0, done: false }

  // 完成态文案（先排除「未完成 / 去完成 / 进行中」等否定词）
  const negative = /未完成|未领取|未达成|未开始|去完成|去领取|待完成|待领取|进行中|进行/i.test(v)
  if (!negative && /已完成|已领取|已达成|已结束|已签|完成|领取|done|finish|complete|received|claimed/i.test(v)) {
    return { percent: 100, done: true }
  }

  // 分数：1/3、1 次 / 共 3 次、1／3
  const frac = v.match(/(\d+(?:\.\d+)?)\s*[次天]?\s*[\/／]\s*(?:共\s*)?(\d+(?:\.\d+)?)/)
  if (frac) {
    const cur = Number(frac[1]), total = Number(frac[2])
    if (total > 0) {
      const pct = Math.min(100, Math.max(0, Math.round(cur / total * 100)))
      return { percent: pct, done: cur >= total }
    }
  }

  // 百分比：50%、进度 60%
  const pctm = v.match(/(\d+(?:\.\d+)?)\s*%/)
  if (pctm) {
    const n = Math.min(100, Math.max(0, Math.round(Number(pctm[1]))))
    return { percent: n, done: n >= 100 }
  }

  // 纯数字：优先用任务名称里的目标值计算（3/7=43%）；无目标时按 0~1 比例或状态枚举兜底
  if (/^\d+(?:\.\d+)?$/.test(v)) {
    const n = Number(v)
    if (n <= 0) return { percent: 0, done: false }
    const target = targetFromName(name)
    if (target > 0) {
      const pct = Math.min(100, Math.max(0, Math.round(n / target * 100)))
      return { percent: pct, done: n >= target }
    }
    if (n < 1) {
      const p = Math.min(100, Math.max(0, Math.round(n * 100)))
      return { percent: p, done: n >= 1 }
    }
    return { percent: 100, done: true }
  }

  return { percent: 0, done: false }
}

// 从各种 process 形式里取出数字分子（分数取分子、百分比按目标换算、完成文案按满额）
function toCount(process, name) {
  if (typeof process === 'number') return isFinite(process) ? process : 0
  if (typeof process === 'boolean') return process ? 1 : 0
  if (process == null) return 0
  const v = String(process).trim()
  if (!v) return 0
  const target = targetFromName(name)
  const negative = /未完成|未领取|未达成|未开始|去完成|去领取|待完成|待领取|进行中|进行/i.test(v)
  if (!negative && /已完成|已领取|已达成|已结束|已签|完成|领取|done|finish|complete|received|claimed/i.test(v)) {
    return target > 0 ? target : 1
  }
  const frac = v.match(/(\d+(?:\.\d+)?)\s*[次天]?\s*[\/／]\s*(?:共\s*)?(\d+(?:\.\d+)?)/)
  if (frac) return Number(frac[1])
  const pctm = v.match(/(\d+(?:\.\d+)?)\s*%/)
  if (pctm) return target > 0 ? Math.round(Number(pctm[1]) / 100 * target) : Number(pctm[1])
  const num = v.match(/^(\d+(?:\.\d+)?)/)
  return num ? Number(num[1]) : 0
}

// 循环进度：满一轮后从 1 重新开始（仅用于连续签到这类可重复领奖的任务）。
// 连续签到7天：第7天→7/7(100%)，第8天→1/7(14%)，第14天→7/7(100%)。
function cyclicProgress(count, target) {
  if (!(target > 0)) return null
  const i = Math.floor(Number(count) || 0)
  if (i <= 0) return { current: 0, percent: 0, done: false }
  const phase = ((i - 1) % target) + 1
  return {
    current: phase,
    percent: Math.min(100, Math.max(0, Math.round(phase / target * 100))),
    done: phase >= target
  }
}

// 自然周期进度：按自然月 / 自然季度内已签天数累计，达到目标后封顶保持 100%，
// 不按目标取模回绕；分子由云端按周期统计，跨月 / 跨季度时自然归零重算。
// 本月度签到25天：第25天→25/25(100%)，第26~31天仍 25/25(100%)，次月1日重新从 0 起算。
function periodProgress(count, target) {
  if (!(target > 0)) return null
  const i = Math.max(0, Math.floor(Number(count) || 0))
  const cur = Math.min(i, target)
  return {
    current: cur,
    percent: Math.min(100, Math.max(0, Math.round(cur / target * 100))),
    done: i >= target
  }
}

// 判断任务的进度维度：
//  - quarter：本季度签到 N 天 → 按自然季度已签天数累计，满 N 天保持 100%（季度切换清零重算）
//  - month  ：本月度签到 N 天 → 按自然月已签天数累计，满 N 天保持 100%（月份切换清零重算）
//  - cycle  ：连续签到 N 天（含 7/365）→ 按累计连续天数对 N 取模循环
function taskCycleKind(name) {
  const n = String(name || '')
  if (/季度/.test(n)) return 'quarter'
  if (/月/.test(n)) return 'month'
  return 'cycle'
}

module.exports = {
  targetFromName: targetFromName,
  taskCurrent: taskCurrent,
  parseProgress: parseProgress,
  toCount: toCount,
  cyclicProgress: cyclicProgress,
  periodProgress: periodProgress,
  taskCycleKind: taskCycleKind
}
