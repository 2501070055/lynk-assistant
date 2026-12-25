// scripts/check-action-contract.js
// 校验前后端 action 契约：miniprogram/utils/api.js 的调用与白名单
// 必须与 cloudfunctions/lynkApi/lib/actions.js 的注册表一致。
// 用法：node scripts/check-action-contract.js
const fs = require('fs')
const path = require('path')

const root = path.resolve(__dirname, '..')
const apiSrc = fs.readFileSync(path.join(root, 'miniprogram/utils/api.js'), 'utf8')
const api = require(path.join(root, 'miniprogram/utils/api.js'))
const createActions = require(path.join(root, 'cloudfunctions/lynkApi/lib/actions.js'))

const cloud = Object.keys(createActions(new Proxy({}, { get: () => () => {} })))
const called = Array.from(new Set(Array.from(apiSrc.matchAll(/\bcall\('([^']+)'/g)).map(m => m[1]))).sort()
const whitelist = Array.from(api.ACTION_WHITELIST).sort()
const cloudSet = new Set(cloud)
const calledSet = new Set(called)
const whiteSet = new Set(whitelist)

const missingInCloud = called.filter(a => !cloudSet.has(a))
const missingInWhitelist = called.filter(a => !whiteSet.has(a))
const staleInWhitelist = whitelist.filter(a => !calledSet.has(a))
const unusedInCloud = cloud.filter(a => !calledSet.has(a)).sort()

console.log('前端调用 ' + called.length + ' / 白名单 ' + whitelist.length + ' / 云端注册 ' + cloud.length)
console.log('云端注册但前端未直接调用（内部/诊断入口，正常）：' + unusedInCloud.join(', '))

let bad = false
if (missingInCloud.length) {
  console.error('ERROR 前端调用但云端未注册：' + missingInCloud.join(', '))
  bad = true
}
if (missingInWhitelist.length) {
  console.error('ERROR 前端调用但不在白名单：' + missingInWhitelist.join(', '))
  bad = true
}
if (staleInWhitelist.length) {
  console.error('ERROR 白名单中存在已废弃 action：' + staleInWhitelist.join(', '))
  bad = true
}
// 云函数模块 ctx 注入检查：各 lib/create* 从 ctx 解构的字段必须由 index.js 实际传入
const indexSrc = fs.readFileSync(path.join(root, 'cloudfunctions/lynkApi/index.js'), 'utf8')
const libDir = path.join(root, 'cloudfunctions/lynkApi/lib')
let ctxChecked = 0
for (const m of indexSrc.matchAll(/const \w+ = (create\w+)\(\{([\s\S]*?)\}\)/g)) {
  const fn = m[1]
  const file = path.join(libDir, fn.replace(/^create/, '') + '.js')
  if (!fs.existsSync(file)) continue
  const passed = new Set(Array.from(m[2].matchAll(/([A-Za-z_][\w]*)\s*:/g)).map(x => x[1]))
  const used = new Set(Array.from(fs.readFileSync(file, 'utf8').matchAll(/ctx\.([A-Za-z_][\w]*)/g)).map(x => x[1]))
  const miss = Array.from(used).filter(k => !passed.has(k))
  ctxChecked++
  if (miss.length) {
    console.error('ERROR ' + fn + ' 缺少 ctx 注入：' + miss.join(', '))
    bad = true
  }
}
console.log('云函数 ctx 注入检查 ' + ctxChecked + ' 个模块')

// 域模块引用检查：lib/lynk/* 拆分自同一共享对象 C，调用 C 上挂载的函数必须带 C. 前缀
const lynkDir = path.join(root, 'cloudfunctions/lynkApi/lib/lynk')
const lynkFiles = fs.readdirSync(lynkDir).filter(x => x.endsWith('.js'))
const sharedFns = new Set()
for (const f of lynkFiles) {
  const src = fs.readFileSync(path.join(lynkDir, f), 'utf8')
  for (const m of src.matchAll(/Object\.assign\(C,\s*\{([\s\S]*?)\}\)/g)) {
    for (const k of m[1].matchAll(/^\s{2}([A-Za-z_][\w]*)\s*[,:]?/gm)) sharedFns.add(k[1])
  }
  const i = src.indexOf('module.exports = {')
  if (i >= 0) {
    for (const k of src.slice(i).matchAll(/^\s{2}([A-Za-z_][\w]*)\s*[,:]/gm)) sharedFns.add(k[1])
  }
}
let lynkChecked = 0
for (const f of lynkFiles.filter(x => x !== 'core.js')) {
  const src = fs.readFileSync(path.join(lynkDir, f), 'utf8')
  const lines = src.split('\n')
  const local = new Set([
    ...Array.from(src.matchAll(/^\s*(?:async\s+)?function\s+([A-Za-z_][\w]*)\s*\(/gm)).map(m => m[1]),
    ...Array.from(src.matchAll(/^\s*(?:const|let|var)\s+([A-Za-z_][\w]*)\s*=/gm)).map(m => m[1])
  ])
  for (const name of sharedFns) {
    if (local.has(name)) continue
    const re = new RegExp('(?<![\\w.$])' + name + '\\s*\\(', 'g')
    const hits = Array.from(src.matchAll(re)).filter(m => !/^\s*\/\//.test(lines[src.slice(0, m.index).split('\n').length - 1] || ''))
    if (hits.length) {
      const ln = hits.map(m => src.slice(0, m.index).split('\n').length).join(',')
      console.error('ERROR ' + f + ' 未限定调用共享函数 ' + name + '()（应加 C. 前缀），行：' + ln)
      bad = true
    }
  }
  lynkChecked++
}
console.log('域模块共享符号引用检查 ' + lynkChecked + ' 个模块（共享函数 ' + sharedFns.size + ' 个）')

if (bad) process.exit(1)
console.log('OK 前后端 action 契约、云函数 ctx 注入与域模块引用一致')
