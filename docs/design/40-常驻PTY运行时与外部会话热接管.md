# 40 · 可选常驻 PTY 运行时、外部会话热接管与原子检查点

> 状态：设计中（2026-12-02）。
>
> 承接：[26-运行透明与回退](26-运行透明与回退.md)、[35-多机设备池与混合Agent编排](35-多机设备池与混合Agent编排.md)、[36-执行可靠性加固](36-执行可靠性加固.md)（落实 36 §7 第 1、2、7 项，严守 36 §6“不靠屏幕正则判态”红线）。
>
> 参考思路：Herdr（常驻后台 PTY 守护进程、Socket API、显式自报状态与 `wait` 原语）、Collie（结构化视图↔实时终端切换、终端菜单转一键决策卡、外部终端会话发现与 `--resume` 接管）、Orca（Chat/Terminal 无损切换、worktree 生命周期与清理）、T3 Code（轻量会话跨 Harness 交接、Turn 结算与 Checkpoint 捕获解耦、Hidden Git Refs 快照）。

---

## 1. 解决什么问题

[35](35-多机设备池与混合Agent编排.md) 已经打通了多机设备池与三档混合编排，[36 §3.2](36-执行可靠性加固.md) 补齐了远端改动回流 DAG 的闭环，但实际研发高频使用时仍有五个运行时痛点：

| 痛点 | 现状事实 | 后果 |
|---|---|---|
| **Server / Link 重启即杀掉在跑 Agent** | 本地与远端均直接 `child_process.spawn` 拉起 CLI/ACP；[rsi/index.ts](../../packages/core/src/rsi/index.ts) 专门有 `interruptedRuns` 统计此类意外中断 | 升级部署、网络闪断或开发机盖盖重连时，跑了 10 分钟的长任务半途夭折 |
| **运行中无法随时切入实时终端接管** | 只能看结构化动作行与文本日志，无法像在真实终端里一样中途敲快捷键、点权限提示或临时插话 | Agent 卡在文件夹信任提示、交互确认菜单或复杂调试时，人只能整步取消重跑 |
| **本地日常终端里的 Agent 游离在平台外** | 开发者经常先在 iTerm / tmux / VS Code 里直接开 Claude Code / Codex 排查问题，做一半想纳入需求留痕 | 要么手动复制粘贴上下文，要么在平台重头再跑一遍 |
| **轻量场景跨 Harness 协作不顺滑** | 正式 DAG 节点天然适合单节点单 Harness；但管家 Solo / Direct 直派里想让 Claude 规划完直接交 Codex 写代码，目前要手动新开任务再贴摘要 | 日常小中型任务流转割裂 |
| **Worktree 资源与检查点耦合不够精细** | [26 §5](26-运行透明与回退.md) 的 `rewindPoint` 依赖节点开始前分支提交；worktree 缺少端口段隔离与 `teardown` 自动回收，导致 [dream.ts](../../packages/core/src/steward/dream.ts) 常报残留 worktree；且多任务并发扇出缺 `wait(any/all)` 与主张核实 | 并行启动多个 dev server 抢端口；节点结束时 diff/快照计算被算进 Agent 耗时；非 DAG 直派作业容易出现“口头说已测但没跑过” |

## 2. 结论与架构取舍（已确认）

1. **`herdr` 作为可选常驻加速底座，未装时 100% 无感回退纯 Node**：
   - 保持 `Meshonal` 与 `meshonal-link.mjs` 的**零外部二进制强制依赖基线**；
   - 在本机或远端机器上，若检测到已安装 `herdr` 且用户开启 `runtime.engine: 'auto' | 'herdr'`，则将 Agent 执行进程托管进 `herdr` 常驻后台守护进程（通过 Unix Socket NDJSON 控制）；未安装或设为 `'direct'` 时无感走现有纯 Node 子进程 / ACP，功能零破坏。
2. **严守 [36 §6](36-执行可靠性加固.md) 红线：状态判定永远优先结构化事件流**：
   - 运行状态（思考 / 读 / 改 / 跑 / 完成 / 失败）继续以 Harness 原生 JSONL / ACP 事件流为唯一事实源，配合 `herdr` 的显式进程/Socket 状态（`working / blocked / idle / done`）；
   - **绝不靠屏幕文本正则作为核心状态机**；终端屏幕解析仅作为交互辅助层——当用户主动展开终端或 Socket 报 `blocked` 时，辅助把已知的文件夹信任/数字选择菜单渲染成一键点击卡片。
3. **外部终端会话发现 + 一键优雅接管**：扫描本机/远端正在运行的 Claude Code / Codex / Antigravity 原生会话轨迹，支持控制台只读查看与一键 `--resume` 接管进指定需求或设备槽位。
4. **轻量线程跨 Harness 交接 + Hidden Git Refs 原子检查点**：Solo / Lead / Direct 线程支持带交接卡 + 同 worktree 切换 Harness；代码快照升级为不污染分支历史的 Hidden Git Refs，并将 Turn 结束与快照结算彻底解耦。
5. **补齐多机扇出原语与 Worktree 全生命周期**：落地 36 §7 的 `wait(any | all)`、幂等派发键、非 DAG 收尾主张核实，以及 worktree 端口段分配与 `teardown` 自动清理。

---

## 3. 详细设计

### 3.1 `RuntimeEngine` 抽象与可选 `herdr` 适配

```mermaid
flowchart TB
  ADAPTER["HarnessAdapter / Worker Runtime"] --> ENGINE{"RuntimeEngine 选择\nauto: 探测 herdr 可用?"}
  ENGINE -->|"可用且启用"| HERDR["HerdrRuntimeEngine\n通过 herdr.sock NDJSON 控制常驻 PTY"]
  ENGINE -->|"未安装 / direct 模式 / docker 沙箱"| DIRECT["DirectProcessEngine\n现有纯 Node child_process / ACP stdio"]

  HERDR --> PTY["常驻后台 PTY Pane\nServer / Link 重启不杀进程\n退出/重连按 paneId + eventSeq 续接"]
  HERDR --> TERM["Web / Mobile 按需挂载 xterm.js\n实时查看 & 交互接管"]
  HERDR --> CARD["blocked 时辅助提取交互菜单\n渲染一键决策卡片 (手机可点)"]
```

- **统一引擎接口（`packages/harness/src/runtime-engine.ts`）**：
  - `DirectProcessEngine`（默认兜底）：封装现有 `Sandbox.spawn` / 子进程启动逻辑；
  - `HerdrRuntimeEngine`（可选，仅在 `local` 沙箱档且 `herdr` socket 可达时生效）：
    - 创建带命名标签的 Pane（`takt:<space>:<runId|jobId>:<nodeId>`），传入环境变量 `TAKT_ENV=1`、`TAKT_JOB_ID`；
    - 仍通过 CLI 的 JSONL 输出或原生 transcript 文件增量读取结构化 `HarnessEvent`（不降级为纯文本解析）；
    - Hub/Server 或 `meshonal-link.mjs` 重启后，先查 `herdr` 现存 Pane 列表按 `TAKT_JOB_ID` 对账并重新挂载事件流（配合 36 §3.2 的事件 `seq` 去重），彻底消除服务重启导致的 `interruptedRuns`；
    - 作业正常结束且未设保留标志时自动释放 Pane。
- **结构化视图 ↔ 实时终端热切换**：
  - 当节点或远端作业运行在 `HerdrRuntimeEngine` 下，运行抽屉与设备作业页顶部增加「动作流 / 实时终端」切换；
  - Web 侧按需动态加载轻量终端视图（仅切到终端 Tab 时懒加载，不增加首屏体积），通过 Server WebSocket / SSE+POST 转发 PTY 字节流（强制校验 space RBAC ≥ `member` 并写入审计事件 `terminal.attached`）。
- **终端交互菜单转一键决策卡（辅助能力）**：
  - 当 `HerdrRuntimeEngine` 上报 Pane 处于 `blocked` 超过 3 秒（或用户打开终端），读取最近 40 行去 ANSI 缓冲，若精确匹配已知交互模板（如文件夹信任 `Trust this folder? [1] Yes [2] No`、编号选项 `1. ... 2. ...`、`(y/N)` 确认），在界面上方展示结构化一键点击卡片，点选后往 PTY 写入对应按键并记审计；同时永远保留“切回原始终端”开关。

### 3.2 外部终端会话发现与一键接管

1. **只读发现（本机与远端设备可选开启 `devices.discoverExternalSessions: true`，默认关闭保护隐私）**：
   - 扫描已知原生会话落盘目录：
     - Claude Code：`~/.claude/projects/*/<sessionId>.jsonl`
     - Codex：`~/.codex/sessions/**/rollout-*.jsonl`
     - Antigravity：`~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript.jsonl`
   - 结合本机活跃进程表的 `cwd` 与启动时间配对（绝不跨目录错配），向设备页上报“外部运行中会话”列表（仅展示项目目录名、Agent 类型、活跃时间与最近动作摘要，不默认上传全文）。
2. **只读旁观与一键接管（Take over）**：
   - 点开外部会话可增量只读浏览解析后的结构化对话与工具步骤；
   - 点击「接管到空间/需求」时，先向原进程发送温和中断信号（或由用户确认已退出原终端），再在 `HerdrRuntimeEngine`（或 Direct）中以对应原生恢复命令（`claude --resume <id>` / `codex resume <id>` / `agy --conversation <id>`）在同一 `cwd` 无缝接管，后续事件、改动卡与产物纳入 Meshonal 留痕体系。

### 3.3 轻量线程跨 Harness 交接（Mid-Thread Handoff）

正式 DAG 节点保持“单节点单 Harness”（[ARCHITECTURE.md §4.2](../../ARCHITECTURE.md)），但在 **管家 Solo / 空间讨论 / Direct 直派 / 需求群聊临时任务** 中支持显式交接：
- 界面在输入框工具栏提供「交接给其他 Harness」（例如当前是 Claude Code，一键交接给 Codex 或 DeepSeek）；
- 触发时由系统生成一份固定结构、≤800 字的**交接卡**（复用现有 [handover.ts](../../packages/core/src/steward/handover.ts) 思路：目标、已改文件列表与当前 `git diff --stat`、已验证事实、未完步骤与注意事项），**锁定同一个 `worktree` 目录**拉起新 Harness 的首轮会话；
- 同时落地 [36 §7](36-执行可靠性加固.md) 第 4 项：**DAG 节点重试或评审打回重做时**，也自动注入这份精简交接摘要（“上一轮查过什么、试过什么失败了、本轮聚焦什么”），减少重跑重复探索。

### 3.4 Hidden Git Refs 原子检查点与结算解耦

优化现有 [26 §5](26-运行透明与回退.md) 的 `RewindPoint`：
1. **Hidden Git Refs 快照**：
   - 节点开始前与结束后，用独立临时 `GIT_INDEX_FILE` 捕获完整工作区树（含未暂存改动与允许的未跟踪文件），写入隐藏引用 `refs/takt/checkpoints/<runId>/<nodeId>/pre` 与 `post`，**绝不往用户的业务分支写入任何临时 Commit**，也不干扰 `git log`。
2. **Turn 结束与 Checkpoint 结算解耦**：
   - 引擎明确拆分两个事件里程碑：Agent 进程退出立即发 `invocation.finished`（停止节点运行态计时与动画，防止 diff/快照计算拖长统计耗时）；随后在节点专属串行车道异步完成 `post` 快照写入、改动扫描（36 §3.4）与产物登记，落定后再发 `node.finished`；在此窗口内，任何人工回退或下游调度排队等待快照落定。
3. **回退一致性硬校验**：
   - 执行 `POST .../rewind` 前，若该节点存在活跃可续聊会话（`sessionRef`），先校验是否同时失效/重置该会话引用；绝不允许“代码文件退回去了，但续聊会话还留着旧记忆继续往下写”的脑裂状态。

### 3.5 多机扇出原语、主张核实与 Worktree 全生命周期（落地 36 §7）

1. **派发 → 等待（`any` / `all`）→ 汇总 + 幂等键**：
   - `dispatch_device_task` 与 `fanout_device_tasks` 新增必填/默认幂等键 `idempotencyKey`（重放不重复创建作业）与 `waitMode: 'none' | 'all' | 'any'`（`any` 适合多模型竞速或探测，首个成功即返回并可选取消其余）；
   - 子报告自动附带来源标签 `[device:<nodeId> harness:<id> worktree:<branch>]`。
2. **非 DAG 作业收尾报告与主张核实**：
   - Direct / Fan-out 作业完成时生成标准收尾分拣状态：`completed` / `blocked_waiting` / `uncertain`；
   - 确定性正则核实 Agent 最终回复中的强主张（如声称“已通过测试 / 已提交 / 已开 PR”）：逐项核对 `HarnessEvent` 中的真实命令退出码、`git status` 与 PR URL，若回复声称“测试已通过”但事件流中从未出现退出码 0 的测试命令，自动追加警告标牌「未核实测试执行证据」。
3. **Worktree 端口段分配、Teardown 与自动清理**：
   - `RepoBinding` 新增 `portRange?: { start: number; count: number }` 与 `teardown?: string`；
   - 每个并发 worktree 分配互不重叠的偏移端口区间并通过 `MESHONAL_PORT_BASE` / `MESHONAL_PORT_END` 注入环境，解决并行跑 dev server / UI 用例抢端口问题；
   - 作业完成（且超过 `sessionRef` 续聊保留期）或运行归档时，先跑 `teardown` 再调用 `removeWorktree` 真正回收目录与 Hidden Refs，清理结果同步反映在夜间 Dream 巡检中。

---

## 4. 协议变更清单

| 文件 | 变更项 | 说明 |
|---|---|---|
| `packages/core/src/types.ts` | 扩展 `TaktConfig.sandbox` | 新增 `runtimeEngine?: 'auto' \| 'direct' \| 'herdr'`、`herdrSocketPath?: string` |
| `packages/core/src/types.ts` | 扩展 `RepoBinding` | 新增 `portRange?: { start: number; count: number }`、`teardown?: string`、`worktreeRetentionHours?: number` |
| `packages/core/src/types.ts` | 扩展 `RewindPoint` | 新增 `hiddenRefs?: Array<{ repo: string; preRef: string; postRef?: string }>` |
| `packages/core/src/types.ts` | 扩展 `EventPayloads` | 新增 `'terminal.attached'`、`'terminal.prompt_answered'`、`'session.taken_over'`、`'handoff.completed'`、`'claim.unverified'` |
| `packages/core/src/api.ts` | 新增设备与终端类型 | `ExternalSessionView`、`TerminalMenuPrompt`、`DeviceTaskClaimCheck`、`ThreadHandoffRequest` |
| `packages/core/src/commands/index.ts` | 新增命令 | `device.takeover_session`（member）、`thread.handoff`（member）、`terminal.answer_prompt`（member） |

---

## 5. 受影响包与模块分工

- **`packages/core`**：`RewindPoint` Hidden Git Refs 协议、重试/打回交接摘要构建、非 DAG 主张核实器（`src/steward/claim-check.ts`）、`fanout` 的 `wait(any/all)` 与幂等键。
- **`packages/sandbox`**：`src/repos.ts` 实现 Hidden Git Refs 读写、端口段分配、`teardown` 与 `removeWorktree` 自动回收。
- **`packages/harness`**：`src/runtime-engine.ts`（`DirectProcessEngine` + 可选 `HerdrRuntimeEngine` Socket 客户端）、交互菜单提取辅助器。
- **`packages/cli`**：`meshonal-link.mjs` 可选探测远端 `herdr` 并透传 PTY 通道、外部 JSONL 会话扫描与 `--resume` 接管、`meshonal doctor` 展示 `herdr` 状态（标注“可选加速，未装不影响运行”）。
- **`packages/server`**：PTY 实时终端流接口、外部会话接管接口、`fanout` 幂等与等待编排。
- **`packages/web`**：节点抽屉/作业页懒加载 `xterm.js` 切换、终端确认菜单一键卡片、设备页「外部会话」折叠区与接管按钮、对话输入框「交接 Harness」操作。

---

## 6. 不做什么

- **绝不强制要求安装 `herdr`**：任何只装了 Node ≥ 20 的机器都必须能完整运行 Meshonal 全部核心功能；`herdr` 纯属可选常驻增强。
- **严守 [36 §6](36-执行可靠性加固.md)**：不把屏幕文本正则当主状态机，事件流始终优先。
- **不做多用户共享同一实时终端同时乱敲**：同一 PTY 附着实行单写锁（后附着者默认只读旁观，可显式抢占写权并留痕）。
- **不在正式 DAG 节点中途热切模型**：单节点执行期间不混用两个 Harness，跨 Harness 协作在 DAG 里通过节点拆分完成，线程内交接仅用于轻量交互与打回重跑交接摘要。

---

## 7. 落地顺序与验收标准

1. **MVP-1（纯 Node 无外部依赖增强）**：Hidden Git Refs 检查点与结算解耦 + Worktree 端口段/`teardown`/自动清理 + `fanout` 的 `wait(any/all)`、幂等键与非 DAG 主张核实 + 重试/打回交接摘要。
   - 验收：2 个并发 worktree 分配独立端口不冲突且运行后自动回收；`git log` 无污染 commit；回退前自动作废旧 `sessionRef`；声称“测试已过”但无 0 退出码命令时准确打出警告。
2. **MVP-2（可选 `herdr` 常驻底座 + 实时终端切换 + 菜单卡片）**：`HerdrRuntimeEngine` 适配 + 懒加载 `xterm.js` + 确认菜单转卡片。
   - 验收：未装 `herdr` 环境全量测试 100% 通过无退化；装了 `herdr` 时重启 `meshonal serve` 在跑节点自动续接不中断，且可在 Web 中切入终端与点选确认卡。
3. **MVP-3（外部终端会话发现接管 + 轻量线程跨 Harness 交接）**：扫描本机/远端 Claude Code / Codex 会话只读展示并一键 `--resume` 接管；Solo/Direct 会话可带交接卡切换 Harness。
