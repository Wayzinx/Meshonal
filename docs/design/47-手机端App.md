# 47 手机端 App（iOS & Android）

> 状态：MVP-1 实施中（2026-12-07）。
> 承接：[44-内置登录与团队账号](44-内置登录与团队账号.md)、[46-管家与总管](46-管家与总管.md)（第三步「手机端」）、[DESIGN.md](../../DESIGN.md)。
> 参考（按既有约定：Orca / Persona 为 MIT，Herdr 为 Apache-2.0，Collie 无 LICENSE 只借交互思路，不复制源码）：
> - **Orca**：Expo / React Native 单代码库覆盖 iOS + Android、二维码扫码配对、后台推送与前台补拉；
> - **Collie**：移动优先信息架构——聚焦「选设备 + 选 Agent 对话 + 一键卡片处理」，不硬塞桌面重编辑器；
> - **Persona**：直连自托管 Hub、原生手感（安全区、触觉反馈、深浅主题跟随系统、凭证存系统钥匙串）；
> - **Herdr**：断线不丢上下文，二期可叠加 [40](40-常驻PTY运行时与外部会话热接管.md) 的常驻 PTY 实时终端接管。

## 1. 解决什么问题

[46](46-管家与总管.md) 已经补齐了个人管家、账号级设备与设备会话，但开发者离开电脑时仍无法顺手做三件事：

1. **随时跟个人管家或自己电脑上的 Agent 对话**：在通勤或离开工位时给 MacBook / 云开发机上的 Claude Code、Codex、Antigravity 下任务、看流式进度、随时打断。
2. **安全接入自托管 Hub**：桌面控制台依赖 `HttpOnly` Cookie 或本机 `127.0.0.1` 回环；手机通过局域网 / Tailscale / 公网 HTTPS 直连时，需要一套既不降低安全边界、又不用在手机上手动抄密钥或反复走网页 OAuth 的接入机制。
3. **退后台后不错过回复与待确认提案**：iOS / Android 切后台会挂起 SSE 长连接，需要可选推送唤醒与回到前台的增量补拉。

## 2. 结论与架构取舍

1. **客户端技术栈：Expo / React Native（`packages/mobile`）**
   - 一套 TypeScript 代码编译原生 iOS（iPhone）与 Android App，与仓库全栈 TS 统一；
   - 通过 TypeScript 路径映射仅做 `import type` 复用 `@meshonal/core` 协议类型，不引入后端运行时依赖；
   - **独立依赖隔离**：`packages/mobile` 不并入根 `package.json` 的 `workspaces`，单独维护依赖与 `package-lock.json`，避免 React Native / Metro 与 `@meshonal/web` 及后端 `tsc -b` 冲突。
2. **网络模式：直连自托管 Hub（HTTPS / 局域网 / Tailscale）**
   - Meshonal 本身已是 Hub + `meshonal-link` 架构（远端机器主动出站连 Hub），手机直连 Hub 即可零第三方中转完成全链路闭环，不做强依赖的云 Relay。
3. **认证与扫码配对：独立 Mobile Bearer 会话（`/api/mobile/*`）**
   - 沿用 [44](44-内置登录与团队账号.md) 的安全基线：服务端磁盘只存令牌 SHA-256 哈希（`<identityRoot>/mobile.json`，目录 `0700`、文件 `0600`，原子写入），绝不落盘明文；
   - 配对码仅存内存、一次性、5 分钟过期、192 bit 随机熵，兑换后立即作废；
   - 二维码载体采用 Deep Link URI：`meshonal://pair?hub=<url>&code=<code>&v=1`，既可由 App 内置相机扫码，也可由系统相机直接唤起 App，也支持手动输入 Hub 地址与配对码；
   - 令牌前缀固定为 `mt_`，通过 `Authorization: Bearer mt_...` 传输，与 `team-worker` 和 `steward/mcp` 令牌彻底隔离；
   - 配对码只能由电脑端（控制台会话 / 本机回环 / 身份网关）生成，手机令牌不能再签发配对码，避免泄露的令牌自我复制出吊销不掉的新会话；
   - **同时兼容两种部署模式**：
     - **已启用内置登录 / 身份网关**：手机会话严格绑定登录用户 ID，继续执行显式空间成员校验；管理员停用账号时手机令牌立即失效；
     - **本机单人模式（未启用内置登录）**：由本机 Web 控制台或 CLI 生成一次性配对码，手机扫码绑定到同一本机用户身份，既能访问个人管家与账号设备，又不向未配对的局域网设备敞开 API。
   - **手机怎么连到 Hub**（不改 [17](17-文件系统与沙箱.md) 的规则：非回环监听时控制台 API 必须有身份网关或内置登录）：
     - 本机单人模式下 Hub 保持默认回环监听，用 `tailscale serve --bg 4870` 或其他 HTTPS 反代把它暴露给手机。经反代进来的请求 Host 不是本机，没有手机令牌一律 401，只有 `/api/mobile/pair/exchange` 与带 `mt_` 令牌的请求可用；
     - 直接 `--host 0.0.0.0` 局域网监听须先启用内置登录（[44](44-内置登录与团队账号.md)），否则本机控制台也会被 401，无法生成配对码；
     - 身份网关模式下，网关要放行带 `Authorization: Bearer mt_...` 的 `/api/*` 请求和 `/api/mobile/pair/exchange`，手机 App 不会走网关的浏览器登录；
     - 优先用 HTTPS 地址：iOS ATS 与 Android 正式包默认拦截明文 HTTP。
4. **流式协议与前后台衔接**
   - 复用现有 SSE 接口 `GET /api/steward/threads/:id/stream`，使用自定义可中断流式解析器（兼容 React Native `XMLHttpRequest` 增量 `onprogress` 与标准 `fetch` ReadableStream 双通道，解决 RN 默认 `fetch` 不支持流式 `res.body.getReader()` 的坑）；
   - App 切后台时主动断开 SSE 省电，切回前台（`AppState === 'active'`）立刻重连并拉取一次线程详情（`mergeDetail`）补齐后台期间完成的回复与提案。
5. **可选推送（APNs / FCM via Expo Push 或自定义网关）**
   - 手机配对后可向 Hub 注册推送令牌（`PUT /api/mobile/push-token`）；
   - 管家回复完成、出错或生成待确认提案时，服务端异步派发推送（默认走 Expo Push Service，可通过 `MESHONAL_MOBILE_PUSH_URL` 指向自建推送网关，或 `MESHONAL_MOBILE_PUSH=off` 关闭）；
   - **隐私底线**：推送载荷只带标题、简短状态与 `{ threadId, kind }`，绝不发送代码 Diff、文件路径或完整对话正文。

## 3. 接口契约（`/api/mobile/*`）

沿用 [44](44-内置登录与团队账号.md) `/api/auth/*` 的先例，移动端配对与会话管理属于 Hub 级访问层，不侵入 `packages/core/src/api.ts`。

| 方法 | 路径 | 鉴权 | 说明 |
| :--- | :--- | :--- | :--- |
| `POST` | `/api/mobile/pair` | 已登录 / 本机回环 / 身份网关（手机令牌不可） | 生成一次性扫码配对码。请求体 `{ hubUrl?, deviceName? }` → `{ code, expiresAt, hubUrl, qrUri, userId }`（`no-store`） |
| `POST` | `/api/mobile/pair/exchange` | 免鉴权（凭一次性配对码） | 手机兑换令牌。请求体 `{ code, deviceName, platform: 'ios' \| 'android', appVersion? }` → `{ token, session, user, server }`（`no-store`） |
| `GET` | `/api/mobile/sessions` | 已登录 / Mobile Bearer / 本机 | 列出当前用户已配对的手机会话（脱敏，不含哈希） |
| `DELETE` | `/api/mobile/sessions/:id` | 已登录 / Mobile Bearer / 本机 | 吊销指定手机会话，立即失效 |
| `POST` | `/api/mobile/logout` | Mobile Bearer | 退出并吊销当前手机会话 |
| `PUT` | `/api/mobile/push-token` | Mobile Bearer | 注册或更新当前手机会话的推送令牌 `{ token, platform, provider: 'expo' \| 'apns' \| 'fcm' }` |
| `DELETE` | `/api/mobile/push-token` | Mobile Bearer | 清除当前手机会话的推送令牌 |

### 既有接口复用清单（MVP-1）

- `GET /api/identity` / `GET /api/server`：校验连通与身份；
- `GET /api/me/devices`：列出我的账号设备、在线状态、可用 Agent 与允许目录；
- `GET /api/steward/threads`、`POST /api/steward/threads`、`GET /api/steward/threads/:id`、`PATCH /api/steward/threads/:id`、`DELETE /api/steward/threads/:id`；
- `POST /api/steward/threads/:id/messages`、`POST /api/steward/threads/:id/stop`、`GET /api/steward/threads/:id/stream`；
- `POST /api/steward/proposals/:id/approve|reject|undo`（对话内嵌提案卡直接审批，避免切回电脑）。

## 4. 视觉与交互规范（节拍控制室 · 移动版）

严格遵循 [DESIGN.md](../../DESIGN.md)：

- **配色**：浅色暖纸（`#F6F4F0` / `#FEFDFA`）与深色石墨夜（`#151412` / `#1D1B19`）跟随系统或手动切换；主按钮用墨色（`#1D1A17` / `#ECE9E3`，*Ink Not Paint*）；节拍橙（`#D96B27` / `#E78D4B`）只用于品牌标、活跃刻度、实时脉动与等待状态提示（*Quiet Until Live*）。
- **MVP-1 四屏结构**：
  1. **配对与连接页（PairScreen）**：全屏相机扫码（识别 `meshonal://pair?...`）+ 粘贴配对链接 / 手动填写 Hub 地址与配对码 + 已连接 Hub 切换；
  2. **会话列表页（ThreadsTab）**：顶部搜索与置顶分组、新对话入口、每条会话清晰标注「管家」或「Agent · 设备」、回复中 / 出错 / 待确认提案状态点；
  3. **对话页（ChatScreen）**：
     - 新建会话前可弹出底部「跟谁对话」面板：选择个人管家，或某台在线设备上的可用 Agent、目录与工作方式（直接改 / 独立 worktree / 只读）；
     - 已有设备会话顶部锁定显示「设备 › Agent › 目录」与模式徽章；
     - 实时流式输出正文、可折叠思考摘要、工具调用动作行、可视化块与内嵌提案卡（支持一键批准 / 拒绝 / 撤销）；
     - 发送 / 停止打断按钮、触觉反馈、断线状态条与回前台静默补拉；
  4. **我的设备与设置页（DevicesTab & Settings）**：查看账号级电脑设备状态与可用 Agent（点选即开对话）、管理当前手机推送开关与已配对手机列表、主题切换、解绑退出。

## 5. 分期路线

- **MVP-1（本期实施）**：
  - 服务端：`MobileAuthStore`（QR 配对、Bearer 鉴权、会话吊销、推送令牌与可选 Expo/Webhook 推送派发）；
  - Web 控制台与 CLI：纯 TS 零依赖二维码生成器；账号页与「我的设备」抽屉增加「配对手机 App」二维码弹窗；CLI 新增 `meshonal mobile pair | ls | revoke`；
  - `packages/mobile`：完整 Expo / React Native（iOS + Android）工程，覆盖扫码配对、安全凭证存储（Keychain / Keystore）、个人管家与设备 Agent 流式对话、工具卡/思考/提案卡、设备列表与推送注册。
- **MVP-1 已知缺口**：表格 / 泳道 / 条形图 / 时间线 / 选择类可视化块与非追问类动作暂不渲染；推送需要 EAS projectId 与 FCM 凭据，Expo Go（Android）收不到远程推送；SSE 每次重连都会重放整段会话，超长会话的流量与内存尚未优化。
- **MVP-2（后续）**：跨空间「等我处理」收件箱（需求审批 / 澄清回答 / 风险卡）、空间总览与需求/运行只读追踪、产物与 Diff 阅读器。
- **MVP-3（后续）**：对接 [40](40-常驻PTY运行时与外部会话热接管.md) 的 `herdr` 常驻 PTY 实时终端视图 + 移动端快捷按键栏（Ctrl-C / Esc / Tab / 方向键）、语音输入与 iOS Live Activities。
