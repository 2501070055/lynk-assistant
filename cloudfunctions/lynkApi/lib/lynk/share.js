// lib/lynk/share.js — lynk.js 按域拆分模块（share）
const C = require('./core.js')

// =========================================================================
// 文章分享协议（移植自 lynk_all_in_one.py 的 share_protocol_flow / share_daily_flow）
// 纯 HTTP，不依赖浏览器：取文章 -> getShareCode -> 匿名 shareReporting -> 能量差判定
// =========================================================================

// 递归查找广场响应里第一个"文章"（只认 articleId，不认 dynamicId）
function findArticle(value) {
  if (value && typeof value === 'object') {
    if (!Array.isArray(value) && value.articleId) {
      return { articleId: String(value.articleId), title: String(value.title || value.content || '') }
    }
    for (const k of Object.keys(value)) {
      const found = findArticle(value[k])
      if (found) return found
    }
  } else if (Array.isArray(value)) {
    for (const item of value) {
      const found = findArticle(item)
      if (found) return found
    }
  }
  return null
}

function articleShareUrl(articleId) {
  return 'https://app.lynkco.com/lynkco-app-h5/article?id=' + articleId +
    '&isShare=lynkco%3A%2F%2Fwx%2F%3FrouteUrl%3D%2Fpages%2Fexploration%2Farticle%2Findex.js%3Fid%3D' + articleId
}

// 分享接口专用调用：native 签名 + 设备头 + 落地页 Origin，带 use_security（小程序凭据传 bareToken）
async function shareCall(method, path, token, body, deviceId, query, opts) {
  const bodyBuf = body ? Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8') : null
  const headers = C.nativeSign(method, path, token, bodyBuf ? bodyBuf.toString('utf8') : '', query, null, null,
    { bareToken: !!(opts && opts.bareToken) })
  Object.assign(headers, {
    'ca_version': '1', 'x-requiretoken': 'false', 'use_security': 'true', 'appVersion': C.APP_VERSION
  })
  Object.assign(headers, C.deviceHeaders(deviceId, token))
  headers['Origin'] = C.H5_SHARE_ORIGIN
  headers['Referer'] = C.H5_SHARE_ORIGIN + '/'
  let fullPath = path
  if (query && Object.keys(query).length) {
    const qs = Object.keys(query).filter(function (k) { return query[k] != null && query[k] !== '' })
      .map(function (k) { return encodeURIComponent(k) + '=' + encodeURIComponent(query[k]) }).join('&')
    if (qs) fullPath += '?' + qs
  }
  const r = await C.request(C.API_BASE, fullPath, method, headers, bodyBuf, 25000)
  return r.data || {}
}

// 匿名探索列表（v3/list，不带 token）：取随机可用文章（参考仓库 pick_random_explore_article）
async function pickExploreArticle() {
  for (let page = 1; page <= 2; page++) {
    const path = C.EP_EXPLORE_LIST_V3 + '?pageNum=' + page + '&pageSize=20'
    let body = null
    try {
      body = await C.uaaH5Request('GET', path, '', null, null, 15000, { tokenStyle: 'none' })
    } catch (e) { body = null }
    const items = body && body.data && body.data.queryResult && body.data.queryResult.items
    if (!Array.isArray(items)) continue
    const valid = items.filter(function (it) {
      const id = it && it.id != null ? String(it.id).trim() : ''
      return !!id && id.toLowerCase() !== 'null'
    })
    if (valid.length) {
      const pick = valid[Math.floor(Math.random() * valid.length)]
      return { articleId: String(pick.id).trim(), title: String(pick.title || pick.articleTitle || '') }
    }
  }
  return null
}

// 翻探索广场（先 hot 再 new）取一篇真实文章的 articleId；全部失败再回退匿名 v3 列表
async function getLatestArticle(token, deviceId, pages, opts) {
  pages = pages || C.EXPLORE_SQUARE_PAGE_COUNT
  for (const sort of [C.EXPLORE_SQUARE_SORT, 'new']) {
    for (let pageNo = 1; pageNo <= pages; pageNo++) {
      const body = JSON.stringify({ dynamicSort: sort, uniqueId: '', refreshType: 'MORE', pageNo: pageNo })
      const resp = await shareCall('POST', C.EP_EXPLORE_SQUARE_INDEX, token, body, deviceId, null, opts)
      const found = findArticle(resp)
      if (found) return found
    }
  }
  return await pickExploreArticle()
}

// 模拟点进文章详情，触发浏览埋点（分享奖励依赖），并回填标题/作者/封面
// 优先 UAA H5 裸 token（APP 与小程序凭据均可用），失败再回退 native 分享通道
async function viewArticle(token, articleId, deviceId, opts) {
  let resp = null
  try {
    resp = await C.uaaH5Request('GET', C.EP_ARTICLE_CONTENT + articleId + '?typeCode=content', token, null, null, C.HTTP_TIMEOUT_MS)
  } catch (e) { resp = null }
  if (!resp || !C.isOk(resp)) {
    try {
      resp = await shareCall('GET', C.EP_ARTICLE_CONTENT + articleId, token, null, deviceId, { typeCode: 'content' }, opts)
    } catch (e) { if (!resp) resp = null }
  }
  const data = resp && resp.data
  let inner = {}
  if (data && typeof data === 'object') inner = (data.data && typeof data.data === 'object') ? data.data : data
  return { ok: C.isOk(resp), title: inner && inner.title ? String(inner.title) : '', resp: resp }
}

// 从文章详情响应递归提取 authorId / cover / title（兼容 data.data 等多层包装，过滤 "null" 字符串）
function parseArticleMeta(resp) {
  const found = { authorId: '', cover: '', title: '' }
  function walk(node) {
    if (!node || typeof node !== 'object') {
      if (Array.isArray(node)) node.forEach(walk)
      return
    }
    const keys = ['authorId', 'videoCover', 'coverUrl', 'coverImage', 'title']
    for (const k of keys) {
      const val = node[k]
      if (val == null || val === '' || String(val).toLowerCase() === 'null') continue
      if (k === 'authorId' && !found.authorId) found.authorId = String(val)
      else if ((k === 'videoCover' || k === 'coverUrl' || k === 'coverImage') && !found.cover) found.cover = String(val)
      else if (k === 'title' && !found.title) found.title = String(val)
    }
    Object.keys(node).forEach(function (k) {
      const v = node[k]
      if (v && typeof v === 'object') walk(v)
    })
  }
  walk(resp)
  return found
}

// 文章分享落地链接（参考仓库 build_share_link）
function sharePageLink(articleId, shareCode) {
  const deep = 'lynkco://wx/?routeUrl=/pages/exploration/article/index.js?id=' + articleId
  let link = C.SHARE_PAGE_URL + '?id=' + articleId + '&isShare=' + encodeURIComponent(deep)
  if (shareCode) link += '&shareCode=' + encodeURIComponent(shareCode)
  return link
}

// getShareCode：UAA H5 通道 + 风控头（use_security / risk_type / risk_request_info），
// 对齐参考仓库 run_auto_share；返回 data 为 shareCode 字符串（需 16 位以上十六进制）。
async function getShareCode(token, deviceId, articleId, openTime) {
  const aid = String(articleId || C.DEFAULT_SHARE_CONTENT_ID)
  const riskInfo = JSON.stringify({
    openTimeStamp: openTime || Date.now(),
    shareContentType: 1,
    shareContentURL: sharePageLink(aid)
  })
  let data = {}
  try {
    data = await C.uaaH5Request('GET', C.EP_GET_SHARE_CODE, token, null, {
      'use_security': 'true',
      'risk_type': '1',
      'appVersion': '4.3.1',
      'risk_request_info': riskInfo
    }, 25000)
  } catch (e) {
    data = { code: 'EXCEPTION', message: (e && e.message) || 'getShareCode 请求异常' }
  }
  const rawData = data && data.data
  const sc = typeof rawData === 'string' ? rawData.trim()
    : (rawData && typeof rawData === 'object' && rawData.shareCode ? String(rawData.shareCode).trim() : '')
  const rawAll = JSON.stringify(data || {})
  console.log('[getShareCode][h5-risk] code=' + String(data && data.code || '') + ' hasCode=' + !!sc +
    ' body=' + rawAll.slice(0, 300))
  return {
    code: data && data.code != null ? data.code : undefined,
    message: data && data.message != null ? data.message : '',
    data: sc,
    raw: rawAll.slice(0, 200)
  }
}

// 点击方匿名上报（H5 签名，不带 token/设备头），这是加分的决定性动作
async function shareReporting(shareCode, businessNo) {
  const params = { shareCode: shareCode }
  const sig = C.h5Sign('POST', C.EP_SHARE_REPORTING, params)
  const headers = Object.assign({}, sig, {
    'content-type': 'application/json',
    'Origin': C.H5_SHARE_ORIGIN,
    'Referer': C.H5_SHARE_ORIGIN + '/'
  })
  const body = Buffer.from(JSON.stringify({
    businessNo: businessNo,
    eventData: { firstClassification: '文章', secondClassification: '' }
  }), 'utf8')
  let fullPath = C.EP_SHARE_REPORTING + '?shareCode=' + encodeURIComponent(shareCode)
  const r = await C.request(C.API_BASE, fullPath, 'POST', headers, body, 25000)
  const d = r.data || {}
  // 带上 HTTP 状态：2xx 即视为上报成功（能量到账可能有延迟，不能只看 body.code）
  return Object.assign({}, d, { __status: r.status })
}

function energyPoint(resp) {
  // nativeCall 返回 {status, data:{code, data:{point}}}，能量在 data.data.point。
  // 旧代码只取 resp.data.point（那是 {code,data} 对象，没有 point）→ 永远 undefined，
  // 导致能量差判定失效。逐层兼容多种结构。
  const d0 = resp && resp.data
  if (!d0) return null
  if (typeof d0 === 'object') {
    if (d0.point != null) return d0.point
    const d1 = d0.data
    if (d1 && typeof d1 === 'object' && d1.point != null) return d1.point
  }
  return null
}

// 能量查询：小程序凭据走 H5 裸 token；APP 凭据沿用 native 通道
async function queryEnergy(token, deviceId, opts) {
  const mini = !!(opts && opts.mini)
  if (mini) {
    try {
      const body = await C.uaaH5Request('GET', C.EP_ENERGY, token, null, null, 15000)
      return { data: body }
    } catch (e) {}
  }
  return C.nativeCall('GET', C.EP_ENERGY, token, null, deviceId)
}

function shareAlreadyDone(resp) {
  if (!resp) return false
  const msg = String(resp.message || '')
  return ['已分享', '已领取', '今日已', '已结束'].some(function (k) { return msg.indexOf(k) >= 0 })
}

// 完整分享流程（对齐参考仓库 run_auto_share）：
// 任务状态幂等 → 取文章（广场/匿名列表，兜底默认文章）→ 详情 → getShareCode（校验 16+ 位十六进制）
// → reporting(99) → countingservice/add → 匿名 shareReporting → 复核任务 10 与能量体差额
// 返回 { ok, done, already, articleId, title, before, after, delta, detail, link, shareCode, report }
async function shareFlow(cred) {
  const t = await C.ensureToken(cred)
  if (!t.token) return { ok: false, code: 'NO_TOKEN', cred: t.cred,
    articleId: '', title: '', before: null, after: null, delta: 0, detail: t.error }
  const token = t.token, did = cred.deviceId || ''
  const mini = !!t.mini
  const base = { ok: false, cred: t.cred, articleId: '', title: '',
    before: null, after: null, delta: 0 }

  // 0) 任务状态幂等：今日「分享热爱」已完成直接跳过，不再重复请求
  const taskMap = await C.getTaskStatusMap(token)
  if (C.taskDoneByKeyword(taskMap, '分享热爱')) {
    base.ok = true; base.done = true; base.already = true
    base.detail = '今日「分享热爱」任务已完成，幂等跳过'
    return base
  }

  // 1) 取文章（探索广场 -> 匿名 v3 列表 -> 默认文章）
  let article = await getLatestArticle(token, did, C.EXPLORE_SQUARE_PAGE_COUNT, { bareToken: mini })
  if (!article || !article.articleId) article = await pickExploreArticle()
  const articleId = (article && article.articleId) ? String(article.articleId) : C.DEFAULT_SHARE_CONTENT_ID
  let title = (article && article.title) || ''
  const viewed = await viewArticle(token, articleId, did, { bareToken: mini })
  if (viewed.title) title = viewed.title
  base.articleId = articleId
  base.title = title

  // 2) 能量体基线（重发期间固定，避免基线漂移）
  const before = await C.queryGrowth(token)
  base.before = before
  const payload = { businessNo: articleId, eventData: { firstClassification: '文章', secondClassification: '' } }

  // 3+4) 取 shareCode + 三步上报闭环；复查未到账则整套重新执行，明确业务拒绝立即停止
  const rr = await C.writeReplay(
    async function () {
      const sub = { openTime: Date.now(), codeStr: '', scRes: null, shareCode: '', report: null, stop: false }
      const scRes = await getShareCode(token, did, articleId, sub.openTime)
      const codeStr = String(scRes.code == null ? '' : scRes.code)
      sub.scRes = scRes; sub.codeStr = codeStr
      base.shareCode = { code: scRes.code, message: scRes.message }
      if (codeStr.indexOf('validate') >= 0) {
        sub.code = 'SHARE_VALIDATE'; sub.detail = '分享码申请触发极验风控（' + codeStr + '），本次跳过'; sub.stop = true
        return sub
      }
      if (codeStr !== 'success' && codeStr !== '200') {
        if (C.looksAuthFailed(scRes)) {
          sub.code = 'TOKEN_INVALID'; sub.detail = '登录凭据已失效，请重新登录'
        } else {
          sub.code = 'SHARE_CODE_FAIL'
          sub.detail = '获取 shareCode 失败：' + (codeStr || '空') + ' ' + String(scRes.message || '').slice(0, 80)
        }
        sub.stop = true
        return sub
      }
      const shareCode = String(scRes.data || '').trim()
      if (!/^[A-Fa-f0-9]{16,}$/.test(shareCode)) {
        sub.code = 'SHARE_CODE_BAD'
        sub.detail = 'shareCode 格式异常（需 16 位以上十六进制）：' + shareCode.slice(0, 16)
        sub.stop = true
        return sub
      }
      sub.shareCode = shareCode
      const steps = [
        ['reporting', C.EP_SHARE_REPORTING_TYPE + '?type=99', payload, mini ? 'bare' : 'bearer'],
        ['countingservice', C.EP_SHARE_COUNT_ADD + '?itemId=' + encodeURIComponent(articleId) + '&types=ShareCount', {}, mini ? 'bare' : 'bearer'],
        ['shareReporting', C.EP_SHARE_REPORTING + '?shareCode=' + encodeURIComponent(shareCode), payload, 'none']
      ]
      for (const step of steps) {
        let res = null
        try {
          res = await C.uaaH5Request('POST', step[1], token, step[2], null, 25000,
            { tokenStyle: step[3] === 'none' ? 'none' : 'bare' })
        } catch (e) {
          res = { code: 'EXCEPTION', message: (e && e.message) || '请求异常' }
        }
        if (step[0] === 'shareReporting') sub.report = res
        const stepOk = C.isOk(res) || (step[0] === 'shareReporting' && res && String(res.__status) === '200')
        if (!stepOk) {
          if (C.looksAuthFailed(res)) {
            sub.code = 'TOKEN_INVALID'; sub.detail = '登录凭据已失效，请重新登录'; sub.stop = true
          } else if (!C.isTransientBiz(res)) {
            sub.code = 'SHARE_STEP_FAIL'
            sub.detail = '分享步骤 ' + step[0] + ' 失败：' + String((res && res.code) || '') + ' ' +
              String((res && (res.message || res.msg)) || '').slice(0, 80)
            sub.stop = true
          }
          return sub
        }
      }
      return sub
    },
    async function (sub) {
      if (sub.stop) return { landed: false }
      const after = await C.pollUntil(
        function () { return C.queryGrowth(token) },
        function (v) { return v != null && before != null && Number(v) > Number(before) }
      )
      const tasksAfter = await C.getEnergyTasks(token)
      let taskDone = false
      tasksAfter.forEach(function (x) {
        if (x && String(x.taskId) === C.TASK_ID_SHARE && Number(x.taskStatus || 0) === 1) taskDone = true
      })
      let delta = 0
      try { delta = (before != null && after != null) ? Number(after) - Number(before) : 0 } catch (e) { delta = 0 }
      if (!isFinite(delta)) delta = 0
      return { landed: delta > 0 || taskDone, value: after, delta: delta, taskDone: taskDone }
    },
    { shouldStop: function (sub) { return !!sub.stop } }
  )
  const sub = rr.result || {}
  if (sub.stop) {
    base.code = sub.code; base.detail = sub.detail
    base.report = sub.report ? { code: sub.report.code, message: sub.report.message } : null
    base.attempts = rr.attempts; base.replayed = rr.replayed
    return base
  }
  const after = (rr.verify && rr.verify.value) || null
  const delta = (rr.verify && rr.verify.delta) || 0
  const taskDone = !!(rr.verify && rr.verify.taskDone)
  base.after = after
  base.delta = delta
  base.link = sharePageLink(articleId, sub.shareCode)
  base.report = sub.report ? { code: sub.report.code, message: sub.report.message, status: sub.report.__status } : null
  base.ok = true; base.done = true; base.already = false
  base.detail = delta > 0
    ? ('分享热爱完成：能量体 +' + delta + ' 到账（article=' + articleId + '）')
    : (taskDone
      ? ('分享热爱任务已完成（article=' + articleId + '）')
      : ('分享上报已提交（已重发 ' + rr.replayed + ' 次，任务状态待服务端刷新，article=' + articleId + '）'))
  base.attempts = rr.attempts; base.replayed = rr.replayed
  console.log('[shareFlow][ref] ' + JSON.stringify({
    articleId: articleId, code: sub.codeStr, shareCode: String(sub.shareCode || '').slice(0, 8), hasCode: !!sub.shareCode,
    before: before, after: after, delta: delta, taskDone: taskDone, attempts: rr.attempts, replayed: rr.replayed
  }))
  return base
}

Object.assign(C, {
  articleShareUrl,
  energyPoint,
  findArticle,
  getLatestArticle,
  getShareCode,
  parseArticleMeta,
  pickExploreArticle,
  queryEnergy,
  shareAlreadyDone,
  shareCall,
  shareFlow,
  sharePageLink,
  shareReporting,
  viewArticle
})
