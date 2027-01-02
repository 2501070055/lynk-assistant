// cloudfunctions/lynkApi/lib/mail.js — SMTP 发信与定时任务合集邮件文本
const { bjDateTimeStr } = require('./calendar.js')

// nodemailer 惰性加载，依赖缺失不影响登录/签到/查询
let _nodemailer = null
function getMailer() {
  if (!_nodemailer) {
    try { _nodemailer = require('nodemailer') } catch (e) {
      throw new Error('邮件依赖 nodemailer 未安装，请在云开发控制台重新部署 lynkApi 并选择「云端安装依赖」')
    }
  }
  return _nodemailer
}

function buildTransporter(st) {
  return getMailer().createTransport({
    host: st.smtpHost || 'smtp.qq.com', port: Number(st.smtpPort || 465),
    secure: true, auth: { user: st.mailUser, pass: st.mailPass }
  })
}

async function sendMail(st, subject, text) {
  if (!st.mailUser || !st.mailPass) throw new Error('尚未在「通知」页配置发件邮箱与授权码')
  if (!st.notifyEmail) throw new Error('尚未在「通知」页设置接收邮箱')
  const info = await buildTransporter(st).sendMail({ from: st.mailUser, to: st.notifyEmail, subject: subject, text: text })
  return { messageId: info.messageId, to: st.notifyEmail }
}

// 邮件监听类功能（定时任务合集监听、授权不足提醒）的统一门禁：发件邮箱、授权码、接收邮箱三者齐全
function hasMailConfig(st) {
  return !!(st && st.mailUser && st.mailPass && st.notifyEmail)
}

// 定时任务合集报告（合集监听开启时，所有已开启任务跑完后发一封）
// tasks: { sign: {ok,msg,...}|null, share:{ok,data}|null, partner:{...}|null, comment:{...}|null }
// include: { sign, share, partner, comment, supplement, coupon } —— 邮件内容开关
//   （只决定邮件里是否包含该任务信息，与「任务是否执行」无关；执行由控制台定时任务配置独占控制）。
//   缺省视为全部显示，兼容老用户。
// 单项任务成功判定：与合集邮件正文完全同口径。
// 签到任务在 batchTaskResults 中落库为聚合结构 { sign:{ok,...}, status, steps }，
// ok 在 r.sign.ok，不能直接读 r.ok；其余任务直接读 r.ok。
function taskSucceeded(key, r) {
  if (!r) return false
  if (key === 'sign') {
    const agg = r.sign ? r : null
    const sg = agg ? agg.sign : r
    return !!(sg && sg.ok)
  }
  return !!r.ok
}

function scheduleBatchMailText(status, tasks, include, isUpdate) {
  const inc = include || {}
  const show = function (k) { return inc[k] !== false }
  const lines = [
    'ZRUI助手 · 定时任务合集报告' + (isUpdate ? '（领地打卡补跑更新）' : ''),
    '生成时间：' + bjDateTimeStr()
  ]
  if (isUpdate) lines.push('说明：领克官方活动恢复后已补跑领地打卡，本邮件为当日最终结果更新版')
  lines.push('')
  const t = tasks || {}
  // 签到：定时任务的 sign 结果是 runTasksForUser 的聚合结构 {sign:{ok,msg,...}, status, steps}，
  // 兼容旧/扁平的 {ok,msg,continueDays}；连续签到天数优先取签到结果，缺失时取状态快照
  if (show('sign') && t.sign) {
    const signAgg = t.sign.sign ? t.sign : null
    const sg = signAgg ? signAgg.sign : t.sign
    lines.push('【定时签到】' + (taskSucceeded('sign', t.sign) ? '成功' : '失败'))
    if (sg.ok) {
      if (sg.msg) lines.push('  结果：' + sg.msg)
      const cd = sg.continueDays != null ? sg.continueDays
        : (signAgg && signAgg.status && signAgg.status.continueDays != null ? signAgg.status.continueDays : null)
      if (cd != null) lines.push('  连续签到：' + cd + ' 天')
    } else if (sg.error) lines.push('  原因：' + sg.error)
  }
  // 分享
  if (show('share') && t.share) {
    lines.push('【定时分享】' + (t.share.ok ? '成功' : '失败'))
    if (t.share.ok) {
      const d = t.share.data || {}
      if (d.already) lines.push('  结果：今日已完成（未重复加分）')
      if (d.title) lines.push('  文章：' + d.title)
      if (d.delta != null) lines.push('  到账 Co 积分：' + (d.delta > 0 ? '+' : '') + d.delta)
    } else if (t.share.error) lines.push('  原因：' + t.share.error)
  }
  // 打卡
  if (show('partner') && t.partner) {
    const d = t.partner.data || {}
    const skipped = !!(t.partner.skipped || d.skipped)
    lines.push('【领地伙伴打卡】' + (t.partner.ok ? (skipped ? '跳过' : '成功') : '失败'))
    if (skipped) {
      lines.push('  说明：' + (d.msg || t.partner.error || '官方活动未开启，已跳过（不占用补跑次数）'))
    } else if (t.partner.ok) {
      if (d.already) lines.push('  结果：今日已完成（未重复加分）')
      if (d.storeName) lines.push('  门店：' + d.storeName + (d.hbId ? '（' + d.hbId + '）' : ''))
      if (d.delta != null) lines.push('  到账能量体：' + (d.delta > 0 ? '+' : '') + d.delta)
    } else if (t.partner.error) lines.push('  原因：' + t.partner.error)
  }
  // 评论
  if (show('comment') && t.comment) {
    lines.push('【文章评论】' + (t.comment.ok ? '成功' : '失败'))
    if (t.comment.ok) {
      // 定时评论本地去重时直接返回 {ok,already,detail}，无 data 包裹
      const d = t.comment.data || t.comment
      if (d.already) lines.push('  结果：今日已完成（未重复发布）')
      if (d.title) lines.push('  文章：' + d.title)
      if (d.delta != null) lines.push('  到账能量体：' + (d.delta > 0 ? '+' : '') + d.delta)
    } else if (t.comment.error) lines.push('  原因：' + t.comment.error)
  }
  // 一键补签
  if (show('supplement') && t.supplement) {
    const d = t.supplement.data || {}
    const skipped = !!(t.supplement.ok && d.skipped)
    lines.push('【一键补签】' + (t.supplement.ok ? (skipped ? '跳过' : '成功') : '失败'))
    if (t.supplement.ok) {
      if (skipped) {
        lines.push('  说明：' + (d.msg || d.message || '暂无可补签的漏签日期'))
      } else {
        if (d.date) lines.push('  补签日期：' + d.date)
        if (d.msg) lines.push('  结果：' + d.msg)
        if (d.signCards != null) lines.push('  补签卡剩余：' + d.signCards + ' 张')
      }
    } else if (t.supplement.error) lines.push('  原因：' + t.supplement.error)
  }
  // 领券中心
  if (show('coupon') && t.coupon) {
    lines.push('【领券中心】' + (t.coupon.ok ? '完成' : '失败'))
    if (t.coupon.ok) {
      const d = t.coupon.data || {}
      if (d.message) lines.push('  结果：' + d.message)
      lines.push('  统计：扫描 ' + (d.scannedTotal || 0) + ' 张，免费可领 ' + (d.freeEligibleCount || 0) +
        ' 张，已领 ' + (d.claimedCount || 0) + ' 张，跳过积分券 ' + (d.skippedPaidCount || 0) + ' 张')
    } else if (t.coupon.error) lines.push('  原因：' + t.coupon.error)
  }
  // 账号状态快照
  if (status) {
    lines.push('', '===== 账号状态 =====')
    lines.push('今日已签到：' + (status.signed ? '是' : '否'))
    if (status.continueDays != null) lines.push('连续签到：' + status.continueDays + ' 天')
    if (status.signCards != null) lines.push('补签卡：' + status.signCards + ' 张')
    if (status.energy != null) lines.push('Co 积分：' + status.energy)
    if (status.growth != null) lines.push('成长值：' + status.growth + '（' + (status.levelName || '-') + '）')
    if (status.warnings && status.warnings.length) lines.push('告警：' + status.warnings.join('；'))
  }
  return lines.join('\n')
}

module.exports = {
  getMailer: getMailer,
  buildTransporter: buildTransporter,
  sendMail: sendMail,
  hasMailConfig: hasMailConfig,
  taskSucceeded: taskSucceeded,
  scheduleBatchMailText: scheduleBatchMailText
}
