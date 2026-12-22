# 35. 多机设备池与混合 Agent 编排

## 1. 要解决的问题

Meshonal 此前已有两套独立能力，但尚未融合：

1. **远端设备接入（Team Hub / Link）**：支持用一次性配对码把 Mac / Linux 开发机以出站方式连上项目空间，但写死了单 harness（`codex`）、单槽位、固定单一工作目录、≤16 KiB 静态文本回执、无文件/产物同步，且只能由 `script` 节点或空间讨论「直接开发」调用，游离于核心 DAG 引擎和管家工具之外。
2. **本机多 Harness 与多 Agent 编排**：`packages/harness` 已支持 `claude-code`、`codex`、`pi`、`opencode`、`gemini-cli`、`cursor-agent`、`qwen-code`、`kimi-cli` 与 ACP v1 适配器；核心层已有全局/空间管家（Steward）→ 需求 Lead → DAG 引擎三层骨架，但执行只能落在 Hub 本机。

团队实际研发环境中，常见的是**多台异构机器（个人 Mac、构建 Mac Studio、云端 Linux 服务器）各自装着不同的已登录 Agent（Claude Code、Codex、Pi、Antigravity、OpenCode、Gemini CLI 等）**。平台需要解决四个核心问题：

- **统一设备池**：一台机器一次配对，自动发现并上报本机已安装的全部 Agent、协议形态（CLI / ACP）、标签与可用并发槽位，而不是每换一个 Agent 就重绑节点。
- **跨机多任务隔离**（借鉴 Orca）：同一台机器支持多并发槽位，按作业自动创建/清理独立 `git worktree`，互不踩文件，同时回收改动文件、统一 diff 与声明产出。
- **原生接入 DAG 与 Lead 引擎**：远端设备池封装成标准 `HarnessAdapter`（`RemoteHarnessAdapter`），任意 DAG 节点、评审节点、判决节点和 Lead 派发都能通过 `HarnessSelector.target` 透明调度远端机器上的指定 Agent，并实时接收 `HarnessEvent` 流、支持降级链与取消。
- **Super Agent + Multi-Agent 混合协作**（借鉴 Persona 与 T3 Code）：项目空间管家作为统一自然语言入口，根据任务复杂度自适应选择三档模式：
  1. **Direct（单机直派）**：小改动/排查直接交给最合适的在线机器 + Agent；
  2. **Parallel Fan-out（动态多 Agent 并发扇出）**：中型任务拆成多个互不干扰的子任务，并行派发到多台机器/不同 Agent 的独立 `worktree`，汇总结果；
  3. **Formal Multi-Agent DAG（升格流水线）**：复杂高可靠需求一键建需求并启动 `.workflow.ts` 流水线，节点底层仍透明调度到设备池。

---

## 2. 总体架构

```mermaid
flowchart TB
  User["人（Web / 飞书 / 微信 / GitHub）"] --> Steward["Super Agent：空间管家 Steward\nlist_devices · dispatch_device_task · fanout_device_tasks · propose · ask_lead"]

  Steward -->|"档位 1：直派"| Hub["Team Hub（空间设备与作业调度中心）"]
  Steward -->|"档位 2：并发扇出"| Hub
  Steward -->|"档位 3：升格 DAG / 转达 Lead"| Engine["核心 DAG 引擎 & Lead Runtime"]
  Engine --> RemoteAdapter["RemoteHarnessAdapter\n（实现标准 HarnessAdapter）"]
  RemoteAdapter --> Hub

  Hub <-->|"出站 HTTPS/隧道：link · poll · events · heartbeat · finish"| Mac["Mac 节点（meshonal-link.mjs / meshonal link）\n自动探测: claude-code / codex / pi / antigravity(ACP)\n多槽位 + git worktree 隔离"]
  Hub <-->|"出站 HTTPS/隧道"| Cloud["云 Linux 节点（meshonal link / meshonal worker）\n自动探测: codex / claude-code / opencode / 自定义 ACP\n多槽位 + git worktree 隔离"]
```

### 设计原则

- **单文件零依赖保留**：下载给目标电脑运行的 `meshonal-link.mjs` 仍严格只依赖 `node:*` 内置模块，内置轻量多 Agent 执行器与纯 Node ACP v1 客户端，在任何 Mac / Linux（Node ≥ 20.12）上无需 `npm install` 即可直接连接并运行 `claude-code`、`codex`、`pi`、`opencode`、`gemini-cli`、`antigravity` 及任意自定义 CLI/ACP Agent。
- **安全边界不降级**：沿用工作目录外绝对 PATH 扫描、隔离环境变量白名单、凭据 `0700/0600` 防符号链接/硬链接、HTTPS 或本机回环隧道限制、不走环境代理泄露凭据、独立进程组超时与租约丢失即杀进程。
- **设备从两处来**：空间自己登记的共享设备，和成员从账号下借给空间的个人电脑（设计 43 第二阶段）。派活、看设备、取消作业对两种一视同仁；借来的设备用机主那台机器自己的队列，并发按机器算。
- **完全向后兼容**：现有单 `codex` 节点配对、`MESHONAL_TEAM_NODES` 静态登记、`meshonal worker --harness codex` 与单文本 16 KiB 回执语义 100% 保留。

---

## 3. 协议设计

### 3.1 Core 协议变更（`packages/core`）

1. **`DeviceAgentCapability`**（`packages/core/src/types.ts`）：描述单台设备上报的一个本机 Agent 能力：
   - `harness: string`（如 `claude-code`、`codex`、`pi`、`antigravity`、`opencode`、`gemini-cli` 或自定义 ID）
   - `displayName?: string`
   - `transport?: 'cli' | 'acp' | 'custom'`
   - `available: boolean`
   - `reason?: string`、`version?: string`、`models?: string[]`
2. **`RemoteTarget`**（`packages/core/src/types.ts`）：挂载在 `HarnessSelector.target` 上，声明调度位置亲和性：
   - `locality?: 'local' | 'remote' | 'any'`（默认未填时走本地；指定 `nodeId` / `platform` / `tags` 时默认按 `remote` 处理）
   - `nodeId?: string`（固定某台机器）
   - `platform?: 'mac' | 'linux'`
   - `tags?: string[]`（设备必须满足全部标签）
   - `workspace?: 'shared' | 'worktree'`（远端工作区隔离模式）
3. **`EngineDeps.resolveRemoteHarness`**（`packages/core/src/interfaces.ts`）：
   - `(selector: HarnessSelector) => HarnessAdapter | undefined`
   - `resolveHarnessSelector` 在 `selector.target` 指向远端（或 `locality: 'any'` 且本地无对应适配器）时调用该解析器，使 `agent / review / judge / planner` 与 `fallback` 降级链原生跨机透明工作。
4. **`StewardSpace.devices`**（`packages/core/src/steward/contracts.ts`）：
   - 为管家提供空间内设备池读写接口：`list()`、`jobs()`、`dispatch(input)`、`cancel(jobId, reason)`。
   - 管家工具集新增：`list_devices`、`list_device_jobs`、`dispatch_device_task`、`fanout_device_tasks`。

### 3.2 设备接入与准入（`packages/server/src/team-admissions.ts`）

- Link 准入白名单扩展为：`auto`（多 Agent 自动发现模式）、`codex`、`claude-code`、`pi`、`opencode`、`gemini-cli`、`antigravity`。
- `POST /api/space/devices/link`：
  - 支持传入 `harness`（默认 `codex` 保持旧兼容；Web 向导默认推荐 `auto`）与可选 `tags?: string[]`。
  - 当设备以 `harness: 'auto'` 登记时，允许多 Agent 动态能力上报，并可执行其上报的任意已启用且在线的 Agent。
- **SSH 托管一键直连（对标 Persona 原生 SSH 接入）**：
  - `POST /api/space/devices/ssh`：Owner 填写 `ssh.target`（`user@host` 或 `~/.ssh/config` 别名）、`ssh.projectDir`、可选端口/标签/并发数/`worktree` 后，由 Hub 侧 `SshDeviceManager` 直接复用本机 SSH 免密私钥与 `BatchMode=yes`，动态建立内部加密反向转发隧道、通过隧道拉取最新版零依赖 `meshonal-link.mjs`（显式 `--noproxy '*'` 避开远端代理）、以 `worker` 模式经 `stdin` 喂入临时轮换的随机 token 拉起远端多 Agent 探测；无需手工敲隧道命令与配对码，Hub 重启自动轮换 token 并重连，撤销设备自动回收隧道进程。
  - `POST /api/space/devices/:nodeId/reconnect`：手动轮换临时 token 并重连。
- **Link 后台常驻服务（对标 `persona-link install`）**：
  - 单文件 `meshonal-link.mjs` 内置 `install-service` / `uninstall-service` 子命令（纯 Node 零依赖），自动写入并加载 macOS `launchd` LaunchAgent 或 Linux `systemd --user` 单元。
- `MESHONAL_TEAM_NODES`：向后兼容 `{ spaceId, nodeId, harness, token }`，同时允许可选 `harnesses?: string[]`、`tags?: string[]`、`displayName?: string`、`platform?: 'mac' | 'linux'`，或将 `harness` 设为 `'auto'`。

### 3.3 Worker 协议扩展（`/api/team-worker/v1/<space>/<node>/`）

| 端点 | 新增扩展能力 | 向后兼容保证 |
| --- | --- | --- |
| `POST .../link` | 接受白名单内的 `harness`（含 `auto`） | 仅接受与配对码登记匹配的 `harness`，非法值仍返回 400 |
| `POST .../poll` | 请求体可附带 `agents`、`tags`、`platform`、`maxConcurrency`、`activeJobIds`、`workspaceModes`、`dirs`（工作目录，标明是不是 Git 仓库）；响应 `job` 可附带 `harness`、`model`、`effort`、`sessionId`、`systemAppend`、`readOnly`、`workspace`、`inputs`、`expectedOutputs`、`timeoutMs` | 未携带扩展字段的旧作业仍严格返回 `{ job: { id, claimId, prompt } }` |
| `POST .../events`（新增） | 批量上报标准 `HarnessEvent[]`（`started` / `message` / `tool_call` / `usage`），同时返回 `{ ok: true, cancelled }` 让设备端秒级响应取消 | 旧 Worker 不调用该接口也可正常运行 |
| `POST .../heartbeat` | 维持租约续期，响应可附带 `cancelled?: boolean` | 保留 `{ leaseMs }` 契约 |
| `POST .../finish` | 除 `status`、`result`（≤16 KiB 摘要）外，支持 `finalText`（≤256 KiB）、`sessionId`、`usage`、`structured`、`artifacts`（声明产出内容回传）、`gitDiff`（统一补丁 ≤256 KiB）、`changedFiles`；还没启动 Agent 就失败（目录、基线提交、worktree 的问题）时带 `notStarted`，Hub 据此换一台设备，不算 Agent 失败 | 旧客户端仅传 `result` 时仍严格校验 16 KiB 上限 |

---

## 4. 设备端多 Agent 运行时（`packages/cli`）

### 4.1 内置 Agent 探测与适配

设备端 Link/Worker 在启动时和之后每分钟扫描项目目录之外的绝对 `PATH`，生成 `DeviceAgentCapability[]`：

- 各个 Agent 一起探测，总时间只看最慢的那个。
- 每分钟的复查放在后台，不耽误接活和心跳；只有授权目录变了才先查完再接活。
- ACP Agent 要整个启动起来才能握手，同一个程序握成功过，5 分钟内不再重来；人点"重新检测"、刚装好或刚登录时照样重来。
- 停止时立刻中断探测。

| Harness ID | 探测方式 | 执行协议 | 事件流解析 |
| --- | --- | --- | --- |
| `codex` | `PATH` 中 `codex` | `codex exec --sandbox workspace-write ... -`（stdin） | 文本回执（完整保留原安全约束） |
| `claude-code` | `PATH` 中 `claude` | `claude -p --output-format stream-json --verbose --permission-mode bypassPermissions --setting-sources project,local`（stdin） | `started` / `message` / `tool_call` / `usage` / `sessionId` |
| `pi` | `PATH` 中 `pi` | `pi -p --mode json`（stdin） | `started` / `message` / `tool_call` / `usage` |
| `opencode` | `PATH` 中 `opencode` | `opencode run --format json` | `started` / `message` / `tool_call` / `usage` |
| `gemini-cli` | `PATH` 中 `gemini` | `gemini -p ... --output-format stream-json --yolo` | `started` / `message` / `tool_call` / `usage` |
| `antigravity` | `MESHONAL_WORKER_ANTIGRAVITY_CMD` 或 `PATH` 中 `antigravity-acp` / `agy` | **纯 Node ACP v1（stdio JSON-RPC）** | `started` / `message` / `tool_call` / 权限目录守卫 / `session/cancel` |
| 自定义 Agent | `--agent id=cmd` 或 `MESHONAL_WORKER_AGENTS` JSON | `cli`（stdin→stdout）或 `acp`（ACP v1 stdio） | 按协议映射 |

### 4.2 多槽位并发与 Git Worktree 隔离

- 单台设备支持 `--concurrency <N>`（`auto` 模式默认 2，单 harness 默认 1），在 Hub 侧按 `activeJobIds.length < maxConcurrency` 调度。
- 当作业指定 `workspace: 'worktree'`（或并发运行在 git 仓库中且开启 `--worktree`）：
  1. 在项目外专用隔离目录执行 `git worktree add --detach <dir> HEAD`；
  2. 将下发的公共存放区 `inputs` 写入隔离输入目录并告知 Agent；
  3. 执行完成后采集 `git status --porcelain`、`git diff` 与 `expectedOutputs` 文件内容（经路径穿越校验）；
  4. 清理临时 worktree（`git worktree remove --force`），避免磁盘与分支污染。
- **在哪个目录里做**：设备上报的目录里只要有一个是 Git 仓库，就能接写代码的活，不再只看启动目录。作业带基线提交时找到含有这个提交的目录（启动目录优先）；都没有就 `git fetch` 一次再找，不弹窗、不问密码；还没有就写明看过哪些目录、缺哪个提交。

---

## 5. `RemoteHarnessAdapter` 与产物闭环（`packages/server`）

`createRemoteHarnessResolver(stores)` 将空间 Team Hub 包装成标准 `HarnessAdapter`：

1. **`available()`**：实时查询在线且满足 `harness + target(nodeId / platform / tags)` 的设备；无匹配设备时返回清晰中文原因，自动触发引擎的 `fallback` 降级链（如回退到另一台机器、另一个 Agent 或 Hub 本机）。
2. **`run(req, onEvent)`**：
   - 先排除用不了的设备，逐台记下原因（离线多久、没装或没登录、额度用完、刚失败还在冷却、没有 Git 目录、标签或系统不符、只借了单次任务），再从剩下的里挑：有额度快照时剩得多的优先，然后看空闲槽位；为什么选它、别的为什么没选，记进这次调用；
   - 因为环境原因没做成（登录过期、额度用完、Agent 起不来或中途退出、设备掉线、`notStarted`）就在同一次调用里换下一台，最多三台；超时不换，因为活可能已经干了一半。指定了某台设备，或接着原会话时也不换。冷却按机器记，一台机器上的登录过期不影响别的机器；
   - 若请求带有 `MESHONAL_WORKSPACE`，在安全体积预算内打包相关输入文件作为 `inputs` 下发，同时传入预期产出路径；
   - 订阅实时事件总线，将设备推送的 `HarnessEvent` 实时转发给 `onEvent`，使运行页时间泳道、工具动作、token 账本与 `AgentTrace` 与本地执行完全一致；
   - `req.signal` 中止时立即调用 `cancelTeamJob` 通知设备停杀进程；
   - 收到 `finish` 后，将回传的 `artifacts` 经路径安全校验写回 `MESHONAL_WORKSPACE`，并将 `changedFiles` / `gitDiff` 记录在结果与日志中。

---

## 6. Super Agent + Multi-Agent 混合协作规范

空间管家（Steward）通过以下工具和分工实现混合协作：

- **只读感知**：`list_devices`、`list_device_jobs`（viewer 以上可用）。
- **单机直派（Direct）**：`dispatch_device_task`（member 以上可用），适合单点修复、排查日志、在特定 OS（如 Mac Xcode / 云 GPU）跑命令或直接迭代。
- **并发扇出（Fan-out）**：`fanout_device_tasks`（member 以上可用，2–8 个子任务，默认 `worktree` 隔离），适合把需求按模块拆开同时交给多台机器上的不同 Agent 并行推进，或做多方案对比。
- **正式流水线（Multi-Agent DAG）**：复杂需求或需要门禁/交叉评审/审批审计时，使用 `propose` 创建需求并启动 `.workflow.ts` 流水线，或用 `ask_lead` 交给需求内 Lead 协调。

---

## 7. 验收范围

- `packages/core`：`RemoteTarget`、`DeviceAgentCapability`、引擎远端选择器与降级、管家设备工具与单测。
- `packages/harness`：`antigravity` ACP 预设与目录元数据。
- `packages/server`：多 Agent 准入、能力上报、多槽位并发、`/events` 流式事件、结构化回执与 `artifacts/gitDiff`、`RemoteHarnessAdapter`、管家空间设备注入与集成测试。
- `packages/cli`：纯 Node ACP v1 客户端、多 Agent 自动探测与运行（`codex / claude-code / pi / opencode / gemini-cli / antigravity` + 自定义）、`git worktree` 隔离、单文件零依赖 `meshonal-link.mjs` 打包校验与单测。
- `packages/web`：「设备与 Agent」页支持多 Agent 模式配对、标签与设备能力卡片展示；「空间讨论」支持按「设备 · Agent」直接调度。
