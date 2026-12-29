// cloudfunctions/lynkApi/lib/device-bind.js — 电脑设备绑定码与领克账号唯一绑定
// 流程：电脑端生成绑定码 -> 小程序输入绑定码并同意隐私 -> 电脑端上传脱敏凭据 -> 按 OpenID 落库。
// 同一领克账号用 userId 的 SHA-256 哈希作为唯一文档 ID，防止被多个 OpenID 同时绑定。
const crypto = require('crypto')
const {
  C_CONFIG, C_BINDING, C_BIND_CODE, BIND_CODE_TTL_MS, BIND_CODE_MAX_ATTEMPTS,
  BIND_CODE_CREATE_LIMIT, PC_BIND_SOURCE
} = require('./constants.js')
const { ok, fail } = require('./response.js')
const log = require('./logger.js').scope('device-bind')

module.exports = function createDeviceBind(ctx) {
  const db = ctx.db
  const policyVersion = ctx.policyVersion
  const getPrivacyConsentRecord = ctx.getPrivacyConsentRecord
  const prepareMiniProgramCredential = ctx.prepareMiniProgramCredential
  const saveConfig = ctx.saveConfig
  const maskConfig = ctx.maskConfig

  function normalizeCode(v) {
    return String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '')
  }

  function normalizeDeviceId(v) {
    return String(v || '').trim().slice(0, 128)
  }

  function hashLynkUserId(userId) {
    return crypto.createHash('sha256').update('lynk-user:' + String(userId || '')).digest('hex')
  }

  function bindingDocId(userHash) { return 'lynk_' + userHash.slice(0, 40) }
  function bindCodeDocId(code) { return 'bc_' + code }

  function maskOpenid(oid) {
    const s = String(oid || '')
    return s ? s.slice(0, 6) + '****' + s.slice(-4) : ''
  }

  async function getDoc(collection, id) {
    try {
      const r = await db.collection(collection).doc(id).get()
      return (r && r.data) || null
    } catch (e) { return null }
  }

  // 可选设备密钥：配置后电脑端必须携带；未配置时仅靠一次性绑定码与设备维度限流。
  function checkDeviceAuth(event) {
    const expected = String(process.env.LYNK_BIND_DEVICE_KEY || '')
    if (!expected) return null
    const actual = String((event && event.deviceKey) || '')
    if (!actual) return fail('电脑设备未配置访问密钥', 'BIND_DEVICE_KEY_REQUIRED')
    const a = Buffer.from(actual)
    const b = Buffer.from(expected)
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return fail('电脑设备访问密钥无效', 'BIND_DEVICE_AUTH_FAIL')
    }
    return null
  }

  function randomCode() {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
    const bytes = crypto.randomBytes(8)
    let out = ''
    for (let i = 0; i < 8; i++) out += alphabet[bytes[i] % alphabet.length]
    return out
  }

  function desktopConsentOf(event) {
    const c = event && event.desktopConsent
    if (!c || typeof c !== 'object') return null
    return {
      policyVersion: String(c.policyVersion || '').slice(0, 40),
      agreedAt: Number(c.agreedAt || 0) || 0,
      source: 'desktop'
    }
  }

  // 电脑端调用：生成一次性绑定码。电脑端同意记录仅用于展示与审计，不替代小程序内同意。
  async function createBindCode(event) {
    const authErr = checkDeviceAuth(event)
    if (authErr) return authErr
    const deviceId = normalizeDeviceId(event && event.deviceId)
    if (deviceId.length < 6) return fail('设备标识无效，请重新初始化电脑软件', 'BAD_DEVICE_ID')
    const deviceName = String((event && event.deviceName) || '').trim().slice(0, 80)
    const now = Date.now()
    try {
      const recent = await db.collection(C_BIND_CODE).where({ deviceId: deviceId })
        .orderBy('createdAt', 'desc').limit(20).get()
      const recentCount = ((recent && recent.data) || []).filter(function (d) {
        return Number(d.createdAt || 0) > now - 60 * 60 * 1000
      }).length
      if (recentCount >= BIND_CODE_CREATE_LIMIT) {
        return fail('该设备生成绑定码过于频繁，请稍后再试', 'BIND_CODE_RATE_LIMIT')
      }
      for (let i = 0; i < 6; i++) {
        const code = randomCode()
        const id = bindCodeDocId(code)
        if (await getDoc(C_BIND_CODE, id)) continue
        const data = {
          _id: id, code: code, deviceId: deviceId, deviceName: deviceName,
          status: 'pending', createdAt: now, expiresAt: now + BIND_CODE_TTL_MS,
          claimAttempts: 0, desktopConsent: desktopConsentOf(event)
        }
        try {
          await db.collection(C_BIND_CODE).add({ data: data })
          return ok({ code: code, deviceId: deviceId, deviceName: deviceName,
            expiresAt: data.expiresAt, ttlMs: BIND_CODE_TTL_MS })
        } catch (e) {
          if (i === 5) throw e
        }
      }
      return fail('绑定码生成失败，请重试', 'BIND_CODE_GENERATE_FAIL')
    } catch (e) {
      log.error('[createBindCode]', e && e.message)
      return fail('绑定码生成失败，请稍后重试', 'BIND_CODE_GENERATE_FAIL')
    }
  }

  // 小程序端调用：OpenID 取微信上下文，绑定码 Claim 使用条件更新避免两个账号同时抢同一个码。
  async function claimBindCode(oid, event) {
    const code = normalizeCode(event && event.code)
    if (code.length !== 8) return fail('请输入 8 位绑定码', 'BAD_BIND_CODE')
    const doc = await getDoc(C_BIND_CODE, bindCodeDocId(code))
    if (!doc) return fail('绑定码不存在，请检查电脑软件显示', 'BIND_CODE_NOT_FOUND')
    if (doc.status === 'claimed' && doc.openid === oid) {
      // 已确认但已过期：必须明确报过期，否则电脑端上传必失败，用户只会空等轮询
      if (Number(doc.expiresAt || 0) < Date.now()) {
        return fail('绑定码已过期，请在电脑端重新生成', 'BIND_CODE_EXPIRED')
      }
      return ok({ claimed: true, already: true, deviceName: doc.deviceName || '',
        expiresAt: doc.expiresAt, desktopConsent: doc.desktopConsent || null })
    }
    if (doc.status !== 'pending') return fail('绑定码已被使用或已失效，请在电脑端重新生成', 'BIND_CODE_UNAVAILABLE')
    if (Number(doc.expiresAt || 0) < Date.now()) return fail('绑定码已过期，请在电脑端重新生成', 'BIND_CODE_EXPIRED')
    if (Number(doc.claimAttempts || 0) >= BIND_CODE_MAX_ATTEMPTS) {
      return fail('绑定码尝试次数过多，请在电脑端重新生成', 'BIND_CODE_TOO_MANY_ATTEMPTS')
    }
    const consent = await getPrivacyConsentRecord(oid)
    if (!consent || consent.policyVersion !== policyVersion) {
      return fail('请先在小程序内阅读并同意隐私说明', 'NEED_PRIVACY_CONSENT')
    }
    const now = Date.now()
    try {
      const r = await db.collection(C_BIND_CODE).where({ _id: doc._id, status: 'pending' }).update({
        data: {
          status: 'claimed', openid: oid, claimedAt: now,
          claimAttempts: Number(doc.claimAttempts || 0) + 1,
          miniProgramConsent: {
            policyVersion: consent.policyVersion, agreedAt: consent.agreedAt || now, source: 'miniprogram'
          },
          replaceExisting: !!(event && event.replaceExisting)
        }
      })
      const updated = r && r.stats ? Number(r.stats.updated || 0) : 1
      if (!updated) return fail('绑定码刚被其他账号使用，请在电脑端重新生成', 'BIND_CODE_UNAVAILABLE')
      return ok({ claimed: true, already: false, deviceName: doc.deviceName || '',
        expiresAt: doc.expiresAt, desktopConsent: doc.desktopConsent || null,
        nextStep: '请回到电脑软件完成凭据上传' })
    } catch (e) {
      log.error('[claimBindCode]', e && e.message)
      return fail('绑定码确认失败，请稍后重试', 'BIND_CODE_CLAIM_FAIL')
    }
  }

  async function activeBindingsOfOpenid(oid) {
    const r = await db.collection(C_BINDING).where({ openid: oid, active: true }).limit(20).get()
    return (r && r.data) || []
  }

  // 同一领克账号唯一占用：_id 由领克 userId 哈希派生，数据库唯一文档 ID 即最终并发兜底。
  async function reserveLynkAccount(oid, userId, deviceId, replaceExisting) {
    const userHash = hashLynkUserId(userId)
    const id = bindingDocId(userHash)
    const existing = await getDoc(C_BINDING, id)
    if (existing && existing.active && existing.openid !== oid) {
      return { response: fail('该领克账号已绑定其他微信账号（' + maskOpenid(existing.openid) +
        '），请先在原账号解绑后再绑定', 'LYNK_ACCOUNT_BOUND') }
    }
    const current = await activeBindingsOfOpenid(oid)
    const other = current.find(function (d) { return d.userHash !== userHash })
    if (other && !replaceExisting) {
      return { response: fail('当前微信账号已绑定其他领克账号，请先在账号页解绑或勾选允许替换', 'BINDING_EXISTS') }
    }
    const now = Date.now()
    // 云开发 doc().update() 不允许更新 _id（-501007 invalid parameters）；
    // 解绑后复用同一文档时只更新业务字段，_id 仅在首次 add 时写入。
    const patch = {
      userHash: userHash, openid: oid, deviceId: deviceId,
      active: true,
      // 解绑后重新绑定须刷新绑定时间；首次绑定时间另行保留供审计
      boundAt: now,
      firstBoundAt: existing && existing.firstBoundAt ? existing.firstBoundAt : (existing && existing.boundAt) || now,
      updatedAt: now
    }
    let created = false
    let idempotent = false
    try {
      if (existing) await db.collection(C_BINDING).doc(id).update({ data: patch })
      else {
        await db.collection(C_BINDING).add({ data: Object.assign({ _id: id }, patch) })
        created = true
      }
    } catch (e) {
      const raced = await getDoc(C_BINDING, id)
      if (raced && raced.active && raced.openid !== oid) {
        return { response: fail('该领克账号已绑定其他微信账号（' + maskOpenid(raced.openid) +
          '），请先在原账号解绑后再绑定', 'LYNK_ACCOUNT_BOUND') }
      }
      if (raced && raced.active && raced.openid === oid) {
        idempotent = true // 同一身份并发占用已由另一请求完成
      } else {
        throw e
      }
    }
    if (other) {
      await db.collection(C_BINDING).doc(other._id).update({ data: { active: false, unboundAt: now, updatedAt: now } })
    }
    return {
      binding: Object.assign({ _id: id }, patch), created: created, idempotent: idempotent,
      previous: existing ? Object.assign({}, existing) : null,
      deactivated: other ? [Object.assign({}, other)] : []
    }
  }

  // 电脑端调用：绑定码 Claim 后上传脱敏后的小程序 HAR 凭据，云端再次探测并落库。
  async function submitBoundCredential(event) {
    const authErr = checkDeviceAuth(event)
    if (authErr) return authErr
    const code = normalizeCode(event && event.code)
    const deviceId = normalizeDeviceId(event && event.deviceId)
    if (code.length !== 8 || !deviceId) return fail('绑定码或设备标识无效', 'BAD_BIND_REQUEST')
    const codeDoc = await getDoc(C_BIND_CODE, bindCodeDocId(code))
    if (!codeDoc || codeDoc.status !== 'claimed') return fail('绑定码尚未在小程序确认或已失效', 'BIND_CODE_NOT_CLAIMED')
    if (codeDoc.deviceId !== deviceId) return fail('设备标识与绑定码不匹配', 'BIND_DEVICE_MISMATCH')
    if (Number(codeDoc.expiresAt || 0) < Date.now()) return fail('绑定码已过期，请在小程序重新确认', 'BIND_CODE_EXPIRED')
    const oid = codeDoc.openid
    const consent = await getPrivacyConsentRecord(oid)
    if (!consent || consent.policyVersion !== policyVersion) {
      return fail('小程序端隐私同意记录缺失或已更新，请重新同意', 'NEED_PRIVACY_CONSENT')
    }
    const credential = (event && event.credential) || event
    const prepared = await prepareMiniProgramCredential(credential)
    if (!prepared.ok) return prepared.response
    const data = prepared.data
    // 电脑绑定来源单独标记，账号页「登录方式」显示「电脑绑定（HAR）」
    data.source = PC_BIND_SOURCE
    if (!data.userId) return fail('凭据探测未返回领克账号 ID，无法完成唯一绑定', 'NO_LYNK_USER_ID')
    let reserved
    try {
      reserved = await reserveLynkAccount(oid, data.userId, deviceId, !!codeDoc.replaceExisting)
    } catch (e) {
      log.error('[submitBoundCredential reserve]', e && e.message)
      return fail('账号绑定占用失败，请稍后重试', 'BIND_RESERVE_FAIL')
    }
    if (reserved.response) return reserved.response
    // saveConfig 拒绝或异常时完整回滚绑定占位：新建文档删除，复用文档按快照恢复，
    // 同时恢复因 replaceExisting 被停用的旧绑定，避免绑定状态与 lynk_config 不一致。
    async function rollbackReservation(res) {
      if (!res) return
      if (res.created) {
        try { await db.collection(C_BINDING).doc(res.binding._id).remove() } catch (e2) {}
      } else if (res.previous) {
        const prev = res.previous
        try {
          await db.collection(C_BINDING).doc(res.binding._id).update({ data: {
            userHash: prev.userHash, openid: prev.openid, deviceId: prev.deviceId,
            active: prev.active, boundAt: prev.boundAt, firstBoundAt: prev.firstBoundAt,
            unboundAt: prev.unboundAt, updatedAt: prev.updatedAt
          } })
        } catch (e2) { log.error('[submitBoundCredential rollback]', e2 && e2.message) }
      }
      for (const old of (res.deactivated || [])) {
        try {
          await db.collection(C_BINDING).doc(old._id).update({ data: {
            active: true, unboundAt: old.unboundAt || 0, updatedAt: old.updatedAt
          } })
        } catch (e2) { log.error('[submitBoundCredential rollback other]', e2 && e2.message) }
      }
    }
    try {
      const saved = await saveConfig(oid, data)
      if (saved) {
        await rollbackReservation(reserved)
        return saved
      }
    } catch (e) {
      await rollbackReservation(reserved)
      log.error('[submitBoundCredential save]', e && e.message)
      return fail('凭据保存失败，请稍后重试', 'BIND_SAVE_FAIL')
    }
    try {
      await db.collection(C_BIND_CODE).doc(codeDoc._id).update({ data: {
        status: 'consumed', consumedAt: Date.now(), userId: data.userId,
        userHash: reserved.binding.userHash
      } })
    } catch (e) { log.warn('[submitBoundCredential consume]', e && e.message) }
    return ok({ bound: true, openid: oid, userId: data.userId,
      accountHash: reserved.binding.userHash.slice(0, 8) + '…',
      deviceName: codeDoc.deviceName || '', config: maskConfig(await getConfigForMask(oid)) })
  }

  async function getConfigForMask(oid) {
    const r = await db.collection(C_CONFIG).where({ _openid: oid }).limit(1).get()
    return (r && r.data && r.data[0]) || null
  }

  async function getBindStatus(oid) {
    const list = await activeBindingsOfOpenid(oid)
    const b = list[0]
    if (!b) return ok({ bound: false })
    return ok({ bound: true, deviceName: '', deviceId: String(b.deviceId || '').slice(-4),
      boundAt: b.boundAt, accountHash: String(b.userHash || '').slice(0, 8) + '…' })
  }

  async function unbindDevice(oid) {
    const now = Date.now()
    const r = await db.collection(C_BINDING).where({ openid: oid, active: true })
      .update({ data: { active: false, unboundAt: now, updatedAt: now } })
    try {
      await db.collection(C_BIND_CODE).where({ openid: oid, status: 'claimed' })
        .update({ data: { status: 'revoked', revokedAt: now } })
    } catch (e) { log.warn('[unbindDevice revoke codes]', e && e.message) }
    return ok({ unbound: true, count: r && r.stats ? Number(r.stats.updated || 0) : 0 })
  }

  // 自助注销时清理绑定关系与已领取绑定码；未领取的绑定码按 TTL 自然过期。
  async function cleanupForOpenid(oid) {
    const out = {}
    for (const coll of [C_BINDING, C_BIND_CODE]) {
      try {
        const r = await db.collection(coll).where({ openid: oid }).remove()
        out[coll] = r && r.stats ? Number(r.stats.removed || 0) : 0
      } catch (e) { out[coll] = 0 }
    }
    return out
  }

  return {
    createBindCode: createBindCode,
    claimBindCode: claimBindCode,
    submitBoundCredential: submitBoundCredential,
    getBindStatus: getBindStatus,
    unbindDevice: unbindDevice,
    cleanupForOpenid: cleanupForOpenid,
    hashLynkUserId: hashLynkUserId
  }
}
