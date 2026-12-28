// cloudfunctions/lynkApi/lib/error-messages.js
// 错误码 → 中文提示 + 是否可重试的单一来源。
// 前端按 code / retryable 决定「提示重导凭据 / 稍后重试 / 直接展示服务端原话」。
const CODES = require('./errors.js')

const MESSAGES = {
  [CODES.NO_CONFIG]: '尚未配置领克账号，请先在配置页短信登录',
  [CODES.TOKEN_INVALID]: '登录凭据已失效，请重新登录或导入最新 HAR',
  [CODES.NEED_PRIVACY_CONSENT]: '请先同意隐私说明后再操作',
  [CODES.AUTH_REQUIRED]: '任务授权已到期，请在「我的」页续期',
  [CODES.NO_AUTH]: '暂无任务授权，请在「我的」页申请',
  [CODES.EXCEPTION]: '网络或服务异常，请稍后重试',
  [CODES.SIGN_FAIL]: '签到失败，请稍后重试',
  [CODES.CALENDAR_FAIL]: '获取签到日历失败，请稍后重试',
  [CODES.SUPPLEMENT_FAIL]: '补签失败，请稍后重试',
  [CODES.CONTINUE_FAIL]: '查询补签卡失败，请稍后重试',
  [CODES.COUPON_FAIL]: '领券失败，请稍后重试',
  [CODES.SHARE_FAIL]: '文章分享失败，请稍后重试',
  [CODES.PARTNER_FAIL]: '领地伙伴打卡失败，请稍后重试',
  [CODES.PARTNER_INACTIVE]: '领地伙伴打卡活动当前未开启',
  [CODES.COMMENT_FAIL]: '文章评论失败，请稍后重试',
  [CODES.SMS_FAIL]: '短信发送失败，请稍后重试',
  [CODES.LOGIN_FAIL]: '登录失败，请稍后重试',
  [CODES.MAIL_REQUIRED]: '请先配置收件邮箱',
  [CODES.NO_MAIL]: '请先配置邮箱',
  [CODES.BAD_EMAIL]: '邮箱格式不正确',
  [CODES.NO_PERMISSION]: '无权限执行该操作',
  [CODES.BAD_ACTION]: '未知接口'
}

// 可重试（临时故障/风控/网络）；凭据、参数、权限类不自动重试
const RETRYABLE = new Set([
  CODES.EXCEPTION, CODES.SAVE_FAIL, CODES.STATUS_FAIL, CODES.LOGIN_FAIL,
  CODES.SMS_FAIL, CODES.GEETEST_FAIL, CODES.CAPTCHA_URL_FAIL, CODES.SEC_CONFIG_FAIL,
  CODES.SIGN_FAIL, CODES.CALENDAR_FAIL, CODES.SUPPLEMENT_FAIL, CODES.CONTINUE_FAIL,
  CODES.COUPON_FAIL, CODES.SHARE_FAIL, CODES.PARTNER_FAIL, CODES.COMMENT_FAIL,
  CODES.DELETE_PARTIAL, CODES.AD_COOLDOWN
])

function defaultMessage(code) {
  return MESSAGES[code] || '操作失败'
}

function isRetryable(code) {
  return RETRYABLE.has(code)
}

function describeError(code, msg) {
  return { msg: msg || defaultMessage(code), code: code, retryable: isRetryable(code) }
}

module.exports = { MESSAGES, RETRYABLE, defaultMessage, isRetryable, describeError }
