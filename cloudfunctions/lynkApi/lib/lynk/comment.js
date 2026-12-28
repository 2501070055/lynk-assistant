// lib/lynk/comment.js — lynk.js 按域拆分模块（comment）
const C = require('./core.js')
const DEFAULT_COMMENTS = [
  '写得真好，感谢分享！',
  '这篇文章干货满满，收藏了慢慢看',
  '说得很到位，点赞支持一下',
  '感谢分享，看完收获很大',
  '内容很实用，正好解决了我的疑问',
  '写得不错，期待作者更多好文',
  '看完很有启发，谢谢分享',
  '讲得清楚明白，受益匪浅',
  '好文章，已经转发给朋友了',
  '这个观点很新颖，学到了',
  '写得深入浅出，赞一个',
  '感谢作者用心分享，支持！',
  '很受用的一篇文章，感谢',
  '分析得很透彻，值得反复阅读',
  '写得很详细，对新手很友好',
  '一直在关注这个话题，写得很好',
  '这篇文章质量很高，点赞',
  '说得很有道理，学习了',
  '感谢楼主分享这么好的内容',
  '图文并茂，看起来很舒服',
  '看完豁然开朗，感谢作者',
  '很真诚的分享，支持一下'
]

// ===========================================================================
// 文章评论（UAA H5 204644386 + 按签发形态发送 token，源自 vendor.ed9b2629.js lynkco-reply）
// 对应任务 taskId=2011（评论加精 +2 能量体）/ taskId=14（Co积分）。
// 普通评论发布本身不加能量；"评论加精"由服务端判定，成功后才可能 +2。
// ===========================================================================
function buildCommentBody(articleId, content, authorId, cover) {
  return {
    content: content,
    insideMessage: {
      accountId: authorId || '',
      param: {
        contentType: '文章',
        contentTitle: String(content || '').slice(0, 50),
        baseContent: cover || '',
        baseType: 1
      }
    },
    insideMessageJumpUrl: C.COMMENT_JUMP_URL.replace('{id}', articleId)
  }
}

// 发表评论：H5 签名 + 按签发形态发送 token + Partner UA/Origin/Referer，无风控头。
// query 参数与 h5Sign 用同一组 params，保证签名串与实际请求一致。
async function postComment(token, articleId, content, authorId, cover) {
  const params = {
    displayParentId: '0',
    isPublishLocation: 'false',
    logicalParentId: '0',
    relaCode: articleId,
    relaTypeCode: 'content',
    pageType: '2',
    additionalRelaCode: 'undefined'
  }
  const body = buildCommentBody(articleId, content, authorId, cover)
  return await C.partnerCall('POST', C.EP_COMMENT_CREATE, token, body, params)
}

// 评论加精到账判定：sinceMs 起 growth 流水中出现含「评论」或 businessName 匹配的正向记录。
// 评论加精能量体可能记为「评论加精」等名称，兼容匹配评论关键词；如无精确名称，则以 sinceMs 后新增 growth 为准。
async function commentCredited(token, sinceMs) {
  const rows = await C.energyGrowthFlow(token)
  for (const x of rows) {
    let ts = 0
    try { ts = Number(x.createAt || 0) } catch (e) {}
    if (ts >= sinceMs) {
      const name = String(x.businessName || '')
      const g = Number(x.growth || 0)
      if (g > 0 && (/评论/.test(name) || /加精/.test(name))) {
        return { credited: true, desc: '+' + String(x.growth) + ' 能量体 (' + name + ')' }
      }
    }
  }
  return { credited: false, desc: '' }
}

// 评论加精任务的默认评论文案池：每次随机取一条，避免每天评论内容完全一样。
// 文案均为正向、有内容的短评，兼顾真实感与"被加精"概率。

// 文章评论完整流程（对齐参考仓库 run_auto_comment）：
// 任务状态幂等 -> 取文（广场/匿名列表）-> 详情拿作者/封面 -> partner 通道发评论（按签发形态首选）
// -> 能量体差额 + 流水判定到账；validate 风控如实降级。
async function commentFlow(cred, opts) {
  opts = opts || {}
  const t = await C.ensureToken(cred)
  if (!t.token) return { ok: false, code: 'NO_TOKEN', cred: t.cred,
    articleId: '', title: '', content: '', before: null, after: null, delta: 0, detail: t.error }
  const token = t.token, did = cred.deviceId || ''
  const mini = !!t.mini
  const content = String(opts.content || '').trim() ||
    DEFAULT_COMMENTS[Math.floor(Math.random() * DEFAULT_COMMENTS.length)]
  const result = { ok: false, cred: t.cred, articleId: '', title: '', content: content,
    before: null, after: null, delta: 0, credit: null }

  // 0) 任务状态幂等：今日评论任务已完成直接跳过
  const taskMap = await C.getTaskStatusMap(token)
  if (C.taskDoneByKeyword(taskMap, '评论')) {
    result.ok = true; result.done = true; result.already = true
    result.code = 'OK'
    result.detail = '今日文章评论任务已完成，幂等跳过'
    return result
  }

  // 1) 取文章（指定 id 或探索广场 / 匿名列表最新文章）
  let articleId = String(opts.articleId || '').trim()
  let title = ''
  if (!articleId) {
    let latest = await C.getLatestArticle(token, did, C.EXPLORE_SQUARE_PAGE_COUNT, { bareToken: mini })
    if (!latest || !latest.articleId) latest = await C.pickExploreArticle()
    if (!latest || !latest.articleId) {
      result.code = 'NO_ARTICLE'
      result.detail = '未从探索广场/文章列表抓到真实文章，评论终止'
      return result
    }
    articleId = latest.articleId
    title = latest.title || ''
  }
  result.articleId = articleId

  // 2) 文章详情拿作者/封面（真机必先打开文章），并解析 meta
  const detail = await C.viewArticle(token, articleId, did, { bareToken: mini })
  const meta = C.parseArticleMeta(detail.resp || {})
  if (!meta.title) meta.title = title
  result.title = meta.title

  // 3) 发表评论（partner 通道）+ 复查；发布确认成功或流水确认已发即停，仅网络异常/超时才重发
  // 注意：加精奖励由服务端判定、可能延迟，不能仅凭「能量体没涨」重发评论，否则会重复发帖
  const before = await C.queryGrowth(token)
  result.before = before
  // 本地当日去重的落痕点：确认评论已发出（发布接口成功，或评论流水已确认）就立即
  // 通知上层写「当日已提交评论」，不等后续复查结果，避免复查异常导致本地没留痕而重发。
  // 风控、鉴权失败、明确业务拒绝、网络超时未确认时不会触发。
  let submittedNotified = false
  const notifySubmitted = async function (code) {
    if (submittedNotified || typeof opts.onSubmitted !== 'function') return
    submittedNotified = true
    try {
      await opts.onSubmitted({ articleId: articleId, title: result.title, content: content,
        code: code, at: Date.now() })
    } catch (e) {
      console.log('[commentFlow] onSubmitted failed', e && e.message)
    }
  }
  const rr = await C.writeReplay(
    async function (i) {
      const sinceMs = Date.now()
      const resp = await postComment(token, articleId, content, meta.authorId, meta.cover)
      const code = resp && resp.code != null ? String(resp.code) : ''
      const okSub = code === '200' || code === 'success'
      if (okSub) await notifySubmitted(code)
      // 鉴权类响应不等于凭据真的失效：用只读探测复核当前 token，
      // 区分「领克单接口瞬时异常」与「登录凭据失效」，避免误熔断连累当天其余任务。
      const authHit = !okSub && (C.isTokenError(resp) || C.looksAuthFailed(resp))
      let tokenAlive = false
      if (authHit) {
        try {
          const pr = await C.probeToken(token)
          tokenAlive = !!(pr && pr.ok)
        } catch (e) { tokenAlive = false }
        if (tokenAlive) console.log('[commentFlow] transient auth error but token alive, code=' + code)
      }
      return { resp: resp, code: code, validate: code.indexOf('validate') >= 0,
        ok: okSub, sinceMs: sinceMs, attempt: i + 1, authHit: authHit, tokenAlive: tokenAlive }
    },
    async function (sub) {
      if (sub.validate) return { landed: true }
      const after = await C.pollUntil(
        function () { return C.queryGrowth(token) },
        function (v) { return v != null && before != null && Number(v) > Number(before) }
      )
      const credit = await commentCredited(token, sub.sinceMs)
      if (credit.credited) await notifySubmitted(sub.code)
      return { landed: sub.ok || credit.credited, value: after, credit: credit }
    },
    { shouldStop: function (sub) {
      if (sub.validate) return true
      // 探测确认 token 失效 → 立即停止；探测有效仅评论接口瞬时鉴权异常 →
      // 先复查是否已发出，未发出则安全重发一次（最多两次提交，防重复发帖/风控）
      if (sub.authHit) return !sub.tokenAlive || sub.attempt >= 2
      return !sub.ok && !C.isTransientBiz(sub.resp)
    } }
  )
  const sub = rr.result || {}
  const code = sub.code || ''
  const resp = sub.resp
  const ok = !!sub.ok
  result.attempts = rr.attempts
  result.replayed = rr.replayed
  if (sub.validate) {
    result.code = 'COMMENT_VALIDATE'
    result.detail = '发表评论触发极验风控（' + code + '），本次跳过'
    return result
  }

  // 4) 复查能量体与评论流水
  const after = rr.verify && rr.verify.value
  const credit = (rr.verify && rr.verify.credit) || { credited: false, desc: '' }
  result.after = after
  if (before != null && after != null) result.delta = after - before
  result.credit = credit

  console.log('[commentFlow] ' + JSON.stringify({
    articleId: articleId, title: result.title, content: content.slice(0, 40),
    postCode: code, ok: ok, before: before, after: after, delta: result.delta,
    credited: credit.credited, attempts: rr.attempts, replayed: rr.replayed,
    authHit: !!sub.authHit, tokenAlive: sub.tokenAlive === true
  }))

  if (ok || credit.credited) {
    result.ok = true
    result.code = 'OK'
    result.already = false
    result.detail = credit.credited
      ? ('评论已发布，评论加精奖励到账（' + credit.desc + '）')
      : (result.delta > 0 ? ('评论已发布，能量体 +' + result.delta + ' 到账') : '评论已成功发布（加精奖励由服务端判定，可能有延迟）')
    return result
  }
  if (C.isTokenError(resp) || C.looksAuthFailed(resp)) {
    // 只读探测仍确认 token 有效 → 属领克接口瞬时鉴权异常，不写 TOKEN_INVALID / 不触发熔断，
    // 保留当天补跑机会（定时任务按 30 分钟延迟最多再补跑 2 次）
    if (sub.tokenAlive === true) {
      result.code = 'COMMENT_FAIL'
      result.detail = '评论接口瞬时鉴权异常（登录凭据探测有效，' + (code || '空') +
        '，已尝试 ' + rr.attempts + ' 次），等待补跑重试'
      return result
    }
    result.code = 'TOKEN_INVALID'
    result.detail = '登录凭据已失效，请重新登录'
    return result
  }
  result.code = 'COMMENT_FAIL'
  result.detail = '评论失败：发布未成功（code=' + (code || '空') +
    (resp && resp.message ? '，' + String(resp.message).slice(0, 60) : '') + '，已尝试 ' + rr.attempts + ' 次）'
  return result
}

Object.assign(C, {
  DEFAULT_COMMENTS,
  buildCommentBody,
  commentCredited,
  commentFlow,
  postComment
})
