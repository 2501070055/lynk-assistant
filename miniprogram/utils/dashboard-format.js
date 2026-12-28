// 控制台数据格式化：把云函数返回（dashboard 聚合或单项接口）统一转成页面字段
// 所有函数均为纯函数，便于首页单项加载与聚合加载共用，也便于独立测试。
const util = require('./util.js')
const progress = require('./progress.js')

function pad2(n) { return n < 10 ? '0' + n : '' + n }

// 北京时间年月日（小程序运行环境时区不固定，统一 +8 取 UTC 字段）
function bjYMD(ts) {
  const d = new Date((ts || Date.now()) + 8 * 3600000)
  return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate() }
}
function bjTodayStr(ts) {
  const x = bjYMD(ts)
  return x.y + '-' + pad2(x.m) + '-' + pad2(x.d)
}
function fmtMonthDay(dateStr) {
  const parts = String(dateStr || '').split('-')
  if (parts.length !== 3) return String(dateStr || '')
  return Number(parts[1]) + ' 月 ' + Number(parts[2]) + ' 日'
}

// 定时任务元数据：时间选择、开关与展示共用一套配置
// 固定顺序即界面顺序；hour/minute 为云函数 lynk_schedule 字段名。
const SCHEDULE_TASKS = [
  { kind: 'sign', label: '定时签到', hour: 'hour', minute: 'minute', enabled: 'enabled', defHour: 8, defMinute: 0, def: '08:00', desc: '' },
  { kind: 'share', label: '定时分享', hour: 'shareHour', minute: 'shareMinute', enabled: 'shareEnabled', defHour: 9, defMinute: 0, def: '09:00', desc: '' },
  { kind: 'partner', label: '定时打卡', hour: 'partnerHour', minute: 'partnerMinute', enabled: 'partnerEnabled', defHour: 10, defMinute: 0, def: '10:00', desc: '' },
  { kind: 'comment', label: '定时评论', hour: 'commentHour', minute: 'commentMinute', enabled: 'commentEnabled', defHour: 11, defMinute: 0, def: '11:00', desc: '' },
  { kind: 'supplement', label: '定时补签', hour: 'supplementHour', minute: 'supplementMinute', enabled: 'supplementEnabled', defHour: 12, defMinute: 0, def: '12:00', desc: '每天自动补签最近的一天漏签（需有补签卡）' },
  { kind: 'coupon', label: '定时领券', hour: 'couponHour', minute: 'couponMinute', enabled: 'couponEnabled', defHour: 13, defMinute: 0, def: '13:00', desc: '每天自动领取领券中心免费券，跳过积分券' }
]
function scheduleMeta(kind) {
  for (let i = 0; i < SCHEDULE_TASKS.length; i++) {
    if (SCHEDULE_TASKS[i].kind === kind) return SCHEDULE_TASKS[i]
  }
  return SCHEDULE_TASKS[0]
}

const DEFAULT_SCHEDULE = {
  enabled: false, hour: 8, minute: 0,
  shareEnabled: false, shareHour: 9, shareMinute: 0,
  partnerEnabled: false, partnerHour: 10, partnerMinute: 0,
  commentEnabled: false, commentHour: 11, commentMinute: 0,
  supplementEnabled: false, supplementHour: 12, supplementMinute: 0,
  couponEnabled: false, couponHour: 13, couponMinute: 0
}

// 状态查询结果 → 页面字段
function buildStatusPatch(s) {
  s = s || {}
  const tasks = (s.tasks || []).map(function (t) {
    const target = progress.targetFromName(t.name)
    const kind = progress.taskCycleKind(t.name)
    // 按周期维度取分子：季度/月度用本自然周期内已签天数，连续签到用累计连续天数
    let count
    if (kind === 'quarter') count = s.quarterSigned
    else if (kind === 'month') count = s.monthSigned
    else count = progress.taskCurrent(t.process, t.name, s.continueDays)
    // 月度/季度按周期内已签天数累计，满目标后封顶 100%，次月/下季度才清零重算；
    // 连续签到仍按目标取模循环（满一轮从 1 重新开始，如 7 天后第 8 天变 1/7）
    const num = progress.toCount(count, t.name)
    const cyc = (kind === 'month' || kind === 'quarter')
      ? progress.periodProgress(num, target)
      : progress.cyclicProgress(num, target)
    if (cyc) {
      return {
        name: t.name,
        desc: (t.reward ? '奖励：' + t.reward : ''),
        process: cyc.current + ' / ' + target,
        percent: cyc.percent,
        done: cyc.done
      }
    }
    // 名称里没有数字目标、无法循环的任务，退回原解析
    const pg = progress.parseProgress(count, t.name)
    return {
      name: t.name,
      desc: (t.reward ? '奖励：' + t.reward : ''),
      process: count,
      percent: pg.percent,
      done: pg.done
    }
  })
  return {
    signed: !!s.signed,
    signStatus: s.signStatus,
    signStatusText: s.signed ? '已签到' : '待签到',
    continueDays: s.continueDays != null ? s.continueDays : '—',
    signCards: s.signCards != null ? s.signCards : '—',
    latestMissed: s.latestMissed || '',
    latestMissedText: s.latestMissed ? fmtMonthDay(s.latestMissed) : '',
    missedCount: s.monthMissed != null ? s.monthMissed : 0,
    energy: s.energy != null ? s.energy : '—',
    income: s.income != null ? s.income : '—',
    levelName: s.levelName || '—',
    growth: s.growth != null ? s.growth : '—',
    tasks: tasks,
    warnings: s.warnings || [],
    displayName: s.displayName || '',
    fetchedAt: s.fetchedAt ? util.fmtTime(s.fetchedAt) : '',
    queryVia: s.queryVia || '',
    tip: '',
    tokenInvalid: false,
    credentialExpired: !!(s.credentialDelete && s.credentialDelete.expired),
    credentialDeleteDays: (s.credentialDelete && s.credentialDelete.deleteInDays) || 0,
    credentialDeleteAt: (s.credentialDelete && s.credentialDelete.deleteAt) || 0
  }
}

// 月度签到日历数据 → 单元格、标题与翻月可用态
function buildCalendarPatch(r, y, m) {
  r = r || {}
  const now = bjYMD()
  const yy = r.year || y || now.y
  const mm = r.month || m || now.m
  const firstOffset = Number(r.firstOffset) || 0
  const cells = []
  for (let i = 0; i < firstOffset; i++) cells.push({ key: 'blank-' + i, empty: true })
  ;(r.days || []).forEach(function (d) {
    cells.push({
      key: d.key || d.date,
      date: d.date || d.key,
      day: String(Number(d.day || (String(d.date || '').slice(8, 10)) || 0)),
      signed: !!d.signed,
      today: !!d.today,
      future: !!d.future,
      missed: !!d.missed,
      supplemented: !!d.supplemented
    })
  })
  const curY = r.year || yy
  const curM = r.month || mm
  const isCurMonth = curY === now.y && curM === now.m
  const patch = {
    calendar: cells,
    calendarSigned: r.signedCount || 0,
    calendarMissed: r.missedCount || 0,
    calendarTitle: curY + ' 年 ' + curM + ' 月',
    calendarYear: curY,
    calendarMonth: curM,
    calendarLoading: false,
    calendarError: '',
    calendarLoaded: true,
    calendarIsCurrent: isCurMonth,
    calCanPrev: !(curY <= 2020 && curM <= 1),
    calCanNext: (curY * 12 + curM) < (now.y * 12 + now.m)
  }
  if (isCurMonth) {
    patch.latestMissed = r.latestMissed || ''
    patch.latestMissedText = r.latestMissed ? fmtMonthDay(r.latestMissed) : ''
    patch.missedCount = r.missedCount || 0
  }
  return patch
}

// 授权到期提醒与凭据过期宽限
function authLowPatch(r) {
  const cd = (r && r.credentialExpired) ? r : null
  return {
    authLow: !!(r && r.low),
    authLowDays: (r && r.remainingDays) || 0,
    mailConfigured: r ? r.mailConfigured !== false : true,
    credentialExpired: !!(cd && cd.credentialExpired),
    credentialDeleteDays: (cd && cd.credentialDeleteDays) || 0,
    credentialDeleteAt: (cd && cd.credentialDeleteAt) || 0
  }
}

// 每日任务（分享 / 打卡 / 评论）状态记录 → 一行简述与完成态
const DAILY_TASK_STATUS = {
  share: { taskKey: 'shareTask', textKey: 'shareText', doneKey: 'shareDone', unit: '积分', verb: '分享', defText: '完成后可获得 Co 积分', metaField: 'title' },
  partner: { taskKey: 'partnerTask', textKey: 'partnerText', doneKey: 'partnerDone', unit: '能量体', verb: '打卡', defText: '完成后可获得能量体', metaField: 'storeName' },
  comment: { taskKey: 'commentTask', textKey: 'commentText', doneKey: 'commentDone', unit: '能量体', verb: '评论', defText: '完成后可能获得能量体', metaField: 'title' }
}
function taskStatusPatch(kind, t) {
  const meta = DAILY_TASK_STATUS[kind] || DAILY_TASK_STATUS.share
  const patch = {}
  if (!t || !t.at) {
    patch[meta.taskKey] = {}
    patch[meta.textKey] = meta.defText
    patch[meta.doneKey] = false
    return patch
  }
  const today = bjTodayStr()
  const done = !!(t.ok && (t.day === today || bjTodayStr(t.at) === today))
  const delta = t.delta || 0
  let text = t.already ? '今日已完成'
    : (delta > 0 ? ('已到账 +' + delta + ' ' + meta.unit) : (t.ok ? ('已' + meta.verb) : ('待' + meta.verb)))
  if (t[meta.metaField]) text += ' · ' + t[meta.metaField]
  patch[meta.taskKey] = t || {}
  patch[meta.textKey] = text
  patch[meta.doneKey] = done
  return patch
}

// 最近补签记录 → 一行简述
function supplementStatusPatch(t) {
  const defText = '自动补签最近漏签的一天（消耗 1 张补签卡）'
  if (!t || !t.at) return { supplementTask: {}, supplementText: defText }
  let text
  if (t.ok) {
    text = (t.auto ? '已自动补签 ' : '已补签 ') + fmtMonthDay(t.day)
    if (t.signCards != null) text += ' · 剩余补签卡 ' + t.signCards + ' 张'
  } else {
    text = '上次补签未成功' + (t.msg ? ' · ' + t.msg : '')
  }
  return { supplementTask: t || {}, supplementText: text }
}

// 最近领券记录 → 一行简述
function couponStatusPatch(t) {
  const defText = '仅领取免费券，自动跳过 Co 积分券'
  if (!t || !t.at) return { couponTask: {}, couponText: defText }
  let text
  if (t.ok) {
    if (t.claimedCount > 0) {
      text = '已领取 ' + t.claimedCount + ' 张免费券'
      if (t.skippedPaidCount > 0) text += '，跳过 ' + t.skippedPaidCount + ' 张积分券'
    } else {
      text = '暂无新的免费券可领'
      if (t.skippedPaidCount > 0) text += '（已跳过 ' + t.skippedPaidCount + ' 张积分券）'
    }
  } else {
    text = '上次领取失败' + (t.message ? ' · ' + t.message : '')
  }
  return { couponTask: t || {}, couponText: text }
}

// 定时任务配置 → 开关状态、六组时间文案与组件渲染用的 scheduleItems
function schedulePatch(s) {
  s = s || {}
  const patch = { schedule: s }
  const items = []
  SCHEDULE_TASKS.forEach(function (meta) {
    const h = s[meta.hour] != null ? s[meta.hour] : meta.defHour
    const min = s[meta.minute] != null ? s[meta.minute] : meta.defMinute
    const time = pad2(h) + ':' + pad2(min)
    patch[meta.kind + 'ScheduleTime'] = time
    // 兼容旧的 scheduleTime 字段命名（签到任务）
    if (meta.kind === 'sign') patch.scheduleTime = time
    items.push({
      kind: meta.kind,
      label: meta.label,
      desc: meta.desc,
      time: time,
      enabled: !!s[meta.enabled]
    })
  })
  patch.scheduleItems = items
  return patch
}

// 历史记录 → 六类数组
function historyPatch(r) {
  r = r || {}
  return {
    signHistory: r.signHistory || [],
    shareHistory: r.shareHistory || [],
    partnerHistory: r.partnerHistory || [],
    commentHistory: r.commentHistory || [],
    supplementHistory: r.supplementHistory || [],
    couponHistory: r.couponHistory || []
  }
}

// 每日任务行：把页面状态折算为 components/task-row 的渲染数据，首页 WXML 只保留一个 wx:for
function buildTaskRows(s) {
  s = s || {}
  const baseDisabled = !s.configured || !!s.tokenInvalid
  const rows = []

  const signMark = s.signed ? '今日已签到' : '今日尚未签到'
  const signDefaultText = s.signed ? '已签到' : '待签到'
  const signExtra = (s.signStatusText && s.signStatusText !== signDefaultText) ? (' · ' + s.signStatusText) : ''
  rows.push({
    kind: 'sign',
    title: '每日签到',
    desc: signMark + signExtra,
    doneText: s.signed ? (s.fetchedAt || '已完成') : '',
    buttonClass: s.signed ? 'btn-done' : 'btn-primary',
    buttonText: s.signed ? '已签到' : (s.signing ? '签到中' : '签到'),
    disabled: !!s.signing || baseDisabled || !!s.signed
  })

  const shareTask = s.shareTask || {}
  rows.push({
    kind: 'share',
    title: '文章分享',
    desc: s.shareText || '完成后可获得 Co 积分',
    doneText: shareTask.ok ? ('完成于 ' + (shareTask.day || '')) : '',
    buttonClass: s.shareDone ? 'btn-done' : 'btn-default',
    buttonText: s.shareDone ? '已完成' : (s.sharing ? '分享中' : '分享'),
    disabled: !!s.sharing || baseDisabled || !!s.shareDone
  })

  const partnerTask = s.partnerTask || {}
  rows.push({
    kind: 'partner',
    title: '领地伙伴打卡',
    desc: s.partnerText || '完成后可获得能量体',
    doneText: partnerTask.ok ? ('完成于 ' + (partnerTask.day || '')) : '',
    buttonClass: s.partnerDone ? 'btn-done' : 'btn-default',
    buttonText: s.partnerDone ? '已完成' : (s.partnering ? '打卡中' : '打卡'),
    disabled: !!s.partnering || baseDisabled || !!s.partnerDone
  })

  const commentTask = s.commentTask || {}
  rows.push({
    kind: 'comment',
    title: '评论加精任务-发布优质评论被加精',
    demoNote: '评论为内置随机示例文案，仅用于流程演示',
    desc: s.commentText || '完成后可能获得能量体',
    doneText: commentTask.ok ? ('完成于 ' + (commentTask.day || '')) : '',
    buttonClass: s.commentDone ? 'btn-done' : 'btn-default',
    buttonText: s.commentDone ? '已完成' : (s.commenting ? '评论中' : '评论'),
    disabled: !!s.commenting || baseDisabled || !!s.commentDone
  })

  // 一键补签与领券中心固定排在任务列表最下面
  const suppTask = s.supplementTask || {}
  let suppDone = ''
  if (suppTask.ok) {
    suppDone = '最近补签 ' + (suppTask.day || '') + (suppTask.auto ? ' · 自动' : '')
    if (suppTask.signCards != null) suppDone += ' · 剩余 ' + suppTask.signCards + ' 张'
  }
  rows.push({
    kind: 'supplement',
    title: '一键补签',
    desc: s.supplementText || '自动补签最近漏签的一天（消耗 1 张补签卡）',
    desc2: (s.missedCount > 0 && s.latestMissed)
      ? ('本月漏签 ' + s.missedCount + ' 天 · 最近漏签 ' + (s.latestMissedText || s.latestMissed)) : '',
    doneText: suppDone,
    buttonClass: 'btn-default',
    buttonText: s.supplementing ? '补签中' : '一键补签',
    disabled: !!s.supplementing || baseDisabled
  })

  const couponTask = s.couponTask || {}
  let couponDone = ''
  if (couponTask.ok && couponTask.claimedCount > 0) {
    couponDone = '已领取 ' + couponTask.claimedCount + ' 张'
    if (couponTask.skippedPaidCount > 0) couponDone += ' · 跳过 ' + couponTask.skippedPaidCount + ' 张积分券'
  }
  rows.push({
    kind: 'coupon',
    title: '领券中心',
    desc: s.couponText || '仅领取免费券，自动跳过 Co 积分券',
    doneText: couponDone,
    buttonClass: 'btn-default',
    buttonText: s.couponClaiming ? '领取中' : '一键领取',
    disabled: !!s.couponClaiming || baseDisabled
  })

  rows[rows.length - 1].last = true
  return rows
}

// 历史记录分类定义：把云端六类原始记录映射为 history-panel 通用展示项
// 顺序：签到 / 分享 / 打卡 / 评论 / 补签 / 领券（补签历史、领券历史置底）
const HISTORY_SECTIONS = [
  {
    kind: 'sign', source: 'signHistory', title: '签到历史', unit: '天', emptyText: '暂无签到记录',
    map: function (it) {
      return { date: it.date || '', badge: it.supplemented ? '已补签' : '已签到', badgeClass: 'ok' }
    }
  },
  {
    kind: 'share', source: 'shareHistory', title: '分享历史', unit: '次', emptyText: '暂无分享记录',
    map: function (it) {
      return {
        date: it.day || '', badge: it.delta > 0 ? ('+' + it.delta + ' 积分') : '已分享',
        badgeClass: it.delta > 0 ? 'ok' : 'muted', sub: it.title || ''
      }
    }
  },
  {
    kind: 'partner', source: 'partnerHistory', title: '打卡历史', unit: '次', emptyText: '暂无打卡记录',
    map: function (it) {
      return {
        date: it.day || '', badge: it.delta > 0 ? ('+' + it.delta + ' 能量体') : '已打卡',
        badgeClass: it.delta > 0 ? 'ok' : 'muted', sub: it.storeName || ''
      }
    }
  },
  {
    kind: 'comment', source: 'commentHistory', title: '评论历史', unit: '次', emptyText: '暂无评论记录',
    map: function (it) {
      return {
        date: it.day || '', badge: it.delta > 0 ? ('+' + it.delta + ' 能量体') : '已评论',
        badgeClass: it.delta > 0 ? 'ok' : 'muted', sub: it.title || '', content: it.content || ''
      }
    }
  },
  {
    kind: 'supplement', source: 'supplementHistory', title: '补签历史', unit: '次', emptyText: '暂无补签记录',
    map: function (it) {
      return {
        date: it.day || '', badge: it.auto ? '自动补签' : '日历补签',
        badgeClass: it.ok ? 'ok' : 'muted', sub: it.msg || ''
      }
    }
  },
  {
    kind: 'coupon', source: 'couponHistory', title: '领券历史', unit: '次', emptyText: '暂无领券记录',
    map: function (it) {
      return {
        date: it.day || '',
        badge: it.claimedCount > 0 ? ('已领 ' + it.claimedCount + ' 张') : '暂无可领',
        badgeClass: it.claimedCount > 0 ? 'ok' : 'muted', sub: it.message || ''
      }
    }
  }
]

// 历史记录 → 历史页 sections（expandedMap 控制各分类展开状态）
function buildHistorySections(r, expandedMap) {
  r = r || {}
  const exp = expandedMap || {}
  return HISTORY_SECTIONS.map(function (sec) {
    const raw = Array.isArray(r[sec.source]) ? r[sec.source] : []
    const items = raw.map(function (it, idx) {
      const row = sec.map(it || {})
      return {
        key: sec.kind + '-' + idx,
        date: row.date || '',
        badge: row.badge || '',
        badgeClass: row.badgeClass || '',
        sub: row.sub || '',
        content: row.content || ''
      }
    })
    return {
      kind: sec.kind,
      title: sec.title,
      countText: '共 ' + items.length + ' ' + sec.unit,
      emptyText: sec.emptyText,
      expanded: !!exp[sec.kind],
      items: items
    }
  })
}

// 未登录 / 退出登录时的清空补丁
function emptyStatePatch() {
  return {
    configured: false, signed: false, signStatus: null, signStatusText: '',
    continueDays: '—', signCards: '—', energy: '—', income: '—',
    levelName: '—', growth: '—', tasks: [], warnings: [],
    displayName: '', fetchedAt: '', queryVia: '', tip: '',
    latestMissed: '', latestMissedText: '', missedCount: 0, supplementing: false,
    supplementText: '自动补签最近漏签的一天（消耗 1 张补签卡）', supplementTask: {},
    couponClaiming: false, couponText: '仅领取免费券，自动跳过 Co 积分券', couponTask: {},
    sharing: false, shareText: '完成后可获得 Co 积分', shareTask: {},
    partnering: false, partnerText: '完成后可获得能量体', partnerTask: {},
    commenting: false, commentText: '完成后可能获得能量体', commentTask: {},
    schedule: Object.assign({}, DEFAULT_SCHEDULE),
    scheduleItems: [],
    scheduleText: '未开启', scheduleTime: '08:00', shareScheduleTime: '09:00', partnerScheduleTime: '10:00',
    commentScheduleTime: '11:00', supplementScheduleTime: '12:00', couponScheduleTime: '13:00',
    calendar: [], calendarSigned: 0, calendarMissed: 0, calendarTitle: '',
    calendarYear: 0, calendarMonth: 0, calendarLoading: false, calendarError: '',
    calendarLoaded: false, calendarIsCurrent: true,
    calCanPrev: false, calCanNext: false,
    shareDone: false, partnerDone: false, commentDone: false,
    notice: { content: '', canEdit: false, updatedAt: 0 }, noticeEditing: false, noticeDraft: '', noticeSaving: false,
    qqGroup: { qqGroup: '', canEdit: false, updatedAt: 0 }, qqGroupEditing: false, qqGroupDraft: '', qqGroupSaving: false,
    signHistory: [], shareHistory: [], partnerHistory: [], commentHistory: [],
    supplementHistory: [], couponHistory: [],
    authLow: false, authLowDays: 0, mailConfigured: true,
    credentialExpired: false, credentialDeleteDays: 0, credentialDeleteAt: 0,
    taskRows: []
  }
}

module.exports = {
  pad2: pad2,
  bjYMD: bjYMD,
  bjTodayStr: bjTodayStr,
  fmtMonthDay: fmtMonthDay,
  SCHEDULE_TASKS: SCHEDULE_TASKS,
  scheduleMeta: scheduleMeta,
  DEFAULT_SCHEDULE: DEFAULT_SCHEDULE,
  buildStatusPatch: buildStatusPatch,
  buildCalendarPatch: buildCalendarPatch,
  authLowPatch: authLowPatch,
  taskStatusPatch: taskStatusPatch,
  supplementStatusPatch: supplementStatusPatch,
  couponStatusPatch: couponStatusPatch,
  schedulePatch: schedulePatch,
  historyPatch: historyPatch,
  buildTaskRows: buildTaskRows,
  HISTORY_SECTIONS: HISTORY_SECTIONS,
  buildHistorySections: buildHistorySections,
  emptyStatePatch: emptyStatePatch
}
