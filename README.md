# 领克助手（Ly-ZR 助手）

基于 **微信小程序 + 微信云开发 + Windows 电脑端工具** 的领克账号任务助手。支持账号凭据导入、电脑设备同步绑定、每日任务定时执行、任务历史查询、凭据自动续期和邮件通知。

> **声明**：本项目为个人学习与技术研究项目，不是领克官方应用，与领克汽车无任何关联。请仅在自己拥有或已获授权的账号和设备上使用，并遵守微信小程序平台规则、领克服务条款及当地法律法规。

## 功能概览

- **账号登录**：短信验证码登录、导入 APP / 领克小程序 HAR、导入小程序登录凭据。
- **电脑设备绑定**：电脑扫描本机微信登录态，通过 8 位一次性绑定码与手机小程序确认，上传凭据并绑定当前微信身份。
- **每日任务**：签到、文章分享、领地伙伴打卡、文章评论、补签、领券。
- **定时执行**：六类任务可分别设置执行时间与开关，支持延迟补跑和任务历史查询。
- **凭据自动续期**：执行每日任务或查询状态时，若 access token 失效会自动用 refreshToken 换发，并同步写回新的 token、refreshToken 与两者的到期时间。
- **邮件通知**：SMTP 配置、任务合集邮件、授权不足提醒、测试邮件。
- **授权管理**：新用户免费试用、管理员审批授权、激励视频广告增加授权天数。
- **隐私管理**：按版本记录同意与撤回，敏感操作前要求确认隐私说明。
- **管理员功能**：用户授权、广告位配置、公告维护、用户注销等。

## 技术栈

| 部分 | 技术 |
| --- | --- |
| 小程序 | 原生微信小程序（JavaScript / WXML / WXSS） |
| 云函数 | Node.js 20.19、wx-server-sdk、Nodemailer |
| 数据存储 | 微信云开发云数据库 |
| 电脑端 | Python 标准库、本地 HTTP 服务、PyInstaller |
| 部署 | 微信开发者工具、腾讯云开发 CLI（tcb） |

## 目录结构

```text
.
├─ miniprogram/                 小程序前端
│  ├─ pages/                    首页、账号、通知、历史、绑定、我的、管理等页面
│  ├─ components/               任务行、定时配置、签到日历、历史面板
│  ├─ custom-tab-bar/           自定义底部导航
│  └─ utils/                    云函数调用、HAR 解析、格式化等工具
├─ cloudfunctions/lynkApi/      云函数
│  ├─ index.js                  入口、HTTP 网关、设备绑定与账号配置
│  ├─ lib/                      鉴权、定时任务、邮件、设备绑定、隐私等模块
│  ├─ lynk.js / client.js        领克接口客户端
│  ├─ sign.js                   H5 请求签名
│  ├─ config.json               定时触发器
│  └─ package.json              云函数依赖
├─ desktop/                     电脑端工具源码
│  ├─ lynk_mp_har.py            内存扫描、HAR 导出、电脑设备绑定
│  ├─ lynk_bind_ui.py           图形界面
│  ├─ lynk_bind_entry.py        统一入口
│  └─ build/                    PyInstaller 打包脚本
├─ scripts/                     本地静态契约、页面行为与只读冒烟检查
├─ 小程序功能与结构说明.md        小程序模块说明
├─ 登录凭据运行说明.md            登录凭据与续期说明
├─ cloudbaserc.json             云开发部署配置（占位）
└─ project.config.json          微信开发者工具项目配置（占位）
```

## 部署前准备

需要以下环境和账号：

1. 已注册的微信小程序，且具备云开发环境。
2. 微信开发者工具。
3. Node.js 20 与 npm。
4. 腾讯云开发 CLI（`tcb`），并已登录。
5. 如需使用邮件功能，准备一个已开启 SMTP 服务的邮箱及授权码。
6. 如需使用电脑端绑定，准备一台可运行自己微信客户端的 Windows 电脑。

## 一、填写自己的配置

仓库只提供源码与占位配置，**不包含生产环境的账号、密钥、凭据或云环境信息**。部署前请替换以下内容：

| 文件 | 配置项 | 填写说明 |
| --- | --- | --- |
| `miniprogram/app.js` | `ENV_ID` | 你的云开发环境 ID |
| `project.config.json` | `appid` | 你的微信小程序 AppID |
| `cloudbaserc.json` | `envId`、`region` | 云环境 ID 与地域，按实际环境填写 |
| `cloudfunctions/lynkApi/lib/constants.js` | `ADMIN_MOBILE` | 管理员用于登录领克账号的手机号 |
| `cloudfunctions/lynkApi/lib/constants.js` | `DEFAULT_DEV_OPENIDS` | 可选的管理员 OpenID 列表，无需要可保持 `[]` |
| `miniprogram/pages/declaration/declaration.wxml` | `YOUR_QQ` | 隐私声明中的联系方式 |
| `miniprogram/app.js`、`cloudfunctions/lynkApi/lib/constants.js` | `PRIVACY_POLICY_VERSION` | 隐私说明版本；修改声明时两处需保持一致 |
| `desktop/lynk_mp_har.py` | `DEFAULT_CLOUD_HTTP_URL` | 云函数 HTTP 网关地址，也可运行时通过参数或环境变量指定 |

### 云函数环境变量

在云开发控制台的云函数 `lynkApi` 环境变量中配置：

| 变量 | 是否必需 | 说明 |
| --- | --- | --- |
| `LYNK_BIND_DEVICE_KEY` | 电脑绑定必需 | 电脑端访问绑定接口的共享密钥，请使用足够长的随机字符串 |

该密钥需要与电脑端环境变量 `LYNK_BIND_DEVICE_KEY` 或命令行参数 `--device-key` 的值完全一致。**不要将真实密钥提交到 Git 仓库。**

### 运行期业务配置

以下内容由用户在小程序内填写，不需要写进源码：

- **SMTP 邮箱配置**：通知页填写发件邮箱、授权码、收件邮箱。
- **激励视频广告位**：管理员在管理页配置。
- **任务执行时间**：用户在首页或定时任务面板设置。

## 二、部署云函数

```bash
# 安装依赖
cd cloudfunctions/lynkApi
npm install

# 回到仓库根目录后部署
cd ../..
tcb fn deploy lynkApi --force --dir cloudfunctions/lynkApi
```

也可以直接使用仓库中的云开发配置：

```bash
tcb deploy
```

部署后检查：

1. 云函数 `lynkApi` 部署成功。
2. `LYNK_BIND_DEVICE_KEY` 已按需配置。
3. `config.json` 中三个定时触发器已生效。
4. 云数据库具备读写权限，且生产环境建议仅允许云函数访问。

### 主要数据库集合

业务数据按微信 OpenID 隔离，常见集合如下：

| 集合 | 用途 |
| --- | --- |
| `lynk_config` | 领克登录凭据与账号信息 |
| `lynk_state` | 凭据状态、任务执行记录、失败熔断信息 |
| `lynk_schedule` | 各类任务执行计划 |
| `lynk_notice` | 首页公告 |
| `lynk_auth` | 用户授权与有效期 |
| `lynk_auth_log` | 授权变更记录 |
| `lynk_settings` | SMTP、隐私同意及其他用户设置 |
| `lynk_bindings` | OpenID、领克账号与电脑设备的绑定关系 |
| `lynk_bind_codes` | 一次性设备绑定码 |

具体集合由云函数按业务需要创建或访问。请勿在本地工具或脚本中直接修改生产数据库。

## 三、配置 HTTP 网关（使用电脑绑定时）

电脑端通过云函数 HTTP 网关访问 `lynkApi`。在腾讯云开发控制台创建或确认网关路由：

- 路由路径：`/lynkApi`
- 转发目标：云函数 `lynkApi`
- 跨域：按实际端到端访问需求配置

部署后，将网关完整地址填入电脑端的 `DEFAULT_CLOUD_HTTP_URL`，或通过以下方式传入：

```cmd
set LYNK_CLOUD_HTTP_URL=https://你的网关地址/lynkApi
set LYNK_BIND_DEVICE_KEY=你的设备密钥
```

## 四、运行小程序

1. 用微信开发者工具导入仓库根目录。
2. 填入自己的小程序 AppID。
3. 确认 `miniprogram/app.js` 中 `ENV_ID` 指向已部署云函数的环境。
4. 编译预览，完成登录、隐私同意和账号配置。
5. 测试无误后上传代码，在微信公众平台选为体验版或提交审核。

> 请同时维护隐私说明、平台要求的用户隐私保护指引与材料。公开上架前，应自行确认账号登录、凭据处理、广告和用户注销等流程符合平台规范。

## 五、电脑端绑定

电脑端有两种模式：

1. **导出 HAR**：将本机登录态导出为 HAR 文件，再在小程序中导入。
2. **设备同步绑定**：电脑生成 8 位绑定码，在手机小程序确认后自动上传绑定所需凭据，不需要导出完整 HAR。

快速开始：

```cmd
cd desktop
python lynk_bind_ui.py
```

命令行绑定：

```cmd
python lynk_mp_har.py --bind --agree-desktop --no-pause ^
  --cloud-url https://你的网关地址/lynkApi ^
  --device-key 你的设备密钥 ^
  --device-name "我的电脑"
```

绑定流程：

```text
电脑扫描本机微信登录态
        ↓
云端 createBindCode 生成 8 位绑定码（15 分钟有效）
        ↓
手机小程序「电脑设备同步绑定」输入绑定码并确认
        ↓
电脑端检测确认状态并 submitBoundCredential
        ↓
云端探测/续期凭据、补全 userId、保存账号并核销绑定码
```

如果内存中暂时没有直接恢复 userId，电脑端仍会继续提交；云端会用有效 token 或 refreshToken 调用领克用户信息接口补全。只有云端也无法获得账号信息时才返回 `NO_LYNK_USER_ID`。

完整参数、HAR 导出和打包说明见 [`desktop/README.md`](desktop/README.md)。

## 定时任务与凭据续期

`cloudfunctions/lynkApi/config.json` 注册了三个定时触发器：

| 触发器 | Cron | 用途 |
| --- | --- | --- |
| `dailyTaskTimer` | `0 */10 * * * * *` | 每 10 分钟检查任务计划，执行到期任务与延迟补跑 |
| `tokenCheckTimer` | `0 */10 * * * * *` | 每日 09:00 检查授权不足 3 天提醒 |
| `cleanupTimer` | `0 0 3 * * * *` | 每日 03:00 清理过期临时数据 |

凭据续期逻辑：

- 没有独立的定时保活任务；续期统一由 `lib/lynk/auth.js` 的 `ensureToken` 在业务链路中被动完成。
- 每次执行任务或查询状态前先探测当前 token；仅在 token 失效且持有 refreshToken / deviceId 时调用刷新接口。
- 续期成功后写回新的 `token`、`refreshToken`、`expireAt`、`refreshExpireAt`，使库内有效期与服务端保持一致。
- 刷新令牌失效时记录原因并触发凭据熔断（熔断至当日北京时间 24:00），需重新登录或导入凭据。

## 本地检查

仓库提供只读检查脚本：

```bash
node scripts/check-action-contract.js
node scripts/check-page-behaviors.js
node scripts/smoke-readonly.js ./your-login.har
```

`smoke-readonly.js` 会读取本地 HAR 文件。请仅使用自己的测试数据，不要把真实凭据文件、运行结果或日志提交到仓库。

## 常见问题

### 1. 电脑绑定提示 `NO_LYNK_USER_ID`

说明电脑端与云端都没有从当前凭据中获得领克账号 ID。先确认：

- 电脑微信已打开「领克汽车」小程序，并刷新过登录态；
- 使用的是最新版电脑端程序；
- token 或 refreshToken 未过期；
- 如果仍失败，重新登录小程序后再生成绑定码。

### 2. 电脑绑定一直等待确认

电脑端已生成绑定码，但手机端尚未确认，或确认太晚。请在 15 分钟内到小程序「电脑设备同步绑定」输入 8 位码并完成隐私确认。一个绑定码只能使用一次。

### 3. 绑定提示 `TOKEN_INVALID` 或续期失败

token 与 refreshToken 可能都已失效，或 refreshToken 已被其他登录流程轮转。重新打开电脑微信中的「领克汽车」小程序完成登录，再重新绑定。

### 4. 手机号显示为 `138****8000`

这是展示层脱敏，数据库仍可保存完整手机号。历史 HAR 若在旧版本解析时已经丢失明文，需要重新导入一次才能补全。

### 5. 登录凭据什么时候续期

执行每日任务或查询状态时才会续期：先探测当前 token，失效且持有 refreshToken / deviceId 时自动换发并写回新有效期；没有独立的定时保活任务。

## 安全与隐私

- 本仓库不包含真实登录凭据、token、refreshToken、手机号、OpenID、邮箱、SMTP 授权码、广告位 ID、设备密钥或云环境 ID。
- 源码中的公开客户端标识仅用于协议交互；生产配置请通过自己的环境变量、云开发控制台或本地未跟踪文件管理。
- `session.json`、`.lynk_bind_state.json`、`*.har`、`dist*/` 等文件已被 `.gitignore` 忽略，其中可能包含敏感信息，请勿上传或分享。
- 不要将真实凭据放进 Issue、截图、日志、测试脚本或提交记录。
- 如果密钥或凭据意外泄露，请立即在相应平台作废、重置或重新登录。

## 免责声明

本项目仅供学习与技术研究使用。使用者应自行评估代码质量、平台规则、接口稳定性与数据安全风险。因使用、部署或修改本项目产生的任何后果由使用者自行承担。
