# 电脑端工具：微信小程序内存扫描 / 电脑设备同步绑定

> 个人学习项目，非领克官方应用，与领克汽车无任何关联。仅用于读取**本机自己的**微信小程序登录态，请遵守平台规则与领克服务条款，勿用于他人设备或账号。

本目录是助手小程序「电脑设备同步绑定」对应的 Windows 电脑端工具源码，仅使用 Python 标准库：

- 扫描电脑微信中「领克汽车」小程序进程内存，恢复当前登录态（提供导出 HAR 与联动绑定两种模式）；
- 联动绑定：本机生成 8 位一次性绑定码，在手机小程序「电脑设备同步绑定」页确认后，自动把凭据上传并绑定到当前微信身份；
- `refresh_token.py`：已导出凭据的 refreshToken 保活脚本（到期前 4 天续期一次）。

## 目录结构

```
desktop/
├─ lynk_mp_har.py        内存扫描、HAR 导出、电脑绑定主逻辑（仅标准库）
├─ lynk_bind_ui.py       图形界面版（本地 127.0.0.1 服务 + 浏览器窗口）
├─ lynk_bind_entry.py    图形界面 / 命令行统一入口（打包用）
├─ refresh_token.py      refreshToken 保活脚本（--har / --keep-alive / --watch）
├─ build/                PyInstaller 打包脚本（build_bind / build_bind_ui / build_win7）
└─ README.md
```

## 前置配置（仓库不含任何密钥）

| 配置 | 说明 |
| --- | --- |
| 云函数 HTTP 网关地址 | `lynk_mp_har.py` 中 `DEFAULT_CLOUD_HTTP_URL` 为占位值 `https://your-cloud-env-id.ap-shanghai.app.tcloudbase.com/lynkApi`，请替换为自己的云环境地址；也可用 `--cloud-url` 或环境变量 `LYNK_CLOUD_HTTP_URL` 指定 |
| 设备访问密钥 | 与云函数环境变量 `LYNK_BIND_DEVICE_KEY` 一致；电脑端通过环境变量 `LYNK_BIND_DEVICE_KEY` 或参数 `--device-key` 传入（源码中不内置真实密钥） |

云开发侧需就绪（三项缺一不可）：
1. 云函数 `lynkApi` 已部署含设备绑定与 HTTP 通道的版本；
2. 数据库已建集合 `lynk_bindings`、`lynk_bind_codes`；
3. HTTP 网关已配置指向 `lynkApi` 的路由，例如 `tcb gateway route add -e <envId> --path /lynkApi --target function:lynkApi`。

## 使用方式

### 1. 图形界面版（推荐）

```cmd
python lynk_bind_ui.py
```

打开后自动在 `127.0.0.1` 随机端口启动本地页面（无地址栏窗口），点击「开始绑定」即可：扫描内存 → 生成 8 位绑定码（15 分钟有效）→ 等待手机小程序确认 → 自动上传凭据并显示绑定结果；「仅导出 HAR」按钮保留原导出能力。

### 2. 导出 HAR（命令行）

```cmd
:: 默认在脚本同目录生成 lynk_mp_memory.har
python lynk_mp_har.py --har

:: 指定输出路径 / 等待小程序刷新登录态最多 120 秒
python lynk_mp_har.py --har --out D:\cap\lynk.har --wait 120
```

### 3. 电脑设备同步绑定（命令行）

```cmd
python lynk_mp_har.py --bind --agree-desktop --no-pause ^
  --device-key 你的设备密钥 --cloud-url https://你的环境地址/lynkApi ^
  --device-name "我的电脑"
```

| 参数 | 说明 |
| --- | --- |
| `--bind` | 启用联动绑定；默认不落明文 HAR 文件，显式加 `--out` 才额外导出 |
| `--cloud-url URL` | 云函数 HTTP 地址；默认取 `LYNK_CLOUD_HTTP_URL`，否则用代码中的占位常量 |
| `--device-key KEY` | 电脑设备访问密钥；默认取 `LYNK_BIND_DEVICE_KEY` |
| `--device-id ID` | 设备标识；默认由本机硬件信息稳定生成 |
| `--device-name NAME` | 设备名称；默认计算机名 |
| `--bind-timeout N` | 等待小程序确认的秒数，默认 900（与绑定码 15 分钟有效期一致） |
| `--agree-desktop` | 自动化调用时跳过终端隐私确认提示 |
| `--no-pause` | 结束时不等待回车 |
| `--har` | 以 HAR 导出模式运行（默认命令行模式为导出 HAR） |

绑定完整链路：

1. 本机扫描内存，恢复 `token` / `refreshToken` / `deviceId` / `userId` / `mobile`；
2. 调用云端 `createBindCode` 生成 8 位一次性绑定码（15 分钟有效，每设备每小时最多 10 个）；
3. 手机微信打开助手小程序 →「电脑设备同步绑定」，输入绑定码并同意隐私说明；
4. 电脑端每 3 秒调用 `submitBoundCredential`，检测到已确认即上传凭据（未上传整份 HAR）；
5. 云端探测凭据（token 失效时会用 refreshToken + deviceId 自动续期；userId 缺失时通过 `/auth/user/info` 补全），以领克 `userId` 哈希做唯一约束保存到当前 OpenID 并核销绑定码。

退出码：`0` 成功 / `3` 未找到登录态 / `4` 等待确认超时或绑定码过期 / `5` 云端拒绝或网络异常。

## 从内存恢复的内容

| HAR 部分 | 数据来源 | 找不到时 |
| --- | --- | --- |
| 请求体 `sessionKey` / `deviceModel` / `deviceId` / `appId` / `version` 等 | 内存中的 `mobile-login` 请求 JSON | 关键字段用空串或默认值补齐 |
| 请求头 `sweet_security_info` | 内存中的真实安全头 JSON | 按同字段模板生成占位值 |
| 响应体 `data.centerTokenDto` | 内存令牌对象（按 `expireAt` 取最新） | 必需，找不到直接报错退出 |
| 响应体 `data.centerUserInfoDto` | 完整登录响应 → 独立收集的 `centerUserInfoDto` 对象（按 `deviceId` / `mobile` 关联令牌）→ `"id"` / `"userId"` / `"login_id"` / `"distinct_id"` 字段 → 内存数字串统计 | 未知字段置 `null` / 空串 |

登录响应可能已被小程序回收，工具会用内存令牌对象重组同结构响应；建议在刚打开/刷新「领克汽车」小程序登录态后 10 分钟内使用。绑定模式下即使内存未直接恢复 `userId`，云端也会用有效 token 探测补全。

## refreshToken 保活脚本

```cmd
:: 从已导出 HAR 初始化会话文件
python refresh_token.py --har your-login.har

:: 之后定期运行即可链式续期
python refresh_token.py

:: 只在 refreshToken 到期前 4 天续期一次（推荐，可配任务计划）
python refresh_token.py --keep-alive
```

## 打包成 exe

需要 Python 3.8 + PyInstaller（Win7 兼容请使用 Python 3.8.10 + PyInstaller 5.13.2，并在 `desktop/build/ucrt_win7/` 放置 Win7 兼容 UCRT DLL，非必需）：

```cmd
python build\build_bind_ui.py   :: 图形界面版（--noconsole）→ dist_bind_ui/LynkMPHar.exe
python build\build_bind.py      :: 命令行绑定版（--console）→ dist_bind/LynkMPHar.exe
python build\build_win7.py      :: HAR 导出控制台版 → dist_win7/LynkMPHar.exe
```

## 注意

- `session.json`、`.lynk_bind_state.json`、`*.har` 均含真实登录凭据或账号信息，已在仓库 `.gitignore` 中忽略，请勿提交或分享。
- 工具仅在本机读取当前微信登录态，不修改小程序；仅向云端发送绑定所需的凭据，不会上传整份 HAR 或系统代理。
- 全程不使用系统代理、不安装证书。
