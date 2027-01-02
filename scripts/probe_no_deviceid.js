// scripts/probe_no_deviceid.js — 用今日内存 HAR 中的真实小程序凭据做多场景验证
// 目标：① 无 deviceId 能否绑定 / 刷新鲜活；② 能否用 token/refreshToken 换回带 deviceId 的完整凭据
// 全部输出脱敏，不写 token 明文到磁盘。
const fs = require('fs')
const path = require('path')
const ROOT = path.resolve(__dirname, '..')
// auth.js / status.js 把方法挂载到 core.js 导出的 C 上
const C = require(path.join(ROOT, 'cloudfunctions/lynkApi/lib/lynk/core.js'))
require(path.join(ROOT, 'cloudfunctions/lynkApi/lib/lynk/auth.js'))
require(path.join(ROOT, 'cloudfunctions/lynkApi/lib/lynk/status.js'))

const HAR_FILE = fs.existsSync(path.join(ROOT, '.workbuddy/fixture_memory.har'))
  ? path.join(ROOT, '.workbuddy/fixture_memory.har') : path.join(ROOT, 'lynk_mp_memory.har')
const har = JSON.parse(fs.readFileSync(HAR_FILE, 'utf8'))
const entry = har.log.entries[0]
const respData = JSON.parse(entry.response.content.text).data || {}
const dto = respData.centerTokenDto || {}
const ui = respData.centerUserInfoDto || {}
const reqBody = JSON.parse(entry.request.postData.text || '{}')

const rt0 = String(dto.refreshToken || '')
const token0 = String(dto.token || '')
const did20 = String(reqBody.deviceId || '') // 小程序登录请求体里的 20 位 deviceId
const didResp = String(ui.deviceId || '')    // 登录响应里的 deviceId（实测为空串）
const fakeDid = '19999999999999999999'

function brief(s) { return s ? (String(s).slice(0, 4) + '…' + tail(s, 4) + '(len=' + s.length + ')') : '(空)' }
function tail(s, n) { return String(s || '').slice(-(n || 4)) }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)) }
function qs(obj) { return Object.keys(obj).map(k => encodeURIComponent(k) + '=' + encodeURIComponent(obj[k])).join('&') }

async function refresh(rt, did, channel) {
  const params = { refreshToken: rt, deviceId: did || '', deviceType: 'IOS', appVersion: C.APP_VERSION }
  const urlPath = C.REFRESH_URL + '?' + qs(params)
  let data
  if (channel === 'appcode') {
    const headers = {
      'Authorization': 'APPCODE ' + C.APP_CODE,
      'accept': 'application/json',
      'content-type': 'application/json; charset=UTF-8',
      'User-Agent': C.UA,
      'publicPlatform': 'iOS'
    }
    const r = await C.request(C.NATIVE_BASE, urlPath, 'GET', headers, null, 12000, 0)
    data = r.data || {}
  } else {
    data = await C.uaaH5Request('GET', urlPath, null, null,
      { 'OAUTH': 'false', 'x-requireToken': 'false' }, 12000,
      { tokenStyle: 'none', host: C.NATIVE_BASE, retryMax: 0 })
  }
  const parsed = C.parseTokens(data)
  const d = (data.data && (data.data.centerTokenDto || data.data)) || {}
  return {
    ok: data.code === 'success' && !!parsed.token,
    code: data.code || '',
    message: data.message || '',
    topKeys: Object.keys(data.data || {}),
    dtoKeys: Object.keys(d),
    dtoDeviceId: d.deviceId == null ? '(缺失)' : (d.deviceId === '' ? '(空串)' : brief(d.deviceId)),
    token: parsed.token || '',
    newRt: parsed.refreshToken || '',
    expireAt: parsed.expireAt,
    refreshExpireAt: parsed.refreshExpireAt,
    raw: data
  }
}

function scanHints(o, hits, p) {
  if (!o || typeof o !== 'object' || hits.length > 40) return
  for (const k of Object.keys(o)) {
    const kl = k.toLowerCase()
    const v = o[k]
    const key = (p || '') + k
    if (/device|devid|hardware|fingerprint|gl_dev|imei/.test(kl)) {
      hits.push(key + '=' + (typeof v === 'string' ? (v ? brief(v) : '(空)') : JSON.stringify(v).slice(0, 60)))
    }
    if (typeof v === 'string' && /^\d{20}$|^[0-9a-f]{32}$/i.test(v) && !/device|devid|hardware/.test(kl)) {
      hits.push(key + ' [指纹形态]=' + brief(v))
    }
    if (v && typeof v === 'object') scanHints(v, hits, key + '.')
  }
}

function pickDevice(o) {
  if (!o || typeof o !== 'object') return ''
  for (const k of Object.keys(o)) {
    if (/^deviceid$/i.test(k) && typeof o[k] === 'string' && o[k].length >= 8) return o[k]
    if (o[k] && typeof o[k] === 'object') {
      const r = pickDevice(o[k])
      if (r) return r
    }
  }
  return ''
}

async function main() {
  console.log('=== 真实小程序凭据 · 无 deviceId 多场景实测（输出脱敏）===')
  console.log('样本：lynk_mp_memory.har (/auth/mp/uc/mobile-login)')
  console.log('  token=' + brief(token0) + '，refreshToken=' + brief(rt0))
  console.log('  登录请求体 deviceId=' + (did20 ? brief(did20) : '(缺失)') + '，响应 centerUserInfoDto.deviceId=' + (didResp === '' ? '(空串)' : brief(didResp)))
  let curRt = rt0
  let curToken = token0
  let rotated = 0

  const cases = [
    { name: 'A1 空deviceId · H5签名', did: '', channel: 'h5' },
    { name: 'A2 空deviceId · APPCODE', did: '', channel: 'appcode' },
    { name: 'A3 请求体20位deviceId · H5签名', did: did20, channel: 'h5' },
    { name: 'A4 请求体20位deviceId · APPCODE', did: did20, channel: 'appcode' },
    { name: 'A5 伪造20位deviceId · H5签名', did: fakeDid, channel: 'h5' },
    { name: 'A6 空格deviceId · H5签名', did: ' ', channel: 'h5' },
    { name: 'A7 空deviceId 复测 · APPCODE', did: '', channel: 'appcode' },
    { name: 'A8 请求体20位deviceId 复测 · H5签名', did: did20, channel: 'h5' }
  ]

  console.log('\n--- 第一组：/auth/login/refresh 对 deviceId 的真实校验 ---')
  for (const c of cases) {
    try {
      const r = await refresh(curRt, c.did, c.channel)
      console.log('\n[' + c.name + '] 用rt=' + brief(curRt))
      console.log('  ok=' + r.ok + ' code=' + r.code + ' message=' + r.message)
      console.log('  data键=' + r.topKeys.join(',') + ' | DTO键=' + r.dtoKeys.join(',') + ' | DTO.deviceId=' + r.dtoDeviceId)
      if (r.ok) {
        console.log('  新token=' + brief(r.token) + ' 新rt=' + brief(r.newRt) + ' 轮转=' + (r.newRt && r.newRt !== curRt))
        const hints = []
        scanHints(r.raw, hints, '')
        if (hints.length) console.log('  响应设备线索: ' + hints.slice(0, 12).join(' | '))
        if (r.newRt && r.newRt !== curRt) rotated++
        curRt = r.newRt || curRt
        curToken = r.token
      }
    } catch (e) { console.log('\n[' + c.name + '] 异常: ' + e.message) }
    await sleep(150)
  }

  console.log('\n--- 第二组：当前 token 调业务/用户信息接口，找 deviceId 线索 ---')
  const paths = [
    { path: C.EP_USER_INFO, host: C.NATIVE_BASE, style: 'raw' },
    { path: C.EP_USER_SELF_MINI, host: C.API_BASE, style: 'raw' },
    { path: C.EP_USER_COUNT, host: C.API_BASE, style: 'bare' },
    { path: C.EP_CONTINUE_CARDS, host: C.API_BASE, style: 'bare' },
    { path: C.EP_SIGN_DAY_INFO, host: C.API_BASE, style: 'bare' }
  ]
  let foundDeviceId = ''
  for (const t of paths) {
    try {
      const res = await C.uaaH5Request('GET', t.path, curToken, null, null, 12000,
        { tokenStyle: t.style, host: t.host, retryMax: 0 })
      const hints = []
      scanHints(res, hints, '')
      console.log('[' + t.host + t.path + ' style=' + t.style + '] code=' + res.code + ' msg=' + (res.message || '') +
        ' 线索=' + (hints.length ? hints.slice(0, 8).join(' | ') : '无'))
      if (!foundDeviceId) foundDeviceId = pickDevice(res)
    } catch (e) { console.log('[' + t.host + t.path + '] 异常: ' + e.message) }
  }
  console.log('业务接口是否返回 deviceId: ' + (foundDeviceId ? brief(foundDeviceId) : '否'))

  console.log('\n--- 第三组：云端 probeCredential 真实判定（无 deviceId 绑定）---')
  const expiredToken = '00000000-0000-0000-0000-000000000000'
  const cloudCases = [
    { name: 'C1 有效token + 无rt + 无did', token: curToken, opts: { refreshToken: '', deviceId: '' } },
    { name: 'C2 过期token + 有效rt + 无did + 无候选', token: expiredToken, opts: { refreshToken: curRt, deviceId: '' } },
    { name: 'C3 过期token + 有效rt + 无did + 候选[20位did]', token: expiredToken, opts: { refreshToken: curRt, deviceId: '', deviceIdCandidates: [did20] } },
    { name: 'C4 有效token + 有效rt + 无did + 无候选', token: curToken, opts: { refreshToken: curRt, deviceId: '' } },
    { name: 'C5 有效token + 有效rt + 无did + 候选[20位did]', token: curToken, opts: { refreshToken: curRt, deviceId: '', deviceIdCandidates: [did20] } }
  ]
  for (const c of cloudCases) {
    try {
      const r = await C.probeCredential(c.token, c.opts)
      console.log('[' + c.name + '] ok=' + r.ok + ' code=' + (r.code || '') + ' msg=' + (r.message || '') +
        ' | 落库deviceId=' + (r.deviceId === '' ? '(空串)' : brief(r.deviceId)) +
        ' | 已续期=' + !!r.refreshed + ' | 用户=' + JSON.stringify(r.info || {}))
      if (r.refreshToken && r.refreshToken !== curRt) { rotated++; curRt = r.refreshToken }
      if (r.ok && r.token) curToken = r.token
    } catch (e) { console.log('[' + c.name + '] 异常: ' + e.message) }
  }

  console.log('\n--- 第四组：连续 3 轮空 deviceId 刷新稳定性 ---')
  for (let i = 1; i <= 3; i++) {
    const r = await refresh(curRt, '', 'h5')
    console.log('轮次' + i + ': ok=' + r.ok + ' code=' + r.code + ' 新rt=' + brief(r.newRt) + ' 轮转=' + (!!r.newRt && r.newRt !== curRt))
    if (r.ok) { curRt = r.newRt || curRt; curToken = r.token }
    await sleep(200)
  }
  console.log('\n=== 汇总：refreshToken 轮转次数=' + rotated + '，最终 token=' + brief(curToken) + ' ===')
}

main().catch(e => { console.error('测试异常:', e); process.exit(1) })
