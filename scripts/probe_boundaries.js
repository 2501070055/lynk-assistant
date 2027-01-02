// scripts/probe_boundaries.js — 无 deviceId 绑定边界与多候选容错实测（输出脱敏）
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
const resp = JSON.parse(entry.response.content.text).data || {}
const dto = resp.centerTokenDto || {}
const reqBody = JSON.parse(entry.request.postData.text || '{}')
const rt = String(dto.refreshToken || '')
const goodDid = String(reqBody.deviceId || '')
const badDid = '10000000000000000001'
const expiredToken = '00000000-0000-0000-0000-000000000000'

function brief(s) {
  if (s == null) return '(null)'
  if (s === '') return '(空串)'
  const v = String(s)
  return v.length > 18 ? (v.slice(0, 4) + '…' + v.slice(-4) + '(len=' + v.length + ')') : v
}

async function main() {
  console.log('=== 边界与容错实测（输出脱敏）===')
  const cases = [
    { name: 'B1 过期token + 无refreshToken + 无did（应失败）', token: expiredToken, opts: {} },
    { name: 'B2 过期token + rt + 候选[错,对]', token: expiredToken, opts: { refreshToken: rt, deviceIdCandidates: [badDid, goodDid] } },
    { name: 'B3 有效token + rt + 候选[错,对]', token: C.bareToken(dto.token), opts: { refreshToken: rt, deviceIdCandidates: [badDid, goodDid] } },
    { name: 'B4 过期token + rt + 全错候选', token: expiredToken, opts: { refreshToken: rt, deviceIdCandidates: [badDid] } }
  ]
  for (const c of cases) {
    const r = await C.probeCredential(c.token, c.opts)
    console.log('[' + c.name + '] ok=' + r.ok + ' code=' + (r.code || '') +
      ' | 落库deviceId=' + brief(r.deviceId) + ' | 续期=' + !!r.refreshed +
      ' | 用户=' + (r.info && r.info.id ? r.info.id : '(无)'))
  }

  console.log('\n[B5 仅 refreshToken、无 token、无 deviceId → ensureToken]')
  const e = await C.ensureToken({ refreshToken: rt, deviceId: '', source: 'miniprogram-token' })
  console.log('  ok=' + !!e.token + ' refreshed=' + !!e.refreshed + ' style=' + e.style + ' error=' + (e.error || '(无)'))

  console.log('\n[B6 连续 5 轮空 deviceId 刷新]')
  let cur = rt
  for (let i = 1; i <= 5; i++) {
    const r = await C.refreshToken(cur, '')
    console.log('  轮' + i + ': ok=' + r.ok + ' code=' + (r.raw && r.raw.code || '') + ' token=' + brief(r.token))
    if (!r.ok) break
    await new Promise(res => setTimeout(res, 120))
  }
  console.log('\n=== 完成 ===')
}
main().catch(e => { console.error(e); process.exit(1) })
