// scripts/probe_deviceid_exchange.js — 补测：能否用 refreshToken / token 换回带 deviceId 的完整凭据
// 输出全部脱敏，不写敏感明文。
const fs = require('fs')
const path = require('path')
const ROOT = path.resolve(__dirname, '..')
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
const headersMap = Object.fromEntries((entry.request.headers || []).map(h => [h.name, h.value]))
const rt = String(dto.refreshToken || '')
const did20 = String(reqBody.deviceId || '')

function brief(s) {
  if (s == null) return '(null)'
  if (s === '') return '(空串)'
  const v = String(s)
  return v.length > 18 ? (v.slice(0, 4) + '…' + v.slice(-4) + '(len=' + v.length + ')') : v
}
function showObj(o, prefix) {
  for (const k of Object.keys(o || {})) {
    const v = o[k]
    if (v && typeof v === 'object') showObj(v, (prefix || '') + k + '.')
    else console.log('    ' + (prefix || '') + k + ' = ' + brief(v))
  }
}
function qs(obj) { return Object.keys(obj).map(k => encodeURIComponent(k) + '=' + encodeURIComponent(obj[k])).join('&') }

async function main() {
  console.log('=== 补测：token / refreshToken 能否换回 deviceId（输出脱敏）===')
  const params = { refreshToken: rt, deviceId: did20, deviceType: 'IOS', appVersion: C.APP_VERSION }
  const urlPath = C.REFRESH_URL + '?' + qs(params)
  const r = await C.uaaH5Request('GET', urlPath, null, null,
    { 'OAUTH': 'false', 'x-requireToken': 'false' }, 12000,
    { tokenStyle: 'none', host: C.NATIVE_BASE, retryMax: 0 })
  console.log('\n[1] 带请求体 20 位 deviceId 调 /auth/login/refresh：code=' + r.code)
  console.log('  返回中心 tokenDto：')
  showObj(r.data && r.data.centerTokenDto, '')
  console.log('  返回中心 userInfoDto：')
  showObj(r.data && r.data.centerUserInfoDto, '')
  const newToken = C.bareToken(((r.data || {}).centerTokenDto || {}).token || '')

  console.log('\n[2] 用刷新得到的 token 调 /auth/user/info，观察不同设备头下返回 data.deviceId')
  for (const extra of [{}, { 'gl_dev_id': did20 }, { 'deviceId': did20 }, { 'X-Device-Id': did20 }]) {
    try {
      const res = await C.uaaH5Request('GET', C.EP_USER_INFO, newToken, null, extra, 12000,
        { tokenStyle: 'raw', host: C.NATIVE_BASE, retryMax: 0 })
      const d = res.data || {}
      console.log('  头=' + (Object.keys(extra).join(',') || '无') +
        ' → code=' + res.code + ' deviceId=' + brief(d.deviceId) +
        ' hardwareDeviceId=' + brief(d.hardwareDeviceId) + ' deviceType=' + brief(d.deviceType))
    } catch (e) { console.log('  异常: ' + e.message) }
  }

  console.log('\n[3] 小程序域 /auth/mp/uc refresh 候选路径探测（复现 HAR 签名头）')
  const mpHost = 'lynkco-user-api.geely.com'
  const mpPaths = [
    { method: 'POST', path: '/auth/mp/uc/refresh', body: JSON.stringify({ refreshToken: rt }) },
    { method: 'GET', path: '/auth/mp/uc/refresh?refreshToken=' + encodeURIComponent(rt) },
    { method: 'POST', path: '/auth/mp/uc/token/refresh', body: JSON.stringify({ refreshToken: rt }) },
    { method: 'POST', path: '/auth/mp/uc/refreshToken', body: JSON.stringify({ refreshToken: rt }) }
  ]
  for (const t of mpPaths) {
    try {
      const signHeaders = C.h5Sign(t.method, t.path, null)
      const headers = Object.assign({}, signHeaders, {
        'sweet_security_info': headersMap['sweet_security_info'] || '',
        'xweb_xhr': '1',
        'User-Agent': headersMap['User-Agent'] || '',
        'Referer': headersMap['Referer'] || '',
        'Accept': 'application/json',
        'Content-Type': 'application/json'
      })
      const bodyBuf = t.body ? Buffer.from(t.body, 'utf8') : null
      const resp = await C.request(mpHost, t.path, t.method, headers, bodyBuf, 10000, 0)
      const text = typeof resp.data === 'string' ? resp.data.slice(0, 120) : JSON.stringify(resp.data || {}).slice(0, 180)
      console.log('  ' + t.method + ' ' + t.path.split('?')[0] + ' → HTTP ' + resp.status + ' body=' + text)
    } catch (e) { console.log('  ' + t.method + ' ' + t.path.split('?')[0] + ' → 异常 ' + e.message) }
  }

  console.log('\n[4] 云端 ensureToken：deviceId="" 时失效 token 能否自动续期')
  const ret = await C.ensureToken({ token: '00000000-0000-0000-0000-000000000000', refreshToken: rt, deviceId: '', source: 'miniprogram-token' })
  console.log('  ok=' + !!ret.token + ' refreshed=' + !!ret.refreshed + ' style=' + ret.style +
    ' mini=' + ret.mini + ' error=' + (ret.error || '(无)') + ' 落库deviceId=' + brief(ret.cred && ret.cred.deviceId))
  if (ret.token) {
    const pr = await C.probeToken(ret.token)
    console.log('  续期后 token 探测: ok=' + pr.ok + ' code=' + pr.code + ' style=' + pr.style)
  }
  console.log('\n=== 补测完成 ===')
}
main().catch(e => { console.error(e); process.exit(1) })
