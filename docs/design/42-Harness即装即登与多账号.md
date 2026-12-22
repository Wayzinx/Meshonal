# 42. Harness 即装即登、模型发现修正与多账号

> 状态：第一期（Hub 本机）与第二期（远端绑定设备挂起安装 / 密钥下发 / 设备码与 BROWSER 截获登录 / 按设备探测与列模型）均已实现。
> 来源：2026-12 用户反馈。TRAE CLI 只能选默认、Antigravity 没有模型可选、DeepSeek Harness 用不了、Claude Code 没走 cca pro / max；"直连 API（内置）"不需要；没装的 harness 不该只写"不可用"，而应能直接在绑定的机器上装好，用户只需登录或填 Key。
> 调研：multica、persona、collie、magpie 的 agent 接入方式（§8）。

## 1. 结论

| 问题 | 根因 | 处理 |
| --- | --- | --- |
| TRAE CLI 只能选默认 | 当时那台 Hub 由别的 agent 以临时 HOME 拉起，TRAE 没登录；`traecli debug models` 未登录时**成功退出但返回空数组**，空列表被当成功写进 6 小时缓存 | 适配器：两条命令都空就报"多半还没登录"；服务端：自带模型列表为空一律按失败处理（30 秒后重试），不写缓存 |
| AGY 没得选 | ACP 适配器没有 `listModels`，`modelOverride` 写死 false；但运行时已经能用 `session/set_config_option` 切模型 | ACP 适配器在临时目录建空会话，读 `configOptions` 里的 model / thought_level（老式 `models.availableModels` 兜底），声明了 `session/close` 就关会话；运行时只有老式字段的 agent 用 `session/set_model` |
| DeepSeek Harness 用不了 | 没有凭据：`MISSING_CREDENTIAL`（官方路由缺 `DEEPSEEK_API_KEY`）或 `ACCOUNT_SIGN_IN_REQUIRED`（账号路由没登录）；界面直接贴原始 JSON | 报错转成人话；设置页可给 DeepSeek 填 Key；填了 Key 的运行通过临时 patch 切到 `deepseek-official` 路由（实测：本机 headless profile 默认走账号路由，单设环境变量会被忽略） |
| Claude Code 没走 cca | 适配器直接 spawn `claude` 二进制，绕过了用户 shell 里的 `claude` / `cca` 包装（出口代理与 IP 校验都在包装里） | 每个 cca 账号注册成一个 harness 变体，经交互 shell 里的 `cca <name>` 启动（§4） |
| "直连 API（内置）"不需要 | — | 退出目录、选择器和搭配矩阵；执行注册表保留，只为兼容显式写了 `harness: native` 的旧配置 |
| 其他 harness 只写"不可用" | 只探测 PATH，没有安装与登录的路径 | 设置页按状态给操作：未安装 → 一键安装，待登录 → 登录命令 / 填 Key（§3） |

## 2. 状态模型

每台机器 × 每个 agent 一个状态（第一期只有 Hub 这台机器）：

| 状态 | 判定 | 设置页 |
| --- | --- | --- |
| `ready` | 可用性探测通过 | "可用"，操作里留一个钥匙图标（账号与 Key） |
| `missing` | 探测失败且原因是找不到命令（ENOENT 等） | 状态格就是"安装"按钮；没有可用配方时写"需手动安装"并给说明 |
| `installing` | 有进行中的安装任务 | "安装中"，行下滚动最后几行日志 |
| `needs_login` | 能启动但 `ownReady === false` | 状态格是"待登录"按钮，打开账号对话框 |
| `error` | 其他探测失败 | 保留原有"不可用 + 原因" |

## 3. 安装、登录与密钥（第一期，Hub 本机）

**配方表**（`packages/harness/src/agent-setup.ts` 的 `AGENT_SETUP`，Hub 与设备端共用）：每个 agent 的可执行文件名、安装配方、可填的密钥、登录命令。

- 安装配方按顺序取第一个可用的：
  1. **npm**：装进 Meshonal 自己的前缀 `~/.meshonal/agents`（`MESHONAL_AGENTS_DIR` 可改），不碰全局 npm，也不要 sudo；
  2. **厂商脚本**：只有没有 npm 包的才用（Cursor、Antigravity）。先下载到临时文件（≤ 2 MiB）再执行，不在 shell 里 `curl | sh`，下载失败或被截断时不会执行半截脚本；
  3. **uv**：Kimi CLI。
- 包名在 2026-12-03 核对过 npm：`@anthropic-ai/claude-code`、`@openai/codex`、`@google/gemini-cli`、`@qwen-code/qwen-code`、`opencode-ai`、`@earendil-works/pi-coding-agent`（`@mariozechner/...` 已废弃）、`@deepseek-ai/dsh`。厂商脚本地址都返回 200。TRAE CLI 没有公开安装包，只给手动说明。
- **只按 agent id 选表里的配方执行**，不接受任何地方传来的命令。安装要 owner 点按钮、写原因（进审计）；后台执行，10 分钟超时，日志脱敏后保留最后 300 行；装完跑 `<bin> --version` 验证，再清掉可用性缓存让目录重新探测。
- **PATH**：agent 进程的 PATH 是"原 PATH + Meshonal 安装目录 + 存在的常见用户级目录（`~/.local/bin`、`~/.npm-global/bin`、`~/.bun/bin`、`/opt/homebrew/bin`、`/usr/local/bin`）"。原 PATH 在前，用户自己装的版本优先。Hub 常由 launchd 拉起，PATH 里本来没有 `~/.local/bin`。

**密钥**：存进已有的本机密钥库（`~/.config/takt/secrets.json`），名字**按 agent 隔开**：`TAKT_<HARNESS>_<ENV>`，例如 `MESHONAL_DSH_DEEPSEEK_API_KEY`。运行时只注入给这个 agent，变量名还原成它自己读的那个（`DEEPSEEK_API_KEY`）。这样 provider 用的 `ANTHROPIC_API_KEY` 不会把 Claude Code 从订阅悄悄切到按量计费。

**登录**：给出在这台机器上要运行的命令（`claude auth login`、`codex login --device-auth`、`NO_OPEN_BROWSER=1 cursor-agent login`、`traecli login` 等）和一句提示；登录完点"我已登录，重新检测"，会强制重探一次（和"测试"同一个接口）。

**生效时机**：运行时的适配器只在配置变化时重建，而填 Key、装 agent 都不改配置。所以适配器的 `env` 改成 getter，每次调用现读密钥库和 PATH；DeepSeek 的探测缓存键带上 env 指纹。刚装好、刚填完，下一次调用就生效。

**接口**（都在 `/api/space/runtime/` 下，写操作按既有规则要求 owner）：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/space/runtime/agents` | 这台机器的 agent 状态、可用配方（给人看的命令）、可填的密钥（只回是否已填）、登录命令、最近一次安装任务 |
| POST | `/api/space/runtime/agents/:harness/install` | `{ reason }`；同一个 agent 正在装时返回那一份 |
| GET | `/api/space/runtime/agents/jobs/:id` | 安装进度与日志 |
| PUT / DELETE | `/api/space/runtime/agents/:harness/keys/:env` | `{ value?, reason }`；只认配方表里登记的变量 |

响应类型暂定义在 `packages/server/src/agent-setup.ts` 与 `packages/web/src/api/agent-setup.ts`（同设备接口的做法），见 §7 的协议变更请求。

## 4. Claude Code 多账号（cca）

用户的 `cca` 约定：账号目录（`$CLAUDE_ACCOUNTS_DIR`，默认 `~/.claude-accounts`）里每个账号有 `<name>.token`（OAuth 订阅）或 `<name>.env`（网关），外加 `<name>.config`（作 `CLAUDE_CONFIG_DIR`）。OAuth 账号由 `cca` 先做出口 IP 校验、再挂代理；网关账号不走代理。

- **发现**：只看文件名，不读内容。每个账号注册成 `claude-code.<name>`（例如 `claude-code.pro`、`claude-code.max`），名字是"Claude Code · pro"。各自有熔断，能互相做降级（例如 max 限流时降到 pro）。
- **启动**：`$SHELL -ic 'cca "$@"' cca <name> <takt 的参数>`。必须用交互 shell 才能加载到 `cca` 函数；提示词照旧走 stdin（实测能完整穿过）；超时按进程组回收。**不读令牌、不自己挂代理**：绕过 `cca` 直接塞令牌，请求会从别的出口出去，也就绕过了用户自己的 IP 校验。
- **能力**：账号变体不能改接别家 API（`cca` 网关模式会导出自己的 `ANTHROPIC_BASE_URL`，把注入的地址盖掉），`customProvider: false`，只列自带模型（opus / sonnet / haiku）。
- **开关**：`MESHONAL_CLAUDE_ACCOUNTS=off` 关闭发现；测试统一关闭，免得开发机上的账号混进注册表。
- **实测（2026-12-03）**：两个账号经 `cca` 的 `--version`、`--help`（列模型）都通过；`claude-code.pro` 用 haiku 跑一句"Reply with exactly: OK"返回 OK，session 与 usage 解析正常。

已知：原来的 `claude-code`（直接 spawn `claude` 二进制）照旧保留，它不经过用户的 shell 包装。用 cca 的用户应改选账号变体，或把默认路由指过去。

## 5. 模型发现修正

- **空列表不是结果**：服务端 `ModelCatalog.harness` 拿到空数组时按失败处理（"没有列出任何自带模型：多半还没登录"），不写缓存，30 秒后可重试。
- **TRAE**：`debug models` 为空时退回 `models`，两边都空就报未登录。模型 id 保持用 `slug`：这正是 `traecli models` 对外列出的名字（`config_name` 是内部名）。2026-12-03 实测服务端排队到第 237 位，没能端到端确认按 slug 选模型可用。
- **ACP**：见 §1。已在本机 Antigravity ACP Server 1.5.22 上核对：8 个模型、4 个思考档（low / medium / high / xhigh）。

## 6. 第二期：绑定的远端设备上安装与登录

借 multica 的"挂起请求"模式，复用 Link 已有的 poll：

1. **设备上报**：`DeviceAgentCapability` 增加 `state`（同 §2）、`installable`（配方种类）、`keys`（变量名与是否已填）。设备端探测已经补上了 §3 的用户级目录（`worker-agents.ts`）。
2. **下发**：Web 对某台设备上的某个 agent 点"安装" / "填 Key"，Hub 记一条挂起请求；设备下次 poll 时取走，响应里只带 `{ kind: 'install' | 'set-key' | 'probe', agent }`，**不带命令**；设备按自己内置的同一张配方表执行。
3. **进度**：复用 `/events` 回报安装日志，结束后设备立即重探并在下一次 poll 上报新能力。
4. **密钥**：经 Link 通道下发一次，写进设备本机密钥库（0600），只注入给对应 agent；Hub 不留存。
5. **登录**：Codex 的 `--device-auth`、Cursor 的 `NO_OPEN_BROWSER=1` 由设备执行，把网址和设备码转发到网页；Claude 照 magpie 的做法，在账号自己的配置目录里跑 `claude auth login`，用 `BROWSER` 截获登录链接，网页上回贴 code。
6. **按设备列模型**：挂起请求的一种，结果按（设备, harness, 账号）分别缓存。

**谁来装、谁来登录（2026-12-22）**：登录态属于机器，由管这台机器的人操作一次，处处能用。

| 设备 | 谁能装和登录 | 在哪里 | 接口 |
| --- | --- | --- | --- |
| 空间共享设备 | 空间 Owner，要写原因并进审计 | 空间的「设备」页 | `/api/space/devices/:nodeId/agents/:harness/{install,login,probe,keys/:env}` |
| 自己账号下的设备 | 机主本人，不问原因 | 「我的设备」里点没登录的 Agent，或菜单「安装与登录 Agent」 | `/api/me/devices/:nodeId/agents/:harness/{install,login,probe,keys/:env}` |
| 借来的设备 | 只有机主；空间这边只读 | — | — |

两组接口共用 `packages/server/src/device-setup-routes.ts`，设备端走同一套挂起请求。

## 7. 协议变更请求

| 位置 | 变更 | 原因 |
| --- | --- | --- |
| `packages/core/src/api.ts` | 新增 `AgentSetupState`、`AgentSetupInfo`、`AgentInstallJob`、`AgentSetupView` 及 §3 的路由 | 第一期先在 server / web 各定义一份，进协议后去重 |
| `packages/core/src/types.ts` `DeviceAgentCapability` | 增加 `state?`、`installable?`、`keys?`（第二期） | 设备卡片和设置页要能按状态给操作 |
| Team worker 协议（`/poll` 响应） | 增加 `setup?: { id, kind, agent }`（第二期） | 挂起请求下发 |

## 8. 调研摘录（只借思路）

- 四个项目都**不替用户执行 agent 安装**，只给复制按钮；persona 安装它自己的组件时固定版本、校验 sha256、装到用户目录、点按钮才装、后台任务加轮询。本设计照此执行，并按 agent id 只执行内置配方。
- 登录状态：persona 用 `claude auth status --json` 和 `codex login status`；其余按报错文本归类。
- 列模型：multica / persona 各用 agent 自己的命令或协议实时列；agy 遇到未知模型 id 会静默空跑，所以不做静态兜底列表，运行前也只设会话报出来的选项。
- 多账号：persona 按 `CLAUDE_CONFIG_DIR` 区分账号，并发现 shell 函数形式的启动器；multica 的自定义运行时带 `command_name + fixed_args`，列模型时同样经过这个包装。
- 不借：magpie 的订阅池化、借用别家 OAuth client、改写用户全局 agent 配置；multica 不经确认就往宿主装第三方包。
- 许可：multica 是 Apache-2.0 加附加条款（源码可见）；persona、collie、magpie 是 MIT。本仓库没有复制它们的代码。
