// scripts/smoke-readonly.js
// 只读回归冒烟：解析 HAR → probeCredential → collectStatus → queryContinueInfo
// → fetchCouponCenter → queryGrowth → queryUserCount。不写任何账号状态。
// 用法：node scripts/smoke-readonly.js [har路径] [lynk模块路径]
const fs = require('fs')
const path = require('path')

const root = path.resolve(__dirname, '..')
const harPath = process.argv[2] || 'C:/Users/25010/Desktop/领克APP_HAR工具/lynk_mp_memory.har'
const lynkPath = process.argv[3]
  ? path.resolve(process.argv[3])
  : path.join(root, 'cloudfunctions/lynkApi/lynk.js')

const har = require(path.join(root, 'miniprogram/utils/har.js'))
const lynk = require(lynkPath)

async function main() {
  if (!fs.existsSync(harPath)) {
    console.error('HAR 不存在：' + harPath)
    process.exit(2)
  }
  const parsed = har.parseCredentialHar(fs.readFileSync(harPath, 'utf8'))
  if (!parsed || !parsed.ok || !parsed.tokens || !parsed.tokens.token) {
    throw new Error('HAR 解析失败')
  }
  const t = parsed.tokens
  const cred = {
    token: t.token, refreshToken: t.refreshToken, deviceId: t.deviceId,
    expireAt: t.expireAt, refreshExpireAt: t.refreshExpireAt, source: parsed.source
  }
  console.log('[1] HAR 解析:', JSON.stringify({
    source: parsed.source, token: har.mask(t.token), refreshToken: har.mask(t.refreshToken),
    deviceId: t.deviceId, expireAt: t.expireAt
  }))

  const pr = await lynk.probeCredential(t.token, { refreshToken: t.refreshToken, deviceId: t.deviceId })
  console.log('[2] 探测:', JSON.stringify({
    style: pr.style, mini: pr.mini, tokenKind: pr.tokenKind, ok: pr.ok
  }))
  if (!pr.ok) throw new Error('凭据探测失败：' + (pr.message || pr.code))

  const s = await lynk.collectStatus(cred)
  console.log('[3] 状态:', JSON.stringify({
    ok: s.ok, tokenKind: s.tokenKind, tokenStyle: s.tokenStyle, queryVia: s.queryVia,
    signed: s.signed, continueDays: s.continueDays, signCards: s.signCards,
    energy: s.energy, growth: s.growth, monthSigned: s.monthSigned,
    tasks: (s.tasks || []).length,
    err: [s._contErr, s._energyErr, s._growthErr, s._tasksErr, s._calErr]
  }))
  if (!s.ok) throw new Error('collectStatus 失败：' + s.msg)

  const ci = await lynk.queryContinueInfo(cred)
  console.log('[4] 补签卡:', JSON.stringify({ ok: ci.ok, continueDays: ci.continueDays, signCards: ci.signCards }))
  if (!ci.ok) throw new Error('queryContinueInfo 失败：' + ci.msg)

  const cc = await lynk.fetchCouponCenter(cred)
  console.log('[5] 领券中心:', JSON.stringify({ ok: cc.ok, items: (cc.items || []).length }))
  if (!cc.ok) throw new Error('fetchCouponCenter 失败：' + cc.msg)

  const token = (cc.cred && cc.cred.token) || cred.token
  const g = await lynk.queryGrowth(token)
  const c = await lynk.queryUserCount(token)
  console.log('[6] 资产:', JSON.stringify({ growth: g, couponCount: c && c.couponCount }))
  if (g == null) throw new Error('queryGrowth 失败')

  console.log('SMOKE OK')
}

main().catch(e => { console.error('SMOKE FAIL:', e && e.message); process.exit(1) })
