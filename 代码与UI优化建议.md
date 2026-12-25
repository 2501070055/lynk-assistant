# 代码质量与 UI 优化建议（基于当前 master 体检）

> 体检范围：`cloudfunctions/lynkApi`（5832 行）+ `miniprogram`（6740 行），共约 1.26 万行。
> 本文只给建议与收益评估，**未改动任何代码、云函数或数据库**。

## 一、体检概览

| 维度 | 现状 | 主要问题 |
| --- | --- | --- |
| 云函数 | `lynk.js` 2315 行、`index.js` 943 行、`timer.js` 566 行 | 单文件过长；六任务领域层存在同构模板重复；历史兼容接口残留 |
| 前端 | `index.js` 744 行、`config.js` 700 行、`notice.js` 429 行、`app.wxss` 537 行 | 页面级重复逻辑与样式；组件覆盖不全；前后端 action 无契约校验 |
| 前后端契约 | 前端调用 60 个 action，云端注册 58 个 | 6 个前端接口云端不存在（调用必报 `BAD_ACTION`） |
| UI 样式 | 7 页 + 4 组件 | 多个 class 在全局、页面、组件三处重复定义，存在覆盖冲突风险 |

---

## 二、云函数优化（收益从高到低）

### P0-1 清理死接口与历史包袱（低风险，立刻可做）

`miniprogram/utils/api.js` 中有 **6 个 action 云端未注册**，调用必然返回 `BAD_ACTION`：

`refresh`、`parseHar`、`runTask`、`runAll`、`saveEmail`、`getEmail`

反向有 4 个云端 action 前端不直接调：`login`、`recordPrivacyConsent`、`withdrawPrivacyConsent`（由隐私流程/内部调用）、`__timer`（诊断入口，应保留）。

**建议**：删除前端 6 个死封装；在 `utils/api.js` 顶部维护一份 `ACTION_WHITELIST`，并用脚本对 `lib/actions.js` 做一致性校验，避免以后再出现「前端调了云端没有的 action」。

### P0-2 抽取统一每日任务执行模板（减少约 90 行重复）

`lib/tasks.js` 的 `doShare` / `doPartnerClockin` / `doComment` 三段几乎完全同构：

```
getReadyConfig → 本地当日幂等（lastXxxSuccessDay + xxxTask.ok）→ lynk.xxxFlow
→ updateCred → 成功写 xxxTask + xxxHistory（同日去重、slice(0,59)）→ 失败写 lastXxxFail
```

**建议**：抽一个 `runDailyTask(oid, spec)`，spec 声明 `taskKey`、`flow`、`buildCred`、`extraEntryFields`、`failCode`，三个函数各缩减到 10~15 行。好处不只是少写代码，更重要的是**幂等、历史截断、凭据回写、失败记录这四件事以后只需改一处**，避免六个任务行为逐渐漂移。

### P0-3 统一凭据构造与日期集合工具（减少约 40 行重复）

- `lib/sign.js` 定义了 `credOf(cfg)`，但 `lib/tasks.js` 三处手写展开 `{ token, refreshToken, deviceId, expireAt, source }`，而 `ctx.credOf` 已注入（coupon.js 已在用）。直接改用 `ctx.credOf` 即可。
- `signDays` 的「去重 + 排序 + 截断 400」在 `lib/sign.js` 里出现 4 次（recordSignDay、backfillSignDays、getSignMonthCalendar、supplementInternal）。抽 `mergeDays(existing, additions, limit = 400)`。
- `TOKEN_INVALID → markCredInvalid` 的判断在多个 lib 模块重复，可统一为 `handleFlowResult(oid, r)`：负责 `updateCred`、`markCredInvalid`、`fail` 三件事。

### P1-1 合并定时任务的执行包装（减少约 30 行）

`lib/timer.js` 335~368 行的 `runShareForUser` / `runPartnerForUser` / `runCommentForUser` / `runSupplementForUser` / `runCouponForUser` 是五个几乎一样的 try/catch 包装，可收敛为 `safeRun(fn, oid, errMsg)` 加一张任务表，定时触发逻辑保持不变。

### P1-2 消除小程序凭据下打卡/评论的无效 bearer 试探 ✅ 已落地

原实现 `partnerCall` 固定先按 `bearer` 发一次、鉴权失败再按 `bare` 重发，小程序裸 token 时第一次必然失败。

**已实施**：`partnerCall` 改为按 `tokenStyleOf(token)` 决定首选形态——裸 token 直接 `bare` 首发，仅鉴权失败才回退 `bearer`；APP bearer 行为不变。六个任务在小程序凭据下全部「一步直达」，减少请求量并降低触发风控的概率。

### P1-3 拆分 `lynk.js`（2315 行，长期维护收益最大）

`lynk.js` 同时承担网关签名、登录与续期、探测、签到、分享、打卡、评论、补签、领券、状态聚合。建议按域拆分为 `gateway.js`（签名/请求/错误判定）、`auth.js`（登录/续期/探测）、`flows/*.js`（六个任务各一文件）、`status.js`，`lynk.js` 退化为统一导出入口。

**前提**：先补一层回归冒烟脚本（见第五节），保证拆分前后每个 flow 的入参、出参、凭据回写完全一致。**不建议在没有回归保护时一次性大拆。**

### P2 统一错误码与提示文案

`errors.js`、`response.js`、`lynk.js:friendlyTokenMessage` 各有各的码与文案。建议集中一张 `ERROR_CODE → 中文提示 + 是否可重试` 映射表，前端按 code 决定「提示重导凭据 / 提示稍后重试 / 直接展示服务端原话」，减少页面里零散的 `wx.showModal` 文案。

---

## 三、前端代码优化

### P0 抽取页面公共行为（Mixin 或 BasePage）

7 个页面里反复出现 `requireLogin()`、`withPrivacyConsent(...)`、加载态防重入、`wx.showModal` 错误提示、成功后 `onShow()` + `app.emit('configChanged')`。建议抽 `utils/page-base.js`，统一：

- `guard(action, fn)`：登录门禁 + 隐私同意 + 防重入 + 统一报错
- `runTask(actionName, payload)`：loading、成功 toast、刷新控制台、失败弹窗一站式

这样每个页面只保留业务差异，`config.js`（700 行）和 `index.js`（744 行）预计可各减 100~150 行。

### P1 拆分超大页面逻辑

- `config.js`：把「短信登录」「HAR 导入」「展示框编辑」拆成 3 个 behavior 或独立组件；当前 HAR 解析与导入就占了 300+ 行。
- `index.js`：把「控制台聚合刷新」「日历交互」「任务点击」「定时设置」拆成 behaviors。
- `notice.js`（429 行）：邮箱配置与开关监听可抽成公共设置表单组件。

### P1 明确前后端 action 契约

在 `utils/api.js` 里建立 action 清单并与云端 `lib/actions.js` 做脚本比对（可放在提交前检查或简单 Node 脚本）。这是「减少重复工作量」最划算的机制之一：以后新增/删除 action 不会再出现两边不同步。

---

## 四、UI 与样式优化

### 现状：样式类多处重复定义

| 样式类 | 重复定义位置 | 风险 |
| --- | --- | --- |
| `.task-row` | `app.wxss`、`index.wxss`、`notice.wxss`、`components/task-row/index.wxss` | 组件内外互相覆盖，任务行样式易漂移 |
| `.card` | `app.wxss`、`config.wxss`、`index.wxss`、`notice.wxss` | 四套卡片圆角/间距可能不一致 |
| `.decl-item` | `admin.wxss`、`declaration.wxss`、`mine.wxss` | 声明列表重复三份 |
| `.auth-user` / `.auth-admin-head` | `admin.wxss`、`mine.wxss` | 用户信息卡两套实现 |
| `.modal` | `admin.wxss`、`mine.wxss` | 弹窗样式两套 |
| `.ui-switch` | `app.wxss`、`notice.wxss` | 开关样式被页面覆盖 |
| `.history-badge` | `index.wxss`、`history-panel/index.wxss` | 历史徽标重复 |

WXML 中 `btn` 出现 48 次、`card` 36 次、`ant-kv` 17 次、`btn-row` 16 次、`ant-alert` 13 次，说明页面骨架高度同构。

### 建议 1：收敛样式唯一来源

- `app.wxss` 只保留**设计令牌**（颜色、圆角、字号、间距、阴影）与**原子类**（`.card`、`.btn`、`.ant-kv`、`.ui-switch`、`.ant-alert`、`.row-between`）。
- 页面 wxss 删除与全局同名的重定义，只写页面特有布局；组件样式通过 `styleIsolation` 隔离，不再在页面里覆写组件内部 class。
- 预计可减少 150~250 行 CSS，并消除「改一处样式、另外两页没变」的问题。

### 建议 2：补 4 个通用 UI 组件

现有 4 个业务组件（task-row / sign-calendar / schedule-panel / history-panel）之外，建议补：

1. `section-card`：统一「标题 + 副标题 + 内容槽」，替换 36 处手写 `card / card-title / card-sub`
2. `setting-row`：统一「标签 + 说明 + 开关/输入/按钮」，替换散布在通知页、账号页、我的页的设置项
3. `state-badge`：统一「已完成 / 待执行 / 失效 / 授权不足」徽标
4. `feedback-bar`：统一顶部提醒（失效红条、隐私提示、公告条），避免每页各写一套 `ant-alert`

### 建议 3：统一交互细节

- 所有耗时操作统一 `loading + 防重入`（现在各页 `harParsing` / `harImporting` / `submitting` 命名与处理各不相同）。
- 统一成功/失败反馈规范：轻操作用 toast，需用户决策或含服务端原始原因用 modal；错误文案优先展示云端 `msg`，不自己造一套。
- 账号页已做的「简化字体、避免换行」规范（24rpx 切换项、22rpx 说明、不折行）可提炼到全局，其他页面同步。

---

## 五、减少重复工作量的「机制」建议（一次投入，长期省力）

1. **Node 直调回归冒烟脚本**：利用现有 `har.js` + `lynk.js` 可直接本地 require 的特点，写一份只读冒烟（解析 HAR → `probeCredential` → `collectStatus` → `queryContinueInfo` → `fetchCouponCenter`），每次改云函数后先跑，不真改账号状态。这是拆分 `lynk.js` 前的必要安全网。
2. **前后端 action 契约检查**：如上，一条命令核对 60 个前端调用与 58 个云端注册。
3. **任务模板与字段字典**：把六任务的 `taskKey`、历史字段名、幂等字段名、失败码集中在一张 `task-spec.js`，前端 `dashboard-format.js` 与后端 `dashboard.js` 共用同一份语义（目前前后端各维护一套任务顺序与状态文案）。
4. **文档单一来源**：目前已有 `小程序功能与结构说明.md`、`登录凭据运行说明.md`、`可行性方案-微信手机号一键登录领克.md`，建议建立一个索引或合并重复段落，避免每次改动要同步改多份文档。

---

## 六、推荐执行顺序（每步都可独立验证、随时可停）

| 阶段 | 内容 | 风险 | 预计收益 |
| --- | --- | --- | --- |
| 第 1 步 | 清理 6 个死接口 + action 契约检查脚本 | 极低 | 消除必然报错，防再次不同步 |
| 第 2 步 | `lib/tasks.js` 抽 `runDailyTask` + `ctx.credOf` + `mergeDays` + `handleFlowResult` | 低 | 减约 130 行，六任务行为统一 |
| 第 3 步 | `partnerCall` 按 `mini` 裸 token 优先 | 低 | ✅ 已完成：小程序 HAR 每次打卡/评论少一次无效请求 |
| 第 4 步 | CSS 唯一来源治理 + 4 个通用 UI 组件 | 中低（需逐页回归视觉） | 减约 200 行 CSS，UI 一致性显著提升 |
| 第 5 步 | `page-base.js` + 拆分 config/index 大页面 | 中 | 前端减约 250 行，新增功能更快 |
| 第 6 步 | 补冒烟脚本后，再拆 `lynk.js` | 中高 | 2315 行巨文件可维护化 |

**红线**：第 1~3 步不碰数据库结构、不改六任务对外契约、不改已验证的 token 形态分派规则；第 4~6 步每完成一步都用 `cli preview` 验证编译与视觉，云函数部署后跑一次只读冒烟再发布体验版。
