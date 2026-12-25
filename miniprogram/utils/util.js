// utils/util.js — 视图层格式化工具

function fmtTime(ts) {
  if (!ts) return ''
  const d = new Date(ts)
  const p = function (n) { return n < 10 ? '0' + n : '' + n }
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes())
}

// 任务键与展示信息
var TASK_META = {
  sign: { name: '每日签到', desc: '执行签到，领取能量体/Co积分/补签卡' },
  share: { name: '文章分享', desc: '分享文章，完成后能量体 +5' },
  push: { name: '消息推送', desc: '定时执行后发送结果邮件到接收邮箱' }
}

function taskMeta(key) {
  return TASK_META[key] || { name: key, desc: '' }
}

// 由查询接口结果推导三项任务是否完成
// status 结构见云函数 queryStatus 返回
function buildTaskViews(status) {
  status = status || {}
  var signDone = !!status.signed
  var shareDone = !!(status.shareDone)
  var pushDone = !!(status.pushDone)

  return [
    {
      key: 'sign',
      name: TASK_META.sign.name,
      desc: TASK_META.sign.desc,
      done: signDone,
      stateText: signDone ? '已完成' : '未完成'
    },
    {
      key: 'share',
      name: TASK_META.share.name,
      desc: TASK_META.share.desc,
      done: shareDone,
      stateText: shareDone ? '已完成' : '未完成'
    },
    {
      key: 'push',
      name: TASK_META.push.name,
      desc: TASK_META.push.desc,
      done: pushDone,
      stateText: pushDone ? '已推送' : '未推送'
    }
  ]
}

function maskEmail(email) {
  if (!email || email.indexOf('@') < 0) return ''
  var parts = email.split('@')
  var name = parts[0]
  var shown = name.length > 2 ? name[0] + '***' + name[name.length - 1] : name[0] + '***'
  return shown + '@' + parts[1]
}

// 次要数据加载失败时统一提示：同一页面 2.5 秒内只提示一次，避免并发请求刷屏
function softLoadFail(page, e, scene) {
  console.warn('[load fail]' + (scene ? ' ' + scene : ''), e || '')
  if (!page) return
  if (page._softLoadFailShown) return
  page._softLoadFailShown = true
  setTimeout(function () { page._softLoadFailShown = false }, 2500)
  wx.showToast({ title: '部分数据加载失败，请稍后重试', icon: 'none', duration: 2000 })
}

module.exports = {
  fmtTime: fmtTime,
  taskMeta: taskMeta,
  buildTaskViews: buildTaskViews,
  maskEmail: maskEmail,
  softLoadFail: softLoadFail,
  TASK_META: TASK_META
}
