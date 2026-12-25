// cloudfunctions/lynkApi/lib/privacy.js — 隐私同意云端存证（按 OpenID 隔离）
// 记录声明版本、同意时间与来源；提供记录、校验闸门与仅撤回（删除同意记录）能力。
// 通过 createPrivacy(ctx) 注入数据库与常量，避免模块直接依赖云函数全局状态。

const log = require('./logger.js').scope('privacy')

module.exports = function createPrivacy(ctx) {
  const db = ctx.db
  const collection = ctx.collection
  const policyVersion = ctx.policyVersion
  const docPrefix = ctx.docPrefix
  const fail = ctx.fail

  function privacyConsentDocId(oid) { return docPrefix + String(oid || '') }

  async function getPrivacyConsentRecord(oid) {
    if (!oid) return null
    try {
      const r = await db.collection(collection).doc(privacyConsentDocId(oid)).get()
      return (r && r.data) || null
    } catch (e) { return null }
  }

  async function savePrivacyConsentRecord(oid, data) {
    const id = privacyConsentDocId(oid)
    try {
      await db.collection(collection).doc(id).set({ data: data })
    } catch (e) {
      try { await db.collection(collection).add({ data: Object.assign({ _id: id }, data) }) }
      catch (e2) { await db.collection(collection).doc(id).update({ data: data }) }
    }
  }

  // 校验客户端随请求附带的同意参数：只校验声明版本，同意时间仅作审计参考。
  // 客户端系统时钟可能不准（快几分钟甚至几天），不再因此拒绝，云端存证一律以服务器时间为准。
  function parseClientConsent(event) {
    const c = event && event.consent
    if (!c || typeof c !== 'object') return null
    const pv = String(c.policyVersion || '')
    if (pv !== policyVersion) return null
    const agreedAt = Number(c.agreedAt || 0)
    const clientAgreedAt = isFinite(agreedAt) && agreedAt > 0 ? Math.round(agreedAt) : 0
    return { policyVersion: pv, clientAgreedAt: clientAgreedAt }
  }

  // 记录同意：由前端在用户点击「同意」后调用，OpenID 取自云函数上下文，不接受客户端指定
  async function recordPrivacyConsent(oid, event) {
    const c = parseClientConsent(event)
    if (!c) return fail('隐私同意信息无效，请重新阅读并同意', 'BAD_CONSENT')
    const now = Date.now()
    const old = await getPrivacyConsentRecord(oid)
    const data = {
      uid: oid,
      policyVersion: c.policyVersion,
      clientAgreedAt: c.clientAgreedAt,
      // 同版本再次确认保留首次记录时间，仅刷新 updatedAt；版本升级则重置
      agreedAt: old && old.policyVersion === c.policyVersion && old.agreedAt ? old.agreedAt : now,
      scene: String((event && event.scene) || '').slice(0, 40),
      source: 'miniprogram',
      updatedAt: now
    }
    try {
      await savePrivacyConsentRecord(oid, data)
    } catch (e) {
      return fail('同意记录保存失败，请稍后重试', 'CONSENT_SAVE_FAIL')
    }
    return { ok: true, data: { policyVersion: data.policyVersion, agreedAt: data.agreedAt, updatedAt: data.updatedAt } }
  }

  // 敏感动作前的云端同意校验：已有当前版本记录直接放行；
  // 否则接受本次请求附带的当前版本同意参数并落库后放行；两者都没有则拒绝。
  async function privacyConsentGate(oid, event) {
    const rec = await getPrivacyConsentRecord(oid)
    if (rec && rec.policyVersion === policyVersion) return null
    const c = parseClientConsent(event)
    if (!c) return fail('请先阅读并同意《使用声明与隐私说明》后重试', 'NEED_PRIVACY_CONSENT')
    const now = Date.now()
    const data = {
      uid: oid, policyVersion: c.policyVersion, clientAgreedAt: c.clientAgreedAt,
      agreedAt: now, scene: '', source: 'miniprogram', updatedAt: now
    }
    try {
      await savePrivacyConsentRecord(oid, data)
    } catch (e) {
      log.error('[privacyConsentGate] save fail', e && e.message)
      return fail('同意记录保存失败，请稍后重试', 'CONSENT_SAVE_FAIL')
    }
    return null
  }

  // 仅撤回同意（不注销账号）：删除当前 OpenID 的云端同意存证，保留其余个人数据
  async function withdrawPrivacyConsent(oid) {
    if (!oid) return fail('无法获取用户身份', 'NO_OPENID')
    const old = await getPrivacyConsentRecord(oid)
    if (!old) return { ok: true, data: { withdrawn: true, removed: 0 } }
    try {
      const r = await db.collection(collection).doc(privacyConsentDocId(oid)).remove()
      const removed = (r && r.stats && r.stats.removed) || 0
      return { ok: true, data: { withdrawn: true, removed: removed } }
    } catch (e) {
      log.error('[withdrawPrivacyConsent] remove fail', e && e.message)
      return fail('撤回失败，请稍后重试', 'WITHDRAW_FAIL')
    }
  }

  return {
    privacyConsentDocId: privacyConsentDocId,
    getPrivacyConsentRecord: getPrivacyConsentRecord,
    savePrivacyConsentRecord: savePrivacyConsentRecord,
    parseClientConsent: parseClientConsent,
    recordPrivacyConsent: recordPrivacyConsent,
    privacyConsentGate: privacyConsentGate,
    withdrawPrivacyConsent: withdrawPrivacyConsent
  }
}
