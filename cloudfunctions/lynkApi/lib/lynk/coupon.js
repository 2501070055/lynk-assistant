// lib/lynk/coupon.js — lynk.js 按域拆分模块（coupon）
const C = require('./core.js')

// ---------- 领券中心 ----------
function isFreeClaimableCoupon(item) {
  if (!item || typeof item !== 'object') return false
  if (Number(item.couponGetType || 0) !== 1) return false
  if (Number(item.integralNumber || 0) > 0) return false
  const st = item.couponStatusModel || {}
  const disp = item.couponDisplayModel || {}
  if (st.flagOfAlreadyGet) return false
  if (disp && typeof disp === 'object' && Object.keys(disp).length) {
    return Number(disp.buttonType || 0) === 1 && !!disp.buttonEnabled
  }
  return !!st.flagOfGet && Number(st.countOfGet || 0) > 0 && !!item.realReceFlag
}

async function couponListRequest(token, couponType, flagRecommend, sortType, pageNo, cursor) {
  const params = ['sortType=' + sortType]
  if (flagRecommend || couponType === -1) params.push('flagOfRecommend=true')
  else if (couponType != null) params.push('couponType=' + encodeURIComponent(String(couponType)))
  params.push('pageNo=' + pageNo)
  params.push('pageSize=20')
  params.push('backgroundUrlVersion=2')
  if (cursor && pageNo > 1) params.push('nextCursor=' + encodeURIComponent(String(cursor)))
  return await C.uaaH5Request('POST', C.EP_COUPON_LIST + '?' + params.join('&'), token, {}, null, C.HTTP_TIMEOUT_MS)
}

// 扫描领券中心全部在架优惠券（推荐 + 每个有券分类，游标翻页去重）
async function fetchCouponCenter(cred) {
  const t = await C.ensureToken(cred)
  if (!t.token) return { ok: false, code: 'TOKEN_INVALID', msg: t.error, cred: t.cred }
  const token = t.token
  const byId = {}
  async function collect(couponType, flagRecommend, sortType) {
    let pageNo = 1, cursor = ''
    while (pageNo <= 10) {
      const body = await couponListRequest(token, couponType, flagRecommend, sortType, pageNo, cursor)
      if (!C.isOk(body)) {
        if (C.isTokenError(body)) return { ok: false, code: 'TOKEN_INVALID', msg: '登录凭据已失效，请重新登录', raw: body }
        return { ok: false, code: 'COUPON_FAIL', msg: (body && (body.message || body.code)) || '优惠券列表获取失败', raw: body }
      }
      const data = (body && body.data) || {}
      const rows = Array.isArray(data.data) ? data.data : []
      rows.forEach(function (it) {
        const id = String(it && it.id != null ? it.id : '')
        if (id && !byId[id]) byId[id] = it
      })
      cursor = data.nextCursor || ''
      const total = Number(data.total || 0)
      if (!rows.length || pageNo * 20 >= total) break
      pageNo++
    }
    return { ok: true }
  }
  const rec = await collect(null, true, 3)
  if (!rec.ok) return { ok: false, code: rec.code, msg: rec.msg, cred: t.cred }
  const catBody = await C.uaaH5Request('POST', C.EP_COUPON_TYPES, token, {}, null, C.HTTP_TIMEOUT_MS)
  let catStopped = false
  if (C.isOk(catBody)) {
    const cats = Array.isArray(catBody.data) ? catBody.data : []
    for (const cat of cats) {
      const cnt = Number((cat && cat.couponCount) || 0)
      const cid = cat && cat.id
      if (cnt > 0 && cid != null) {
        const rr = await collect(cid, false, 1)
        if (!rr.ok) { catStopped = true; break }
      }
    }
  }
  const items = Object.keys(byId).map(function (k) { return byId[k] })
  return { ok: true, items: items, partial: catStopped, cred: t.cred, refreshed: !!t.refreshed }
}

// 一键领取全部免费券：强制跳过 Co 积分券（couponGetType==2 或 integralNumber>0），
// 条件不符（车型/等级/新老车主门槛）温和跳过，不影响其余免费券。
async function claimFreeCoupons(cred) {
  const center = await fetchCouponCenter(cred)
  if (!center.ok) return center
  const token = (center.cred && center.cred.token) || cred.token
  const items = center.items || []
  let skippedPaid = 0
  const eligible = []
  items.forEach(function (it) {
    if (Number(it.couponGetType || 0) === 2 || Number(it.integralNumber || 0) > 0) { skippedPaid++; return }
    if (!isFreeClaimableCoupon(it)) return
    eligible.push(it)
  })
  // 领取前券数量（双路径：APP 裸 token /app/setUp/all/count → 小程序 bearer 路径）
  const cntBefore = await C.queryUserCount(token)
  const couponBefore = cntBefore && cntBefore.couponCount != null ? Number(cntBefore.couponCount) : null
  const claimed = []
  const failed = []
  let ineligible = 0
  for (const it of eligible) {
    const cid = it.id
    const code = String(it.couponCode || '')
    const path = C.EP_COUPON_RECEIVE + '?couponId=' + encodeURIComponent(String(cid)) +
      '&couponCode=' + encodeURIComponent(code)
    const itemName = it.couponProductName || it.couponName || ('优惠券 #' + cid)
    // 单券领取 → 以服务端返回确认到账；网络异常/超时未确认则重新执行，明确业务拒绝不重发
    const rr = await C.writeReplay(
      function () { return C.uaaH5Request('POST', path, token, {}, null, C.HTTP_TIMEOUT_MS) },
      function (res) { return { landed: C.isOk(res) } },
      { shouldStop: function (res) { return !C.isTransientBiz(res) } }
    )
    const res = rr.result
    if (C.isOk(res)) {
      claimed.push({ id: cid, name: itemName, category: it.couponTypeName || '', value: it.showInterestsDesc || '' })
    } else {
      const errMsg = String((res && (res.message || res.msg || res.code)) || '领取失败')
      if (errMsg.indexOf('条件') >= 0 || errMsg.indexOf('不符合') >= 0) {
        ineligible++
      } else {
        failed.push({ id: cid, name: itemName, code: res && res.code, message: errMsg,
          attempts: rr.attempts, replayed: rr.replayed })
      }
    }
  }
  let summary = ''
  if (!eligible.length) {
    summary = '共扫描 ' + items.length + ' 张在架优惠券，当前没有新的免费可领券（已跳过积分券 ' + skippedPaid + ' 张）'
  } else if (!claimed.length && ineligible > 0 && !failed.length) {
    summary = '共扫描 ' + items.length + ' 张在架优惠券，暂无符合当前账号/车型条件的免费新券（已跳过条件不符 ' +
      ineligible + ' 张、积分券 ' + skippedPaid + ' 张）'
  } else if (!failed.length && !ineligible) {
    summary = '已领取 ' + claimed.length + '/' + eligible.length + ' 张免费优惠券' +
      (claimed.length ? '：' + claimed.map(function (c) { return c.name }).join('、') : '') +
      '（跳过积分券 ' + skippedPaid + ' 张）'
  } else if (!failed.length) {
    summary = '已领取 ' + claimed.length + ' 张免费优惠券（另 ' + ineligible + ' 张不符合账号/车型条件、' +
      skippedPaid + ' 张积分券已跳过）'
  } else {
    summary = '免费券领取完成：成功 ' + claimed.length + ' 张，失败 ' + failed.length + ' 张' +
      (failed.length ? '（' + failed.slice(0, 2).map(function (f) { return f.name + ': ' + f.message }).join('；') + '）' : '')
  }
  const cntAfter = claimed.length ? await C.queryUserCount(token) : null
  const couponAfter = cntAfter && cntAfter.couponCount != null ? Number(cntAfter.couponCount) : null
  let couponVerified = null
  if (claimed.length && !failed.length && couponBefore != null && couponAfter != null && isFinite(couponBefore) && isFinite(couponAfter)) {
    couponVerified = couponAfter > couponBefore
    if (!couponVerified) summary += '；但券数量未变化(' + couponBefore + '→' + couponAfter + ')，请核实是否真正到账'
  }
  return {
    ok: true,
    scannedTotal: items.length,
    freeEligibleCount: eligible.length,
    claimedCount: claimed.length,
    failedCount: failed.length,
    ineligibleCount: ineligible,
    skippedPaidCount: skippedPaid,
    claimed: claimed,
    failed: failed,
    couponCountBefore: couponBefore,
    couponCountAfter: couponAfter,
    couponVerified: couponVerified,
    message: summary,
    success: failed.length === 0 || claimed.length > 0,
    cred: center.cred,
    refreshed: !!center.refreshed
  }
}

Object.assign(C, {
  claimFreeCoupons,
  couponListRequest,
  fetchCouponCenter,
  isFreeClaimableCoupon
})
