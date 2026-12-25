// lynk.js — 领克原生接口核心模块（按域拆分后的统一导出入口）
// 实现位于 lib/lynk/：core（网关签名/HTTP）、auth（登录续期/探测）、status、sign、coupon、share、partner、comment。
const C = require('./lib/lynk/core.js')
require('./lib/lynk/auth.js')
require('./lib/lynk/status.js')
require('./lib/lynk/sign.js')
require('./lib/lynk/coupon.js')
require('./lib/lynk/share.js')
require('./lib/lynk/partner.js')
require('./lib/lynk/comment.js')

module.exports = {
  // 常量
  NATIVE_KEY: C.NATIVE_KEY, H5_KEY: C.H5_KEY, APP_CODE: C.APP_CODE,
  // 签名
  nativeSign: C.nativeSign, h5Sign: C.h5Sign,
  buildAndroidNativeHeaders: C.buildAndroidNativeHeaders, buildSceneSignature: C.buildSceneSignature,
  androidNativeCall: C.androidNativeCall, uaaH5Request: C.uaaH5Request,
  // 登录
  getSecurityConfig: C.getSecurityConfig, buildCaptchaHtml: C.buildCaptchaHtml,
  validateGeetest: C.validateGeetest, sendLoginSms: C.sendLoginSms, loginByCode: C.loginByCode,
  parseTokens: C.parseTokens, refreshToken: C.refreshToken, ensureToken: C.ensureToken,
  probeCredential: C.probeCredential, detectCredentialKind: C.detectCredentialKind,
  tokenKind: C.tokenKind, isMiniCred: C.isMiniCred, rawToken: C.rawToken, bareToken: C.bareToken,
  tokenStyleOf: C.tokenStyleOf,
  // 签到 / 状态
  querySignStatus: C.querySignStatus, signFlow: C.signFlow, collectStatus: C.collectStatus,
  // 月度签到日历 / 补签 / 领券中心
  monthCalendarFlow: C.monthCalendarFlow, queryContinueInfo: C.queryContinueInfo,
  supplementFlow: C.supplementFlow, isFreeClaimableCoupon: C.isFreeClaimableCoupon,
  fetchCouponCenter: C.fetchCouponCenter, claimFreeCoupons: C.claimFreeCoupons,
  // 文章分享
  shareFlow: C.shareFlow, queryEnergy: C.queryEnergy,
  // 领地伙伴打卡
  partnerClockinFlow: C.partnerClockinFlow, partnerTaskDone: C.partnerTaskDone, queryGrowth: C.queryGrowth,
  queryUserCount: C.queryUserCount, getEnergyTasks: C.getEnergyTasks,
  // 文章评论
  commentFlow: C.commentFlow,
  // 工具
  mask: C.mask, todayIso: C.todayIso, request: C.request, nativeCall: C.nativeCall
}
