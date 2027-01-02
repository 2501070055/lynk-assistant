// scripts/probe_auto_renew_no_deviceid.js — 模拟云端定时/业务链 ensureToken 在 deviceId="" 下的自动续期
// 输出脱敏，不写明文 token。
const fs = require('fs')
const path = require('path')
const ROOT = path.resolve(__dirname, '..')
const C = require(path.join(ROOT, 'cloudfunctions/lynkApi/lib/lynk/core.js'))
require(path.join(ROOT, 'cloudfunctions/lynkApi/lib/lynk/auth.js'))
require(path.join(ROOT, 'cloudfunctions/lynkApi/lib/lynk/status.js'))

const HAR_FILE = fs.existsSync(path.join(ROOT, '.workbuddy/fixture_memory.har'))
  ? path.join(ROOT, '.workbuddy/fixture_memory.har') : path.join(ROOT, 'lynk_mp_memory.har')
const har = JSON.parse(fs.readFileSync(HAR_FILE, 'utf8'))
const dto = JSON.parse(har.log.entries[0].response.content.text).data.centerTokenDto
const brief = s => s ? String(s).slice(0, 4) + '…' + String(s).slice(-4) + '(len=' + s.length + ')' : '(空)'

async function main() {
  console.log('=== deviceId="" 自动续期（ensureToken）连续实测 ===')
  let cred = {
    token: '00000000-0000-0000-0000-000000000000', // 模拟已过期业务 token
    refreshToken: String(dto.refreshToken),
    deviceId: '',
    expireAt: 0,
    refreshExpireAt: Number(dto.refreshExpireAt) || 0,
    source: 'pc-bind-har'
  }
  for (let i = 1; i <= 5; i++) {
    // 每一轮都先把 token 置为过期，强制走 refreshToken(rt, '') 续期
    cred.token = '00000000-0000-0000-0000-000000000000'
    const r = await C.ensureToken(cred)
    const p = r.token ? await C.probeToken(r.token) : null
    console.log('轮' + i + ': refreshed=' + !!r.refreshed + ' error=' + (r.error || '(无)') +
      ' | 新token=' + brief(r.token) + ' | style=' + r.style + ' mini=' + r.mini +
      ' | 探测=' + (p ? ('ok=' + p.ok + ',' + p.code) : '无') +
      ' | 写回expireAt=' + (r.cred.expireAt || '(空)') +
      ' | refreshExpireAt=' + (r.cred.refreshExpireAt || '(空)') +
      ' | 落库deviceId=' + (r.cred.deviceId === '' ? '(空串)' : brief(r.cred.deviceId)))
    if (!r.token) break
    cred = r.cred
    await new Promise(res => setTimeout(res, 150))
  }
  console.log('=== 完成：全程 deviceId="" ===')
}
main().catch(e => { console.error(e); process.exit(1) })
