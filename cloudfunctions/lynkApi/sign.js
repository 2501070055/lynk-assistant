// sign.js — 领克网关 HMAC-SHA256 签名（X-Ca-Signature）
// 格式由真实登录 HAR 反推验证：用内置 secret 可精确重现抓包中的签名。
// 关键点：
//   1) accept 固定 */*，contentMD5 恒为空，contentType 固定 application/json
//   2) date 参与签名的位置为空字符串（不用 HTTP Date 头）
//   3) 参与签名的头按字典序排列，包含 X-Ca-Signature-Method: HmacSHA256
//   4) 头串末尾无换行
//   5) token 通过独立的 `token` 请求头传递（不是 Authorization）
const crypto = require('crypto')

function md5(str) {
  return crypto.createHash('md5').update(str || '', 'utf8').digest('base64')
}

function hmacSha256(secret, str) {
  return crypto.createHmac('sha256', secret || '').update(str || '', 'utf8').digest('base64')
}

/**
 * 生成签名请求头
 * @param {object} opt
 *   method, url(完整含query), caKey, caSecret,
 *   appCode(可选), token(可选), extraHeaders(可选),
 *   signatureHeaders(可选，X-Ca-Signature-Headers 的值，逗号分隔)
 */
function buildHeaders(opt) {
  const method = (opt.method || 'GET').toUpperCase()
  const url = opt.url || ''
  const accept = opt.accept || '*/*'
  const contentType = opt.contentType || 'application/json'
  // contentMD5 恒为空（HAR 验证：即使 POST 带 body 也不参与签名）
  const contentMD5 = ''
  const date = ''
  const nonce = crypto.randomBytes(8).toString('hex')
  const ts = String(Date.now())

  // 参与签名的头：X-Ca-Key / X-Ca-Nonce / X-Ca-Signature-Method / X-Ca-Timestamp
  const allHeaders = Object.assign({
    'X-Ca-Key': opt.caKey || '',
    'X-Ca-Nonce': nonce,
    'X-Ca-Signature-Method': 'HmacSHA256',
    'X-Ca-Timestamp': ts
  }, opt.extraHeaders || {})

  let signNames
  if (opt.signatureHeaders) {
    // 以 HAR 里读到的 X-Ca-Signature-Headers 为准，仅保留实际存在的头
    signNames = String(opt.signatureHeaders).split(',')
      .map(function (s) { return s.trim() })
      .filter(function (k) { return k && allHeaders[k] != null })
    if (!signNames.length) signNames = Object.keys(allHeaders).sort()
  } else {
    signNames = Object.keys(allHeaders).sort()
  }
  // 字典序（HAR 中 X-Ca-Signature-Headers 的声明顺序本身也是字典序）
  signNames = signNames.slice().sort()

  // 头串：name:value，按字典序，用 \n 连接，末尾无换行
  const signHeadersStr = signNames
    .map(function (k) { return k + ':' + String(allHeaders[k]).trim() })
    .join('\n')

  // URL 取 path + query
  let signUrl = url
  try {
    const u = new URL(url)
    signUrl = u.pathname + u.search
  } catch (e) {}

  const stringToSign = [
    method,
    accept,
    contentMD5,
    contentType,
    date,
    signHeadersStr,
    signUrl
  ].join('\n')

  const signature = hmacSha256(opt.caSecret, stringToSign)

  const finalHeaders = Object.assign({
    'Accept': accept,
    'Content-Type': contentType,
    'X-Ca-Signature': signature,
    'X-Ca-Signature-Headers': signNames.join(','),
    'X-Ca-Signature-Method': 'HmacSHA256',
    'X-Ca-Version': '1'
  }, allHeaders)
  if (opt.appCode) finalHeaders['X-Ca-APP-CODE'] = opt.appCode
  if (opt.token) finalHeaders['token'] = opt.token

  return finalHeaders
}

module.exports = { buildHeaders: buildHeaders, hmacSha256: hmacSha256, md5: md5 }
