// lib/lynk/status.js — lynk.js 按域拆分模块（status）
const C = require('./core.js')

function extractStatus(resp, today) {
  const data = resp && resp.data
  if (!data || typeof data !== 'object') return null
  if (data.signStatus != null) { try { return parseInt(data.signStatus, 10) } catch (e) {} }
  if (data[today] && data[today].signStatus != null) return parseInt(data[today].signStatus, 10)
  const keys = Object.keys(data)
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]
    if (String(k).indexOf(today) === 0 && data[k] && data[k].signStatus != null) {
      return parseInt(data[k].signStatus, 10)
    }
  }
  return null
}

function isoPad(n) { return n < 10 ? '0' + n : '' + n }

// 北京时间今天 YYYY-MM-DD（云函数容器通常为 UTC，统一 +8 修正）
function todayIso() {
  const d = new Date(Date.now() + 8 * 3600000)
  return d.getUTCFullYear() + '-' + isoPad(d.getUTCMonth() + 1) + '-' + isoPad(d.getUTCDate())
}

function monthDayCount(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate()
}

async function querySignStatus(token, deviceId, opts) {
  const today = todayIso()
  // 优先 H5 裸 token 查询今日状态（参考 run_daily_sign 的 day/info 路径，兼容小程序裸 token）
  let h5 = null
  try { h5 = await C.uaaH5Request('GET', C.EP_SIGN_DAY_INFO, token, null, null, 15000) } catch (e) {}
  let st = extractStatus(h5, today)
  if (st != null) return { status: st, raw: h5, via: 'h5:day/info' }
  // native 兜底（小程序凭据按裸 token 参与签名）
  const resp = await C.androidNativeCall('GET', C.EP_SIGN_DAY_INFO, token, null, null, 15000, null,
    { bareToken: !!(opts && opts.mini) })
  st = extractStatus(resp.data, today)
  if (st != null) return { status: st, raw: resp.data, via: 'native:day/info' }
  // 旧版兜底：按月查询（接口要求 YYYY-MM-DD 字符串）
  const bj = new Date(Date.now() + 8 * 3600000)
  const year = bj.getUTCFullYear(), month = bj.getUTCMonth() + 1
  const startDate = year + '-' + isoPad(month) + '-01'
  const endDate = year + '-' + isoPad(month) + '-' + isoPad(monthDayCount(year, month))
  const body = await C.uaaH5Request('POST', C.EP_SIGN_INFO, token, { startDate: startDate, endDate: endDate }, null, C.HTTP_TIMEOUT_MS)
  const st2 = extractStatus({ data: body }, today)
  if (st2 != null) return { status: st2, raw: body, via: 'h5:sign/info' }
  return { status: null, raw: resp.data && resp.data.code ? resp.data : body, via: 'failed' }
}

// 业务成功判定：兼容 H5 返回体（{code:'success', data:{...}}）与 native 包装（{data: body}）

function signedMapFromCalendar(body) {
  const data = body && body.data
  const out = {}
  if (!data || typeof data !== 'object') return out
  Object.keys(data).forEach(function (k) {
    const key = String(k).slice(0, 10)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) return
    const item = data[k]
    if (item && parseInt(item.signStatus, 10) === 1) out[key] = true
  })
  return out
}


async function fetchMonthCalendar(token, year, month) {
  const startDate = year + '-' + isoPad(month) + '-01'
  const endDate = year + '-' + isoPad(month) + '-' + isoPad(monthDayCount(year, month))
  const body = await C.uaaH5Request('POST', C.EP_SIGN_INFO, token, { startDate: startDate, endDate: endDate }, null, C.HTTP_TIMEOUT_MS)
  if (!C.isOk(body)) {
    return { ok: false, raw: body, msg: (body && (body.message || body.msg || body.code)) || '月度签到日历查询失败' }
  }
  return { ok: true, signedMap: signedMapFromCalendar(body), raw: body }
}

// 查某自然月签到日历（先校验/续期 token，再走 H5 通道）
async function monthCalendarFlow(cred, year, month) {
  const t = await C.ensureToken(cred)
  if (!t.token) return { ok: false, code: 'TOKEN_INVALID', msg: t.error, cred: t.cred }
  const r = await fetchMonthCalendar(t.token, year, month)
  if (!r.ok) {
    if (C.isTokenError(r.raw)) {
      return { ok: false, code: 'TOKEN_INVALID', msg: '登录凭据已失效，请重新登录', raw: r.raw, cred: t.cred }
    }
    return { ok: false, code: 'CALENDAR_FAIL', msg: r.msg, raw: r.raw, cred: t.cred }
  }
  return { ok: true, year: year, month: month, signedMap: r.signedMap, raw: r.raw,
    cred: t.cred, refreshed: !!t.refreshed }
}

// 连续签到天数 / 补签卡余量
async function queryContinueInfo(cred) {
  const t = await C.ensureToken(cred)
  if (!t.token) return { ok: false, code: 'TOKEN_INVALID', msg: t.error, cred: t.cred }
  const mini = !!t.mini
  const resp = await C.androidNativeCall('GET', C.EP_CONTINUE_CARDS, t.token, null, null, 15000, null,
    { bareToken: mini })
  const body = resp && resp.data
  if (!C.isOk(body)) {
    if (C.isTokenError(body) || C.looksAuthFailed(body)) return { ok: false, code: 'TOKEN_INVALID', msg: '登录凭据已失效，请重新登录', cred: t.cred }
    return { ok: false, code: 'CONTINUE_FAIL', msg: (body && (body.message || body.code)) || '连续签到/补签卡查询失败', raw: body, cred: t.cred }
  }
  const d = (body && body.data) || {}
  const cont = d.continuousSignDays != null ? d.continuousSignDays
    : (d.serialDays != null ? d.serialDays : (d.continueDays != null ? d.continueDays : 0))
  return { ok: true, continueDays: cont, signCards: Number(d.signCardNumber || 0),
    raw: body, cred: t.cred, refreshed: !!t.refreshed }
}


async function queryGrowth(token) {
  try {
    const bare = await C.uaaH5Request('GET', C.EP_USER_COUNT, token, null, null, 15000, { tokenStyle: 'bare' })
    const d1 = bare && bare.data
    if (d1 && typeof d1 === 'object' && d1.growth != null) {
      const n = Number(d1.growth)
      if (isFinite(n)) return n
    }
  } catch (e) {}
  const r = await C.partnerCall('GET', C.EP_GROWTH_COUNT, token)
  const d = r && r.data
  if (d && typeof d === 'object' && d.growth != null) {
    const n = Number(d.growth)
    if (isFinite(n)) return n
  }
  return null
}

// 资产汇总：growth / Co积分 pointBalance / 券数量 couponCount（双路径，兼容 APP 与小程序凭据）
async function queryUserCount(token) {
  try {
    const bare = await C.uaaH5Request('GET', C.EP_USER_COUNT, token, null, null, 15000, { tokenStyle: 'bare' })
    const d1 = bare && bare.data
    if (d1 && typeof d1 === 'object' && (d1.growth != null || d1.pointBalance != null || d1.couponCount != null)) return d1
  } catch (e) {}
  try {
    const r = await C.partnerCall('GET', C.EP_GROWTH_COUNT, token)
    const d = r && r.data
    if (d && typeof d === 'object') return d
  } catch (e) {}
  return {}
}

// 任务状态表：能量任务（/collection/detail/energy）+ Co积分任务（/collection/detail/point）
async function getEnergyTasks(token) {
  try {
    const r = await C.uaaH5Request('GET', C.EP_TASK_STATUS_ENERGY, token, null, null, 15000)
    if (!C.isOk(r)) return []
    const cats = (r.data && r.data.catalogueList) || []
    const out = []
    if (Array.isArray(cats)) {
      cats.forEach(function (cat) {
        ((cat && cat.taskList) || []).forEach(function (t) {
          if (t && typeof t === 'object') out.push(t)
        })
      })
    }
    return out
  } catch (e) { return [] }
}

async function getTaskStatusMap(token) {
  const map = {}
  for (const path of [C.EP_TASK_STATUS_ENERGY, C.EP_TASK_STATUS_POINT]) {
    try {
      const res = await C.uaaH5Request('GET', path, token, null, null, 15000)
      const cats = res && res.data && res.data.catalogueList
      if (!Array.isArray(cats)) continue
      cats.forEach(function (cat) {
        ((cat && cat.taskList) || []).forEach(function (t) {
          const name = String((t && t.taskName) || '').trim()
          if (!name) return
          const done = Number(t.taskStatus || 0) === 1
          map[name] = !!map[name] || done
        })
      })
    } catch (e) {}
  }
  return map
}

// 按任务名关键词判断今日任务是否已完成（幂等跳过）
function taskDoneByKeyword(taskMap, keyword) {
  const keys = Object.keys(taskMap || {})
  for (const k of keys) {
    if (k.indexOf(keyword) >= 0 && taskMap[k]) return true
  }
  return false
}

// 能量体流水（businessName=打卡领地伙伴 是到账真实凭据）

// =========================================================================
// 状态查询：签到状态 / 连续天数 / 补签卡 / 能量体 / 成长值 / 任务进度
// 把领克任务进度字段规范化成可读字符串（接口可能返回数字状态/对象/数组）
function normalizeProcess(v) {
  if (v == null) return ''
  if (typeof v === 'string') return v
  if (typeof v === 'number') return String(v)
  if (typeof v === 'boolean') return v ? '已完成' : '未完成'
  if (Array.isArray(v)) {
    let done = 0
    v.forEach(function (x) {
      if (x === true || x === 1 || x === '1') done++
      else if (x && typeof x === 'object' &&
        (x.done === true || x.completed === true || x.finished === true || x.status === 1)) done++
    })
    return done + '/' + v.length
  }
  if (typeof v === 'object') {
    const order = ['taskProcess', 'process', 'progress', 'value', 'current', 'num', 'count',
      'finished', 'completed', 'done', 'status', 'state', 'progressValue']
    for (let i = 0; i < order.length; i++) {
      const k = order[i]
      if (v[k] != null && typeof v[k] !== 'object') {
        if ((k === 'current' || k === 'num' || k === 'count' || k === 'finished' ||
          k === 'completed' || k === 'value' || k === 'progressValue') && v.total != null) {
          return String(v[k]) + '/' + String(v.total)
        }
        return String(v[k])
      }
    }
    return JSON.stringify(v)
  }
  return String(v)
}

// =========================================================================
async function collectStatus(cred) {
  const t = await C.ensureToken(cred)
  if (!t.token) return { ok: false, msg: t.error, code: 'TOKEN_INVALID' }
  const token = t.token, did = cred.deviceId || ''
  const mini = !!t.mini

  // 小程序凭据走 UAA H5 裸 token 通道；APP 凭据沿用 native 通道（返回体统一包装成 { data: body }）
  async function getWrapped(path) {
    if (mini) {
      try {
        const body = await C.uaaH5Request('GET', path, token, null, null, C.HTTP_TIMEOUT_MS)
        return { data: body }
      } catch (e) {
        return { data: { code: 'EXCEPTION', message: (e && e.message) || '请求异常' } }
      }
    }
    try { return await C.nativeCall('GET', path, token, null, did) } catch (e) {
      return { data: { code: 'EXCEPTION', message: (e && e.message) || '请求异常' } }
    }
  }

  const sign = await querySignStatus(token, did, { mini: mini })
  const cont = await getWrapped(C.EP_CONTINUE_CARDS)
  const energy = await getWrapped(C.EP_ENERGY)
  const growth = await getWrapped(C.EP_GROWTH)
  let tasks = await getWrapped(C.EP_TASKS)

  const out = { ok: true, fetchedAt: Date.now(), queryVia: sign.via,
    tokenKind: mini ? 'miniprogram' : 'app', tokenStyle: t.style || C.tokenStyleOf(token) }
  out.signed = sign.status === 1
  out.signStatus = sign.status

  // 当前自然月签到日历（H5 通道，供月度签到日历 / 最近漏签日期使用）
  const bjNow = new Date(Date.now() + 8 * 3600000)
  const calYear = bjNow.getUTCFullYear(), calMonth = bjNow.getUTCMonth() + 1
  const cal = await fetchMonthCalendar(token, calYear, calMonth)
  if (cal.ok) {
    const todayKey = todayIso()
    const signedMap = Object.assign({}, cal.signedMap || {})
    if (out.signed) signedMap[todayKey] = true
    const lastDay = monthDayCount(calYear, calMonth)
    let mSigned = 0, mMissed = 0, latestMissed = ''
    for (let d = 1; d <= lastDay; d++) {
      const key = calYear + '-' + isoPad(calMonth) + '-' + isoPad(d)
      if (signedMap[key]) mSigned++
      else if (key < todayKey) { mMissed++; latestMissed = key }
    }
    out.monthCalendar = signedMap
    out.monthSignedDays = Object.keys(signedMap).sort()
    out.monthSigned = mSigned
    out.monthMissed = mMissed
    out.latestMissed = latestMissed
  } else {
    out.monthCalendar = {}
    out.monthSignedDays = []
    out.monthSigned = null
    out.monthMissed = null
    out.latestMissed = ''
    out._calErr = cal.msg || '月度签到日历获取失败'
  }

  if (C.isOk(cont.data)) {
    const d = cont.data.data || {}
    out.continueDays = d.continuousSignDays != null ? d.continuousSignDays : (d.serialDays != null ? d.serialDays : (d.continueDays || 0))
    out.signCards = d.signCardNumber || 0
  } else {
    out.continueDays = null; out.signCards = null
    out._contErr = cont.data && (cont.data.message || cont.data.code)
  }

  if (C.isOk(energy.data)) {
    const d = energy.data.data || {}
    out.energy = d.point
    out.income = d.incomePoint
    out.coins = d.incomePoint != null ? d.incomePoint : d.point
  } else {
    out.energy = null; out.income = null; out.coins = null
    out._energyErr = energy.data && (energy.data.message || energy.data.code)
  }

  if (C.isOk(growth.data)) {
    const gd = (growth.data.data && typeof growth.data.data === 'object') ? growth.data.data : growth.data
    const lv = (gd && gd.accountLevelVo) || {}
    out.levelName = lv.name != null ? lv.name : (gd && gd.levelName != null ? gd.levelName : null)
    out.growth = lv.growth != null ? lv.growth : (gd && gd.growth != null ? gd.growth : null)
  } else {
    out.levelName = null; out.growth = null
    out._growthErr = growth.data && (growth.data.message || growth.data.code)
  }
  // 小程序凭据或 native 查询失败时，用双路径 growth 兜底
  if (out.growth == null) {
    const g = await queryGrowth(token)
    if (g != null) { out.growth = g; out._growthErr = undefined }
  }

  if (C.isOk(tasks.data)) {
    out.tasks = (Array.isArray(tasks.data.data) ? tasks.data.data : []).map(function (tk) {
      return {
        name: tk.taskName || '?',
        process: normalizeProcess(tk.taskProcess),
        processRaw: tk.taskProcess,
        reward: (tk.rewardContent || []).join(', ')
      }
    })
  } else {
    // 兜底：能量任务列表（/user/collection/detail/energy）
    const et = await getEnergyTasks(token)
    if (et.length) {
      out.tasks = et.map(function (tk) {
        const done = Number(tk.taskStatus || 0) === 1
        return {
          taskId: tk.taskId != null ? String(tk.taskId) : '',
          name: tk.taskName || '?',
          process: done ? '已完成' : '未完成',
          processRaw: tk.taskStatus,
          reward: tk.rewardExplain || ''
        }
      })
      out._tasksErr = undefined
    } else {
      out.tasks = []
      out._tasksErr = tasks.data && (tasks.data.message || tasks.data.code)
    }
  }

  out.cred = t.cred // 若发生 refresh，回写用
  out.refreshed = !!t.refreshed
  return out
}

Object.assign(C, {
  collectStatus,
  extractStatus,
  fetchMonthCalendar,
  getEnergyTasks,
  getTaskStatusMap,
  isoPad,
  monthCalendarFlow,
  monthDayCount,
  normalizeProcess,
  queryContinueInfo,
  queryGrowth,
  querySignStatus,
  queryUserCount,
  signedMapFromCalendar,
  taskDoneByKeyword,
  todayIso
})
