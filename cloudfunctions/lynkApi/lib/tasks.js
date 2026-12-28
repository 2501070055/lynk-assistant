// cloudfunctions/lynkApi/lib/tasks.js — 每日任务：文章分享 / 领地伙伴打卡 / 评论加精
// 三个任务共用 runDailyTask 模板：本地当日幂等 → 调领克 flow → 凭据回写/失效标记
// → 成功写当日任务与历史（同日去重、保留 60 条）→ 失败只写诊断，不覆盖历史。
const { bjDateStr } = require('./calendar.js')
const { ok, fail } = require('./response.js')

module.exports = function createTasks(ctx) {
  const lynk = ctx.lynk
  const getReadyConfig = ctx.getReadyConfig
  const getState = ctx.getState
  const setState = ctx.setState
  const updateCred = ctx.updateCred
  const credOf = ctx.credOf
  const markCredInvalid = ctx.markCredInvalid

  // 统一处理 flow 返回的凭据续期与失效标记
  async function handleFlowResult(oid, r) {
    if (r && r.cred) await updateCred(oid, r.cred)
    if (r && r.code === 'TOKEN_INVALID') await markCredInvalid(oid, r.msg || r.detail || '')
  }

  // 每日任务统一执行模板，保证幂等、历史截断、凭据回写、失败记录只维护一处。
  async function runDailyTask(oid, spec) {
    const cfg = await getReadyConfig(oid)
    if (!cfg) return fail('尚未配置领克账号，请先在配置页短信登录', 'NO_CONFIG')
    const st0 = await getState(oid) || {}
    const today = bjDateStr()

    // 兼容两种记录：新字段 lastXxxSuccessDay，以及旧版 xxxTask.ok + 今天的 at
    const todayDoneByNewField = st0[spec.dayField] === today
    const todayDoneByOldTask = !!(st0[spec.taskKey] && st0[spec.taskKey].ok && st0[spec.taskKey].at &&
      bjDateStr(st0[spec.taskKey].at) === today)
    // 评论专用兜底：评论已确认发出但后续复查/响应判定失败时，靠 lastCommentPostedDay 挡住重发
    const todayDoneByPosted = !!(spec.postedDayField && st0[spec.postedDayField] === today)
    if (!spec.force && (todayDoneByNewField || todayDoneByOldTask || todayDoneByPosted)) {
      const cached = st0[spec.taskKey] || {}
      const byPostedOnly = todayDoneByPosted && !todayDoneByNewField && !todayDoneByOldTask
      return ok(Object.assign({
        ok: true, done: true, already: true, delta: 0,
        detail: byPostedOnly ? '当日已成功发布评论（本地去重，无需重复）' : spec.alreadyText,
        notified: false
      }, spec.cachedFields(cached)))
    }

    const flowOpts = Object.assign({}, spec.flowOpts || {})
    // 评论专用：无论入口传入什么 flowOpts，都注入「已发出即落本地标记」回调，
    // 防止复查判定失败时没留痕、下次再发一条评论
    if (spec.postedDayField) {
      flowOpts.onSubmitted = async function (info) {
        try {
          const patch = {}
          patch[spec.postedDayField] = bjDateStr()
          patch.lastCommentPostedAt = (info && info.at) || Date.now()
          patch.lastCommentPostedArticleId = (info && info.articleId) || ''
          await setState(oid, patch)
        } catch (e) { /* 去重标记写失败不影响主流程 */ }
      }
    }
    const r = await spec.flow(credOf(cfg), flowOpts)
    await handleFlowResult(oid, r)

    if (r.ok) {
      const entry = Object.assign({
        at: Date.now(), day: today, ok: true, already: !!r.already, delta: r.delta || 0
      }, spec.entryFields(r))
      const patch = {}
      patch[spec.dayField] = today
      if (spec.postedDayField) patch[spec.postedDayField] = today
      patch[spec.taskKey] = entry
      patch[spec.historyKey] = [entry].concat((st0[spec.historyKey] || []).filter(function (h) {
        return !(h && h.day === today) // 同一天只保留最新一条
      }).slice(0, 59))
      await setState(oid, patch)
    } else {
      // 失败：只记录本次失败诊断，绝不覆盖历史成功记录（否则本地幂等会被自己抹掉）
      const patch = {}
      patch[spec.failKey] = Object.assign({
        at: Date.now(), detail: r.detail || '', code: r.code || ''
      }, spec.failFields ? spec.failFields(r) : {})
      await setState(oid, patch)
      // 透传 flow 原始业务码（如 PARTNER_INACTIVE 活动未开启），便于定时任务识别并跳过而非计入补跑
      return fail(r.detail || spec.failText, r.code || spec.failCode)
    }

    return ok(r)
  }

  const TASK_SPECS = {
    share: {
      dayField: 'lastShareSuccessDay', taskKey: 'shareTask',
      historyKey: 'shareHistory', failKey: 'lastShareFail',
      failText: '文章分享失败', failCode: 'SHARE_FAIL',
      alreadyText: '今日文章分享任务已完成（本地记录，无需重复）',
      cachedFields: function (c) { return { articleId: c.articleId || '', title: c.title || '' } },
      flow: function (cred) { return lynk.shareFlow(cred) },
      entryFields: function (r) { return { articleId: r.articleId || '', title: r.title || '', detail: r.detail || '' } },
      failFields: function (r) { return { shareCode: r.shareCode || null, report: r.report || null } }
    },
    partner: {
      dayField: 'lastPartnerSuccessDay', taskKey: 'partnerTask',
      historyKey: 'partnerHistory', failKey: 'lastPartnerFail',
      failText: '领地伙伴打卡失败', failCode: 'PARTNER_FAIL',
      alreadyText: '今日领地伙伴打卡已完成（本地记录，无需重复）',
      cachedFields: function (c) { return { storeName: c.storeName || '', hbId: c.hbId || '' } },
      flow: function (cred, opts) { return lynk.partnerClockinFlow(cred, opts) },
      entryFields: function (r) {
        return { storeName: r.storeName || '', hbId: r.hbId || '', star: r.star || 5, detail: r.detail || '' }
      },
      failFields: function (r) { return { submit: r.submit || null } }
    },
    comment: {
      dayField: 'lastCommentSuccessDay', postedDayField: 'lastCommentPostedDay',
      taskKey: 'commentTask',
      historyKey: 'commentHistory', failKey: 'lastCommentFail',
      failText: '文章评论失败', failCode: 'COMMENT_FAIL',
      alreadyText: '今日文章评论已完成（本地记录，无需重复）',
      cachedFields: function (c) { return { articleId: c.articleId || '', title: c.title || '' } },
      flow: function (cred, opts) { return lynk.commentFlow(cred, opts) },
      entryFields: function (r) {
        return {
          articleId: r.articleId || '', title: r.title || '', content: r.content || '',
          detail: r.detail || '', credit: r.credit || null
        }
      }
    }
  }

  function doShare(oid, force) {
    return runDailyTask(oid, Object.assign({ force: !!force }, TASK_SPECS.share))
  }

  function doPartnerClockin(oid, force, opts) {
    opts = opts || {}
    return runDailyTask(oid, Object.assign({ force: !!force }, TASK_SPECS.partner, {
      flowOpts: { hbId: (opts.hbId || ''), content: (opts.content || ''), star: (opts.star || 5) }
    }))
  }

  function doComment(oid, force, opts) {
    opts = opts || {}
    return runDailyTask(oid, Object.assign({ force: !!force }, TASK_SPECS.comment, {
      flowOpts: { articleId: (opts.articleId || ''), content: (opts.content || '') }
    }))
  }

  return { doShare, doPartnerClockin, doComment, runDailyTask, handleFlowResult }
}
