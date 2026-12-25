// lib/lynk/partner.js — lynk.js 按域拆分模块（partner）
const C = require('./core.js')

// =========================================================================
// 领地伙伴打卡（移植自 lynk_all_in_one.py 2026-12-19 版 partner_clockin_flow）
// UAA H5 通道 204644386 + 按签发形态原样发送 token（APP bearer / 小程序裸 token），
// 关键：必须带 Origin/Referer/UA，否则网关 success 但服务端不记账。
// 到账判据看「能量体 growth」流水，不是 Co 积分 point。
// =========================================================================

// 对应 Python quote(s, safe="")：encodeURIComponent 不编码 !'()*，这里补上
function partnerQuote(s) {
  return encodeURIComponent(String(s == null ? '' : s)).replace(/[!'()*]/g, function (c) {
    return '%' + c.charCodeAt(0).toString(16).toUpperCase()
  })
}

// 领地伙伴/评论/能量流水接口调用：H5 签名 + Origin/Referer/UA。
// 按当前 token 签发形态决定首选形态：bearer 前缀走 bearer，裸 token 直接裸 UUID 首发，
// 避免小程序凭据下每次都先发一次注定失败的 bearer 请求；仅当首选形态鉴权失败才回退另一形态。
async function partnerCallOnce(method, path, token, body, params, extra, timeout, style) {
  const sig = C.h5Sign(method, path, params)
  const headers = Object.assign({}, sig, {
    'content-type': 'application/json',
    'token': style === 'bare' ? C.rawToken(token) : C.normToken(token),
    'User-Agent': C.PARTNER_UA,
    'Origin': C.PARTNER_ORIGIN,
    'Referer': C.PARTNER_REFERER
  })
  if (extra) Object.assign(headers, extra)
  let fullPath = path
  if (params && Object.keys(params).length) {
    const qs = Object.keys(params).map(function (k) {
      return encodeURIComponent(k) + '=' + encodeURIComponent(params[k])
    }).join('&')
    if (qs) fullPath += '?' + qs
  }
  const bodyBuf = body ? Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8') : null
  const r = await C.request(C.API_BASE, fullPath, method, headers, bodyBuf, timeout || 25000)
  return r.data || {}
}

async function partnerCall(method, path, token, body, params, extra, timeout) {
  const preferred = C.tokenStyleOf(token) === 'bare' ? 'bare' : 'bearer'
  const fallback = preferred === 'bare' ? 'bearer' : 'bare'
  const first = await partnerCallOnce(method, path, token, body, params, extra, timeout, preferred)
  if (token && C.looksAuthFailed(first)) {
    const second = await partnerCallOnce(method, path, token, body, params, extra, timeout, fallback)
    if (!C.looksAuthFailed(second)) return second
  }
  return first
}

function partnerQrUrl(hbId) {
  return C.PARTNER_SCAN_PAGE + '?isSign=1&id=' + hbId + '&scanType=5'
}

// 风控头 risk_request_info：JSON 字符串，门店名与二维码 URL 需 quote 编码
function partnerRiskInfo(store, hbId, tsMs) {
  const qr = partnerQrUrl(hbId)
  const ts = tsMs != null ? Number(tsMs) : Date.now()
  return JSON.stringify({
    scanQRCheckInStoreID: String(hbId),
    scanQRCheckInStoreName: partnerQuote(store.hbName || ''),
    scanQRCheckInStoreQRURL: partnerQuote(qr),
    scanQRCheckInStoreGPSLongitude: String(store.longitude != null ? store.longitude : ''),
    scanQRCheckInStoreGPSLatitude: String(store.latitude != null ? store.latitude : ''),
    scanQRCheckInTimeStamp: ts
  })
}

// 从评分维度接口响应构造 dimensions（每项 score = 星级 * 20，满分 100）
function partnerDimensions(contactResp, star) {
  const score = Math.max(1, Math.min(5, Number(star) || 5)) * 20
  const data = contactResp && contactResp.data
  let items = []
  if (Array.isArray(data)) items = data
  else if (data && typeof data === 'object') {
    const keys = ['dimensions', 'list', 'items', 'contactList', 'records']
    for (const k of keys) {
      if (Array.isArray(data[k])) { items = data[k]; break }
    }
    if (!items.length) items = [data]
  }
  const out = []
  items.forEach(function (it) {
    if (it && typeof it === 'object') { const d = Object.assign({}, it); d.score = score; out.push(d) }
    else if (typeof it === 'string' && it) out.push({ name: it, score: score })
  })
  if (!out.length) out.push({ name: '商家评分', score: score })
  return out
}

// 提交打卡的请求 Body
function partnerClockinBody(store, hbId, content, dimensions) {
  return {
    assessAttachmentDtos: [],
    objId: String(hbId),
    bizDesc: String(store.hbName || ''),
    content: String(content || ''),
    dimensions: dimensions,
    latitude: String(store.latitude != null ? store.latitude : ''),
    longitude: String(store.longitude != null ? store.longitude : ''),
    city: String(store.city || ''),
    cityCode: String(store.cityCode || ''),
    province: String(store.province || ''),
    provinceCode: String(store.provinceCode || ''),
    cAmount: 0
  }
}

// 从门店详情/列表项抽取标准化门店 dict
function partnerExtractStore(resp) {
  const data = resp && resp.data
  let raw = (data && typeof data === 'object') ? data : resp
  if (raw && typeof raw === 'object' && raw.data && typeof raw.data === 'object') raw = raw.data
  if (!raw || typeof raw !== 'object') return {}
  const keys = ['hbId', 'hbName', 'longitude', 'latitude', 'city', 'cityCode', 'province', 'provinceCode']
  const out = {}
  keys.forEach(function (k) { if (raw[k] != null) out[k] = raw[k] })
  return out
}

function partnerNeedValidate(resp) {
  const code = String((resp && resp.code) || '')
  return code === 'need.validate.check' || code === 'risk.need.validate.check'
}

// 查能量体 growth（打卡/评论奖励看这里，不是 Co 积分 point）
// 双路径：APP 通道裸 token /app/setUp/all/count → 小程序通道 bearer /wx-miniprogram/v2/user/manage/all/count

async function energyGrowthFlow(token, pages) {
  const out = []
  for (let p = 1; p <= (pages || 2); p++) {
    const r = await partnerCall('GET', C.EP_GROWTH_FLOW, token, null, { pageNum: p, pageSize: 10 })
    const d = r && r.data
    const rows = d && Array.isArray(d.data) ? d.data : (Array.isArray(d) ? d : [])
    if (Array.isArray(rows)) out.push.apply(out, rows.filter(function (x) { return x && typeof x === 'object' }))
    if (!(d && typeof d === 'object' && d.hasMore)) break
  }
  return out
}

async function partnerClockinCredited(token, sinceMs) {
  const rows = await energyGrowthFlow(token)
  for (const x of rows) {
    let ts = 0
    try { ts = Number(x.createAt || 0) } catch (e) {}
    if (ts >= sinceMs && String(x.businessName || '').indexOf('打卡领地伙伴') >= 0) {
      return { credited: true, desc: '+' + String(x.growth) + ' 能量体 (' + x.businessName + ')' }
    }
  }
  return { credited: false, desc: '未发现新增打卡能量体流水' }
}

// 复查「打卡领地伙伴」任务是否完成（taskId=11 / 1011 或名称匹配）
async function partnerTaskDone(token, deviceId) {
  const r = await C.nativeCall('GET', C.EP_TASKS, token, null, deviceId)
  if (!C.isOk(r.data)) return { done: false, desc: '任务列表查询失败(' + String(r.data && r.data.code) + ')' }
  const tasks = (r.data && r.data.data) || []
  const list = Array.isArray(tasks) ? tasks : []
  for (const t of list) {
    if (!t || typeof t !== 'object') continue
    const tid = String(t.taskId || '')
    const name = String(t.taskName || '')
    if (tid === '11' || tid === '1011' || name.indexOf('领地伙伴') >= 0) {
      const status = t.taskStatus
      const proc = String(t.taskProcess || '').toLowerCase()
      const done = status === 1 || status === '1' || status === true || proc === 'done' || proc === 'completed'
      return { done: !!done, desc: (name || tid) + ' taskStatus=' + String(status) }
    }
  }
  return { done: false, desc: '任务列表中未找到领地伙伴任务' }
}

// 领地伙伴打卡完整流程：活动校验 -> 选门店 -> 资格 -> 评分维度 -> 提交(风控头) -> 复查能量体
async function partnerClockinFlow(cred, opts) {
  opts = opts || {}
  const t = await C.ensureToken(cred)
  if (!t.token) return { ok: false, code: 'NO_TOKEN', cred: t.cred,
    storeName: '', hbId: '', before: null, after: null, delta: 0, detail: t.error }
  const token = t.token, did = cred.deviceId || ''
  const star = opts.star != null ? opts.star : 5
  const content = opts.content || '门店环境不错，服务热情，值得推荐！'
  const forceHbId = String(opts.hbId || '').trim()
  const result = { ok: false, cred: t.cred, storeName: '', hbId: forceHbId,
    before: null, after: null, delta: 0, star: star }

  // 0) 任务状态幂等：今日「领地伙伴打卡」已完成直接跳过
  const taskMap = await C.getTaskStatusMap(token)
  if (C.taskDoneByKeyword(taskMap, '领地') && C.taskDoneByKeyword(taskMap, '打卡')) {
    result.ok = true; result.done = true; result.already = true
    result.code = 'OK'
    result.detail = '今日「领地伙伴打卡」任务已完成，幂等跳过'
    return result
  }

  // 1) 活动开启校验
  const active = await partnerCall('GET', C.EP_PARTNER_ACTIVE, token)
  if (String(active.code) === '200' || String(active.code) === 'success') {
    const d = active.data
    if (d === false || (d && typeof d === 'object' && d.active === false)) {
      result.code = 'PARTNER_INACTIVE'
      result.detail = '领地伙伴打卡活动当前未开启'
      return result
    }
  }

  // 2) 门店选取（指定 hbId，或从列表挑第一个今日可打卡的门店）
  let store = {}
  let hbId = forceHbId
  if (hbId) {
    const detail = await partnerCall('GET', C.EP_PARTNER_DETAIL, token, null, { hbId: hbId })
    store = partnerExtractStore(detail)
    if (!Object.keys(store).length) store = { hbId: hbId, hbName: '' }
  } else {
    const listing = await partnerCall('GET', C.EP_PARTNER_LIST, token, null, { pageNum: 1, pageSize: 10 })
    const data = listing && listing.data
    const items = data && Array.isArray(data.items) ? data.items : (Array.isArray(data) ? data : [])
    for (const item of items.slice(0, 10)) {
      if (!item || typeof item !== 'object') continue
      const cand = String(item.hbId || '')
      if (!cand) continue
      const check = await partnerCall('GET', C.EP_PARTNER_CHECK, token, null, { hbId: cand })
      const cav = check && check.data
      const available = cav === true || (cav && typeof cav === 'object' && !!cav.available)
      if (available) {
        hbId = cand
        const detail = await partnerCall('GET', C.EP_PARTNER_DETAIL, token, null, { hbId: cand })
        store = partnerExtractStore(detail)
        if (!Object.keys(store).length) store = partnerExtractStore({ data: item })
        break
      }
    }
  }
  result.hbId = hbId
  if (!hbId) {
    result.code = 'NO_STORE'
    result.detail = '未找到今日可打卡的领地伙伴门店（名额已满，或接口未返回可用门店）'
    return result
  }
  if (!store.hbId) store.hbId = hbId
  result.storeName = String(store.hbName || '')

  // 3) 评分维度
  const contact = await partnerCall('GET', C.EP_PARTNER_CONTACT, token, null, { contactCodeStatus: 1 })
  const dimensions = partnerDimensions(contact, star)

  // 4) 提交打卡（带风控头）+ 复查；未到账且提交未明确落地则重新执行，明确业务拒绝立即停止
  const before = await C.queryGrowth(token)
  const rr = await C.writeReplay(
    async function () {
      const body = partnerClockinBody(store, hbId, content, dimensions)
      const extra = {
        'use_security': 'true',
        'risk_type': '3',
        'risk_request_info': partnerRiskInfo(store, hbId)
      }
      const sinceMs = Date.now()
      const submit = await partnerCall('POST', C.EP_PARTNER_CLOCKIN, token, body, null, extra)
      return { submit: submit, sinceMs: sinceMs, needValidate: partnerNeedValidate(submit) }
    },
    async function (sub) {
      if (sub.needValidate) return { landed: true }
      const after = await C.pollUntil(
        function () { return C.queryGrowth(token) },
        function (v) { return v != null && before != null && Number(v) > Number(before) }
      )
      let delta = 0
      try { delta = (before != null && after != null) ? Number(after) - Number(before) : 0 } catch (e) { delta = 0 }
      if (!isFinite(delta)) delta = 0
      const credit = await partnerClockinCredited(token, sub.sinceMs)
      return { landed: credit.credited || delta > 0 || C.isOk(sub.submit),
        value: after, delta: delta, credit: credit }
    },
    { shouldStop: function (sub) {
      return sub.needValidate || C.looksAuthFailed(sub.submit) ||
        (!C.isOk(sub.submit) && !C.isTransientBiz(sub.submit))
    } }
  )
  const sub = rr.result || {}
  const submit = sub.submit
  const after = rr.verify && rr.verify.value
  const delta = (rr.verify && rr.verify.delta) || 0
  const credit = (rr.verify && rr.verify.credit) || { credited: false, desc: '' }
  const needValidate = !!sub.needValidate
  result.before = before; result.after = after; result.delta = delta
  result.submit = { code: submit && submit.code, message: submit && submit.message }
  result.credit = credit
  result.attempts = rr.attempts
  result.replayed = rr.replayed
  console.log('[partnerClockinFlow] ' + JSON.stringify({
    hbId: hbId, storeName: result.storeName, star: star,
    submitCode: submit && submit.code, needValidate: needValidate,
    before: before, after: after, delta: delta, credited: credit.credited,
    attempts: rr.attempts, replayed: rr.replayed
  }))

  if (needValidate) {
    result.code = 'PARTNER_NEED_VALIDATE'
    result.detail = '打卡受阻：服务端要求极验滑块二次校验（need.validate.check），请在领克APP对该门店手动过一次滑块后重试'
    return result
  }
  if (credit.credited || delta > 0) {
    result.ok = true; result.already = false; result.code = 'OK'
    result.detail = credit.credited ? ('打卡完成，能量体已到账（' + credit.desc + '）') : ('打卡完成，能量体 +' + delta + ' 到账')
    return result
  }
  // 提交成功但能量未涨：服务端幂等（今日已领）或到账延迟，按「今日已完成」处理（与分享 v8 一致）
  if (C.isOk(submit)) {
    result.ok = true; result.already = true; result.code = 'OK'
    result.detail = '今日领地伙伴打卡任务已完成（提交成功，能量体可能有延迟或今日奖励已领取），能量体 ' + before + '→' + after
    return result
  }
  result.code = 'PARTNER_FAIL'
  result.detail = '打卡失败：提交未成功（code=' + String((submit && submit.code) || '空') +
    (submit && submit.message ? '，' + String(submit.message).slice(0, 60) : '') + '，已尝试 ' + rr.attempts + ' 次）'
  return result
}

Object.assign(C, {
  energyGrowthFlow,
  partnerCall,
  partnerCallOnce,
  partnerClockinBody,
  partnerClockinCredited,
  partnerClockinFlow,
  partnerDimensions,
  partnerExtractStore,
  partnerNeedValidate,
  partnerQrUrl,
  partnerQuote,
  partnerRiskInfo,
  partnerTaskDone
})
