// cloudfunctions/lynkApi/lib/constants.js — 云函数共享常量（集合名、授权规则、隐私声明版本）
// 隐私声明版本须与《使用声明与隐私说明》最近更新日期及 miniprogram/app.js 保持同步。
module.exports = {
  // 集合
  C_CONFIG: 'lynk_config',
  C_STATE: 'lynk_state',
  C_SCHEDULE: 'lynk_schedule',
  C_NOTICE: 'lynk_notice',
  C_AUTH: 'lynk_auth',
  C_AUTH_LOG: 'lynk_auth_log',
  C_MAIL_LOG: 'lynk_mail_log',  // 合集邮件逐封发送日志（含首封与补发更新），供管理员看板按日查询
  C_ERROR_LOG: 'lynk_error_log', // 云函数错误日志落库（今昨两日），供管理员日志看板与一键复制
  C_SETTINGS: 'lynk_settings',
  C_BINDING: 'lynk_bindings',     // 电脑设备 / 小程序 OpenID / 领克账号唯一绑定
  C_BIND_CODE: 'lynk_bind_codes', // 一次性设备绑定码

  // 电脑设备绑定：绑定码 15 分钟有效，同一领克账号最多绑定一个 OpenID
  BIND_CODE_TTL_MS: 15 * 60 * 1000,
  BIND_CODE_MAX_ATTEMPTS: 5,
  BIND_CODE_CREATE_LIMIT: 10,     // 同一设备每小时最多生成绑定码数量

  // 开发者微信 openid 白名单：仅这些微信号可编辑首页公告（其他人只读）。
  // 公告文档的 devOpenids 字段优先；读取失败时用此常量兜底判断。
  DEFAULT_DEV_OPENIDS: [''],

  // 任务授权：
  // 管理员 = 领克登录凭证手机号为 ADMIN_MOBILE 的用户，无需授权。
  // 其他用户：首次使用免费 7 天；可申请按月授权（管理员批准）；可看 15 秒激励视频广告 +3 天，
  //   每天最多 5 次（当天超过 5 次不再增加天数）。
  ADMIN_MOBILE: '13800138000',
  DAY_MS: 86400000,
  FREE_DAYS: 7,
  CREDENTIAL_DELETE_GRACE_DAYS: 7, // 凭据过期后保留 7 天，过期满 7 天才清理
  PC_BIND_SOURCE: 'pc-bind-har',   // 电脑设备绑定落库的凭据来源标识（前端显示「电脑绑定（HAR）」）
  AD_REWARD_DAYS: 3,               // 每次看完广告 +3 天
  AD_DAILY_LIMIT: 5,               // 每天最多 5 次广告增加授权天数
  AD_COOLDOWN_MS: 2000,                   // 防连点冷却（2 秒）：常见激励视频恰为 15 秒，原 15000 会误伤正常看完后连看下一支

  // 网络、复查与定时任务节奏：统一总开关，避免散落在各域模块
  // 原硬编码等待：sign 800ms / share 1200ms / comment 1500ms / partner 2000ms，
  // 现统一改为「提交后立即复查，未到账隔 POLL_INTERVAL_MS 再查，最多 POLL_MAX_ATTEMPTS 次」
  HTTP_TIMEOUT_MS: 10000,         // 单次领克接口请求超时（原 20000，收短避免卡住的请求拖垮整轮）
  HTTP_RETRY_MAX: 1,              // 只读 GET 遇超时/网络异常/5xx/429 时最多重试次数；写请求由 writeReplay 统一控制
  HTTP_RETRY_DELAY_MS: 200,       // 重试前短暂等待
  HTTP_RETRY_TIMEOUT_MS: 5000,    // 重试使用更短超时，控制总耗时不超过 15s
  POLL_INTERVAL_MS: 300,          // 复查轮询间隔
  POLL_MAX_ATTEMPTS: 3,           // 最多复查次数（到账即返回）
  WRITE_REPLAY_MAX: 2,            // 写操作复查未到账时最多重新执行次数（共最多执行 3 次）
  WRITE_REPLAY_DELAY_MS: 300,     // 重新执行前等待，避免连发触发风控
  TIMER_BATCH_CONCURRENCY: 3,     // 同一时间窗命中成员的小并发数（建议 3~5）
  // 单轮最多处理成员数：时间窗按「小时 + 十分钟桶」一天仅命中一次，
  // 限量值须大于单桶人数，否则被 defer 的成员当天不会自动补跑；
  // 成员时间已分散到白天多个桶（单桶最大 7 个任务实例），此处放宽到 300 留足增长空间，
  // 真正的护栏仍是 TIMER_BUDGET_MS（到点主动收尾，不会撞平台 60s 超时）
  TIMER_MAX_PER_RUN: 300,
  TIMER_SCAN_LIMIT: 1000,         // 单页读取条数（云数据库单次 get 上限 1000），整表改分页读取
  SCHEDULE_PAGE_SIZE: 1000,       // 分页读取每页条数
  SCHEDULE_MAX_PAGES: 100,        // 分页安全上限（最多 10 万条文档，防异常死循环）
  TIMER_BUDGET_MS: 45000,         // 单轮时间预算，到点主动收尾（平台硬上限 60s）
  // 新成员定时任务时间自动分散：按 openid 稳定哈希铺到多小时/十分钟桶，
  // 避免前端默认整点（8:00/9:00/...）把新成员堆进同几个桶
  SCHEDULE_SPREAD_BUCKETS: 36,    // 每类任务 36 桶（6 小时 × 6 个十分钟桶）
  SCHEDULE_SPREAD_SPECS: [
    { hour: 'hour', minute: 'minute', defaultHour: 8, baseHour: 6, offset: 0 },
    { hour: 'shareHour', minute: 'shareMinute', defaultHour: 9, baseHour: 8, offset: 7 },
    { hour: 'partnerHour', minute: 'partnerMinute', defaultHour: 10, baseHour: 9, offset: 13 },
    { hour: 'commentHour', minute: 'commentMinute', defaultHour: 11, baseHour: 10, offset: 19 },
    { hour: 'supplementHour', minute: 'supplementMinute', defaultHour: 12, baseHour: 11, offset: 25 },
    { hour: 'couponHour', minute: 'couponMinute', defaultHour: 13, baseHour: 12, offset: 31 }
  ],
  // 延迟补跑兜底：计划时间过去 30 分钟仍未完成（含被预算/限量截断）的任务，
  // 排在正常当桶任务之后补跑，同一任务当天最多补跑 2 次，避免持续业务失败反复占槽
  CATCHUP_DELAY_MIN: 30,
  CATCHUP_MAX_PER_RUN: 30,
  CATCHUP_MAX_ATTEMPTS: 2,
  // 领地伙伴「跟随补跑」：当天已有成员打卡成功（官方活动窗口已开）时，
  // 给今日尚未成功的成员各补一次，不消耗常规补跑次数；单轮限量，剩余留给下一轮
  PARTNER_RALLY_MAX_PER_RUN: 30,
  REFRESH_H5_TIMEOUT_MS: 15000,   // refreshToken 回退 H5 签名通道超时（原硬编码在 auth.js）
  REFRESH_HTTP_RETRY_MAX: 0,      // refresh 为 GET，但失败即判凭据不可用，关闭自动重试以免翻倍等待
  PROBE_MINI_TIMEOUT_MS: 10000,   // 小程序凭据探测单个接口超时（原硬编码 10000）
  PROBE_BEARER_TIMEOUT_MS: 12000, // bearer 探测 / 用户信息补齐超时（原硬编码 12000）
  PROBE_HTTP_RETRY_MAX: 0,        // 探测 GET 关闭自动重试，避免失效凭据探测等待翻倍
  // 隐私同意记录存 lynk_settings 独立文档，doc id = pc_<openid>，按微信 OpenID 隔离
  PRIVACY_POLICY_VERSION: '2026-12-24',
  C_PRIVACY_PREFIX: 'pc_',
  // 涉及提交/保存敏感个人信息或发送邮件的动作：须已有云端同意记录，或本次请求携带有效同意参数补写
  PRIVACY_GATE_ACTIONS: {
    smsStart: 1, smsVerify: 1, smsLogin: 1, importLoginHar: 1, importMiniProgramToken: 1, importCredential: 1,
    claimBindCode: 1, saveConfig: 1, saveMail: 1, sendTestMail: 1
  }
}
