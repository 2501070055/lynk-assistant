// cloudfunctions/lynkApi/lib/coupon.js — 领券中心：一键领取免费券（自动跳过 Co 积分券）
const { bjDateStr } = require('./calendar.js')
const { ok, fail } = require('./response.js')
const log = require('./logger.js').scope('coupon')

module.exports = function createCoupon(ctx) {
  const lynk = ctx.lynk
  const getReadyConfig = ctx.getReadyConfig
  const getState = ctx.getState
  const setState = ctx.setState
  const updateCred = ctx.updateCred
  const credOf = ctx.credOf
  const markCredInvalid = ctx.markCredInvalid

async function doCouponClaim(oid, auto) {
  const cfg = await getReadyConfig(oid)
  if (!cfg) return fail('尚未配置领克账号，请先在配置页短信登录', 'NO_CONFIG')
  const r = await lynk.claimFreeCoupons(credOf(cfg))
  if (r.cred) await updateCred(oid, r.cred)
  if (!r.ok) {
    if (r.code === 'TOKEN_INVALID') await markCredInvalid(oid, r.msg || '')
    return fail(r.msg || '领券失败', r.code || 'COUPON_FAIL')
  }
  const entry = {
    at: Date.now(), day: bjDateStr(), ok: !!r.success, auto: !!auto,
    scannedTotal: r.scannedTotal || 0,
    freeEligibleCount: r.freeEligibleCount || 0,
    claimedCount: r.claimedCount || 0,
    failedCount: r.failedCount || 0,
    ineligibleCount: r.ineligibleCount || 0,
    skippedPaidCount: r.skippedPaidCount || 0,
    claimed: r.claimed || [],
    failed: r.failed || [],
    message: r.message || ''
  }
  const st = await getState(oid) || {}
  const history = [entry].concat((Array.isArray(st.couponHistory) ? st.couponHistory : []).slice(0, 59))
  await setState(oid, { couponTask: entry, couponHistory: history })
  if (!r.success) return fail(r.message || '领券失败', 'COUPON_FAIL')
  const msg = entry.claimedCount > 0 ? ('已领取 ' + entry.claimedCount + ' 张免费券') : '暂无新的免费券可领'
  return ok({
    done: true, msg: msg, message: entry.message,
    scannedTotal: entry.scannedTotal, freeEligibleCount: entry.freeEligibleCount,
    claimedCount: entry.claimedCount, failedCount: entry.failedCount,
    ineligibleCount: entry.ineligibleCount, skippedPaidCount: entry.skippedPaidCount,
    claimed: entry.claimed, failed: entry.failed
  })
}

  return { doCouponClaim }
}
