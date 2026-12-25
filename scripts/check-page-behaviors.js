// scripts/check-page-behaviors.js
// 页面与 behavior 挂载静态门禁：
// 1) behavior 文件必须 module.exports 导出 Behavior({...})
// 2) Page 自身方法不得覆盖 behavior 方法；behavior 之间不得重名；不得留空方法
// 3) behavior 内 this.xxx() 调用必须在页面可用方法集合中
// 4) WXML 事件绑定的方法必须在 Page 或 behaviors 中存在
// 用法：node scripts/check-page-behaviors.js
const fs = require('fs')
const path = require('path')

const root = path.resolve(__dirname, '..')
const mpDir = path.join(root, 'miniprogram')

global.Behavior = function (def) { return def }
global.getApp = function () {
  return {
    globalData: {}, on: function () {}, off: function () {},
    requestPrivacyConsent: function () { return Promise.resolve(true) },
    onAuthChange: function () {}, offAuthChange: function () {}
  }
}
global.wx = { showToast: function () {}, showModal: function () {}, getStorageSync: function () { return null } }

const BUILTIN = new Set([
  'setData', 'data', 'getTabBar', 'route', 'selectComponent', 'selectAllComponents',
  'createSelectorQuery', 'triggerEvent', 'hasBehavior', 'groupSetData',
  'applyAnimatedStyle', 'animate', 'clearAnimate', 'getOpenerEventChannel',
  'onLoad', 'onShow', 'onReady', 'onHide', 'onUnload', 'onPullDownRefresh',
  'onReachBottom', 'onShareAppMessage', 'onPageScroll', 'onResize',
  'onTabItemTap', 'onAddToFavorites', 'onSaveExitState'
])

function pageMethods(src) {
  const lines = src.split('\n')
  let depth = 0, started = false
  const out = []
  for (const line of lines) {
    const c = line.replace(/\/\/.*/, '')
    if (c.indexOf('Page({') >= 0) { started = true; depth = 1; continue }
    if (!started) continue
    if (depth === 1) {
      const m = c.match(/^  ([A-Za-z_][\w]*)\s*:\s*function\s*\(/)
      if (m) out.push(m[1])
    }
    for (const ch of c) {
      if (ch === '{') depth++
      else if (ch === '}') depth--
    }
    if (depth === 0) break
  }
  return out
}

let bad = 0
function error(msg) { console.error('ERROR ' + msg); bad++ }

// 1) 所有 behavior 模块必须直接导出 Behavior 对象
const bhDir = path.join(mpDir, 'behaviors')
for (const name of fs.readdirSync(bhDir).filter(function (f) { return f.endsWith('.js') })) {
  const src = fs.readFileSync(path.join(bhDir, name), 'utf8')
  const mod = require(path.join(bhDir, name))
  if (!src.includes('module.exports') || !mod || !mod.methods) {
    error('behavior 未导出 Behavior({...})：' + name)
  }
}

const pagesDir = path.join(mpDir, 'pages')
for (const p of fs.readdirSync(pagesDir)) {
  const dir = path.join(pagesDir, p)
  const jsPath = path.join(dir, p + '.js')
  const wxmlPath = path.join(dir, p + '.wxml')
  if (!fs.existsSync(jsPath) || !fs.existsSync(wxmlPath)) continue
  const js = fs.readFileSync(jsPath, 'utf8')
  const wxml = fs.readFileSync(wxmlPath, 'utf8')
  const refs = Array.from(js.matchAll(/require\('([^']*(?:behaviors\/[^']+|page-base\.js))'\)/g)).map(function (m) { return m[1] })
  const own = pageMethods(js)
  const bh = {}
  for (const r of refs) {
    const mod = require(path.resolve(dir, r))
    const obj = mod.methods ? mod : (mod.baseBehavior || {})
    for (const k of Object.keys(obj.methods || {})) {
      ;(bh[k] = bh[k] || []).push(path.basename(r))
    }
  }
  const avail = new Set(own.concat(Object.keys(bh)).concat(Array.from(BUILTIN)))

  console.log('=== ' + p + ' === behaviors ' + refs.length + ' | 自身方法 ' + own.length + ' | behavior 方法 ' + Object.keys(bh).length)

  for (const k of own) {
    if (bh[k]) error(p + ' 页面方法覆盖 behavior：' + k + ' <- ' + bh[k].join(','))
    // 空的生命周期钩子（如 onLoad）属于合法占位，空业务方法才可能是覆盖 behavior 的残留
    if (!/^on[A-Z]/.test(k) && new RegExp('^  ' + k + '\\s*:\\s*function\\s*\\([^)]*\\)\\s*\\{\\s*\\}', 'm').test(js)) {
      error(p + ' 存在空业务方法：' + k)
    }
  }
  for (const k of Object.keys(bh)) {
    if (bh[k].length > 1) error(p + ' behavior 方法重名：' + k + ' (' + bh[k].join(',') + ')')
  }
  for (const r of refs) {
    const mod = require(path.resolve(dir, r))
    const obj = mod.methods ? mod : (mod.baseBehavior || {})
    for (const fn of Object.values(obj.methods || {})) {
      for (const m of fn.toString().matchAll(/this\.([A-Za-z_][\w]*)\s*\(/g)) {
        if (!avail.has(m[1])) error(p + ' ' + path.basename(r) + ' 调用未挂载的 this.' + m[1] + '()')
      }
    }
  }
  const events = Array.from(new Set(Array.from(wxml.matchAll(/bind(?:tap|change|input|confirm|submit|longtap|touchstart|touchmove|touchend|:[a-z]+)="([^"{}]+)"/g)).map(function (m) { return m[1] })))
  for (const e of events) {
    if (!avail.has(e)) error(p + ' WXML 事件无对应方法：' + e)
  }
}

if (bad) { console.error('CHECK FAIL：' + bad + ' 项'); process.exit(1) }
console.log('OK 页面与 behavior 挂载一致')
