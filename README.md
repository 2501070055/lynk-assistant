# 领克助手（Ly-ZR 助手）微信小程序 + 云函数

> 个人学习项目，非领克官方应用，与领克汽车无任何关联。请遵守微信小程序平台规则与领克服务条款，合理使用。

## 功能概览

- 微信登录 + 微信云开发（云函数 `lynkApi`）
- 领克账号登录：短信验证码登录（极验滑块）、导入登录 HAR/凭据（APP / 领克小程序 token 自动识别）
- 每日任务：签到、文章分享、领地伙伴打卡、文章评论、补签、领券
- 定时任务：六项任务独立时间开关；新用户按 openid 分散默认时间，避免同一时刻集中并发
- 电脑微信小程序内存扫描工具（`desktop/`）：导出 HAR 或联动绑定（8 位一次性绑定码），详见 [`desktop/README.md`](desktop/README.md)
- 邮件通知：SMTP 配置、定时任务合集邮件、授权到期提醒
- 任务授权：新用户免费试用、申请授权（管理员审批）、激励视频广告加天数
- 隐私同意管理：按版本记录同意/撤回，敏感动作前确认
- 管理员页面：授权管理（用户列表/申请记录/分页搜索）、广告位 ID 配置、用户注销

## 目录结构

```
.
├─ miniprogram/                 小程序前端（页面 / 组件 / 工具 / 图标）
│  ├─ pages/                    index 首页、config 账号、notice 通知、history 历史、bind 绑定、mine 我的、admin 管理、declaration 声明
│  ├─ components/               task-row、schedule-panel、sign-calendar、history-panel
│  ├─ custom-tab-bar/
│  └─ utils/                    api 云函数封装、har 解析、dashboard-format 等
├─ cloudfunctions/lynkApi/      云函数：入口、业务模块、领克接口客户端
├─ desktop/                     电脑端工具源码：内存扫描 / HAR 导出 / 电脑设备同步绑定 / refreshToken 保活
├─ scripts/                     本地只读校验脚本（契约检查 / 行为检查 / 冒烟）
├─ cloudbaserc.json             云开发部署配置（占位）
└─ project.config.json          微信开发者工具项目配置（占位）
```

## 部署前必须替换的占位配置

> 本仓库不包含任何真实凭据、账号与线上配置；以下占位符需由你填成自己的值。

| 位置 | 占位符 | 说明 |
|---|---|---|
| `miniprogram/app.js` → `ENV_ID` | `your-cloud-env-id` | 云开发环境 ID |
| `project.config.json` → `appid` | `wx0000000000000000` | 你的微信小程序 AppID |
| `cloudbaserc.json` → `envId` | `your-cloud-env-id` | 云开发环境 ID |
| `cloudfunctions/lynkApi/lib/constants.js` → `ADMIN_MOBILE` | `13800138000` | 管理员手机号（领克登录手机号；免授权判定） |
| `cloudfunctions/lynkApi/lib/constants.js` → `DEFAULT_DEV_OPENIDS` | `[]` | 可选：管理员微信 OpenID 列表（可留空） |
| `miniprogram/pages/declaration/declaration.wxml` | `YOUR_QQ` | 隐私声明中的联系 QQ 号 |
| `desktop/lynk_mp_har.py` → `DEFAULT_CLOUD_HTTP_URL` | `your-cloud-env-id` | 云函数 HTTP 网关地址（也可用 `--cloud-url` / 环境变量 `LYNK_CLOUD_HTTP_URL`） |

其他运行期配置（不随源码提供，请在小程序「通知」页或云数据库自行配置）：

- 邮箱 SMTP（发件邮箱、授权码、收件邮箱）→ 通知页保存
- 激励视频广告位 ID → 管理员在管理页填写
- 云函数环境变量 `LYNK_BIND_DEVICE_KEY` → 电脑端设备同步绑定用的访问密钥，请自行设置强随机值；可另配定时触发器

## 开发与部署

```bash
# 1) 云函数依赖
cd cloudfunctions/lynkApi && npm install

# 2) 部署云函数（腾讯云开发 CLI）
tcb fn deploy lynkApi --force --dir cloudfunctions/lynkApi

# 3) 小程序：用微信开发者工具导入本目录，填写 AppID 与云环境后上传体验版/提交审核
```

本地校验：

```bash
node scripts/check-action-contract.js
node scripts/check-page-behaviors.js
node scripts/smoke-readonly.js ./your-login.har
```

## 安全与隐私说明

- 本仓库**不包含**任何登录凭据、token/refreshToken、手机号、OpenID、邮箱、SMTP 授权码、广告位 ID、云环境 ID、小程序 AppID、设备访问密钥、管理后台数据或调试导出文件。
- 源码中仅保留功能所需占位符与公开的第三方信息（如领克小程序 AppID），实际部署后请将凭据仅保存在你自己的云开发数据库中。
- 请勿在 issue、截图或日志中提交任何真实账号凭据。

## 免责声明

本项目仅供个人学习与技术研究使用。使用本项目所产生的任何后果由使用者自行承担；请勿用于违反法律法规或平台服务条款的用途。
