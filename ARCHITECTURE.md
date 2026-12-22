# Meshonal 项目架构、核心链路、技术选型与设计思想全景总结

> 本文档基于仓库源码（8 个 Workspace 包、核心引擎/协议/服务端/前端/CLI 实现）与 `docs/design/00–35` 体系整理，全面呈现 **Meshonal** 的设计哲学、系统架构、6 条核心业务与技术链路、技术选型及关键架构权衡。

---

## 一、项目定位与核心思想

### 1.1 一句话定位

**Meshonal 是一条“按节拍走”的 AI 软件交付流水线。**
“节拍”取自精益生产的节拍概念——每一站按规范产出，过了确定性门禁才流向下一站。Meshonal 的目标不是造一个“更聪明的通用编码 Agent”，而是打造一套**规范、可度量、可追溯、可审计、人只在例外处介入**的工程化多 Agent 交付系统。

### 1.2 要解决的七大工程痛点

| 痛点 | 业界常见现象 | Meshonal 的解法 |
| --- | --- | --- |
| **假通过 / 假完成** | Agent 自己写自己测、删弱断言；进程退出（COMPLETED）被当成业务通过（PASS） | 开发与测试物理/上下文隔离；完成标准自检（`completion`）；判决 Agent 归因；用例由平台执行并记下被测提交；改动扫描列出删测试、弱断言；交付校验门禁 fail-closed |
| **执行黑盒化** | 代码与产物大量生成看不过来，不知道某段实现或某个决策的依据 | 节点输入/产物/上下文/transcript 全量落盘；SHA-256 哈希链事件日志；`需求 → AC → 用例 → 证据 → 判决` 全链路追溯图 |
| **信息断层** | 人绕过工具直接改文件导致上下文丢失；Agent 之间靠聊天摘要口口相传 | 需求级**公共存放区**（人机共读共写、内容寻址版本化）；`WriteGuard` 检测越界与绕过改动；`stale` 失效传播 |
| **长链路成功率衰减** | 每步 70%，4 步连乘仅剩 24%；长上下文压缩后目标漂移 | 每步显式产物契约 + Ajv 严格结构化输出修正；状态落盘断点续跑；失败指纹防空转；上下文账本与压缩可视化 |
| **存量项目难接入** | 新需求需要查历史业务规则、接口契约、表结构与代码调用链 | 6 类可插拔知识库（RAG / LLM-Wiki / DB / API / Code / History）按意图路由、混合检索、召回评测与知识回流 |
| **厂商与设备绑定** | 绑死单家模型或单台本机，一家配额耗尽或接口挂掉即全线停摆 | `Harness × LLM API` 正交解耦 + 进程内协议桥 + 熔断降级链；多机设备池（Mac / 云 Linux）透明封装为 `HarnessAdapter` |
| **治理一刀切与进度失明** | 改一行文案也要走完整重流程；管理者只能追问“做到哪了” | T0–T3 按改动形状分档路由；管家三档混合编排；项目总览交付泳道 + 实时度量（已校验 / 已拦截 / 成本 / 风险） |

### 1.3 十大核心设计哲学

1. **确定的交给代码，不确定的交给模型**
   DAG 调度、门禁校验、写权限 diff 守卫、失败指纹抑制、哈希链审计、风险巡检、预算控制、L1/L2 评测断言、命令注册表全部由确定性代码执行；需求澄清、方案设计、代码实现、交叉评审、根因判决、语义裁判交给大模型。
2. **文件是唯一事实源（File-First & Git-Native）**
   配置、产物、事件日志、运行快照、`.workflow.ts`、角色档案、经验库、基准评测集全部以 JSON / JSONL / Markdown / TypeScript 形式落盘。人可直接阅读、Git 可完整审阅、无重型数据库强依赖、离线 CLI 即可运行。
3. **验证比生成更值钱（COMPLETED ≠ PASS）**
   响亮的失败很便宜，安静的失败最昂贵。系统坚持 fail-closed：节点必须满足 `completion` 自检并附带证据、产物必须符合契约与 Schema、最终交付必须通过独立的 `acceptance` 交付校验，任何结论都不能仅凭进程返回码推断。
4. **生成者与验证者隔离（Separation of Concerns）**
   - 写代码（`dev`）的 `writeScope` 不含测试目录，写脚本（`automation`）不含产品源码，`WriteGuard` 发现越界就判节点失败并记录 `guard.violation`（只标记，不还原，归因规则见 [50](docs/design/50-准出可信与等外部事件.md) §7）；
   - 测分设计（`test-designer`）黑盒工作，只看 PRD 与接口契约、不看实现代码；
   - `review` 节点强制禁止作者评审自己（`defineWorkflow` 静态拦截），评审与裁判推荐配置异构厂商模型。
5. **公共存放区 + 显式契约替代自由对话传话**
   Agent 之间不靠冗长聊天记录传递状态，而是围绕需求级公共存放区读写带版本、溯源、标签（`final`）和变更性质（`cosmetic` 措辞调整不触发重跑 vs `semantic` 语义修改传播 `stale`）的文件。
6. **按改动形状分档，拒绝过度治理**
   不按主观“难不难”或文件数分类，而是严格按改动形状划分为 **T0–T3**（固定改动 / 单改动面 / 多面串行 / 多面不相交并行），配合空间管家的 **Direct（单机直派）/ Parallel Fan-out（多机并发扇出）/ Formal DAG（正式流水线）** 三档协作，让小事轻量、大事严谨。
7. **所有交互面共享同一套命令与审批边界**
   Web 页面、⌘K 命令面板、CLI、需求 Lead、空间管家、飞书/微信/GitHub 全部收敛到 `core/commands` 统一命令注册表；管家写操作坚持**“管家提案，人把关”**——提案绑定步骤 SHA-256，支持预览、修改、审批、失败自动回滚与 24 小时可撤销。
8. **双层正交解耦与无侵入协议桥**
   执行器（Harness）与大模型（LLM Provider）完全正交；本地执行与远端多机设备池统一抽象为 `HarnessAdapter`。所有 Harness 通过各自原生参数/环境变量注入，绝不污染用户全局配置（`~/.claude`、`~/.codex` 等），协议不匹配时由进程内一次性 Token 协议桥无缝转换。
9. **人看例外、可视化优先与生成式领域 UI**
   控制台定位为“节拍控制室”：没有真实运行状态时画面保持安静（Quiet Until Live）；每页一个视觉主角（交付泳道、读数格、时间泳道）；管家回答严格遵循“≤3 句结论 + 服务端校验/真实数据展开的领域可视化块（`StewardBlock`）”，拒绝长篇大论与模型编造数字。
10. **可信归因与闭环自进化**
    通过统一 `AgentTrace`（兼容 OTel GenAI）、三层混合评分器（确定性 → 轨迹 → 语义）、$\text{Pass}^k$ 稳定性基准、留出集评委校准（紧盯误放行率与 Cohen's Kappa）、零 Token 的 6 维 **RSI（Recursive Self-Improvement）** 卡点挖掘、带 15% 对照组与守卫的软层经验库（Lessons），以及面向需求终态的 **Goal-Drive** 持续推进器，形成“执行 → 观测 → 归因 → 评测 → 进化”的工程闭环。

---

## 二、总体系统架构

### 2.1 分层全景架构图

```mermaid
flowchart TB
  subgraph Surface["1. 交互入口与外部渠道层"]
    WEB["Web 控制台\nReact 19 + React Flow + Generative UI"]
    CLI["meshonal CLI\ninit / req / ws / run / eval / kb / serve / link"]
    IM["团队消息与协作渠道\n飞书 WebSocket·卡片 / 个人微信 / GitHub Issue / Webhook"]
    CRON["自动化调度\nCron 定时触发与巡检"]
  end

  subgraph Collab["2. 智能协作与编排控制面"]
    STEWARD["Super Agent 管家 Steward\n个人 Solo / 空间共享 / 风险巡检 / 提案审批"]
    LEAD["需求群聊与 Lead Agent\n每需求独立群 / 动作 JSON / 派发临时任务"]
    GOAL["Goal-Drive 持续推进\n目标验收项 / 证据校验 / 环境熔断 / 停滞观测"]
    ROUTER["T0-T3 分档路由器\n改动面不相交校验 / 自动选流程"]
  end

  subgraph Server["3. 服务网关与多机调度层 @meshonal/server"]
    HTTP["原生 node:http REST API + SSE 事件流\n多空间路由 / RBAC 鉴权 / 静态托管"]
    CMD["统一命令注册表网关\n/api/commands 权限·Schema·审计"]
    HUB["Team Worker Hub\n配对准入 / SSH 托管隧道 / 多槽并发调度"]
    CATALOG["Runtime Model Catalog\n模型发现 / 搭配矩阵 / 预览服务"]
  end

  subgraph Core["4. 核心领域与引擎层 @meshonal/core"]
    ENG["DAG 调度引擎\n9 种节点 / 10 种状态 / 并发·预算·租约·Rewind"]
    DISCIPLINE["引擎纪律与防线\nWriteGuard 越界判失败 / 失败指纹 / 完成标准 / Ajv 严格结构化输出"]
    STORE["文件存储引擎 File-First\n公共存放区 / 对象存储 / SHA-256 哈希链事件 / 待办与限时"]
    INSIGHT["读模型与诊断\n追溯图 / ExecutionTrace / 质量审计 / 度量"]
    EVAL["统一评测与进化\nAgentTrace / 三层混合 Grader / Pass^k 套件 / 评委校准 / RSI / Lessons"]
  end

  subgraph Support["5. 源码协同与隔离执行支撑层"]
    WFSRC["@meshonal/workflow-source\nTS AST 受限子集解析 / 最小文本替换 / 乐观锁三方合并"]
    SANDBOX["@meshonal/sandbox\nlocal / bwrap / docker 三档沙箱 / Repo 镜像 + git worktree / Skill 同步"]
  end

  subgraph Base["6. 知识、Harness 与多机执行底座"]
    KB["@meshonal/knowledge\n6 类知识库 RAG·Wiki·DB·API·Code·History + 混合检索与召回评测"]
    HARNESS["@meshonal/harness\n12+ 内置适配器 / Generic CLI / ACP v1 / Native Agent / 内置协议桥 / Quota 熔断"]
    REMOTE["远端多机设备池 RemoteHarnessAdapter\nMac / 云 Linux 节点: 零依赖 meshonal-link.mjs + 多 Agent 探测 + worktree 隔离"]
  end

  WEB & IM & CRON --> HTTP
  CLI --> HTTP
  CLI --> ENG
  HTTP --> STEWARD & LEAD & GOAL & ROUTER & CMD & HUB & CATALOG
  STEWARD -->|"直派 / 扇出"| HUB
  STEWARD -->|"提案 / 转达"| CMD
  STEWARD -->|"转达需求内事务"| LEAD
  LEAD & GOAL & ROUTER --> CMD
  CMD --> ENG
  CMD --> WFSRC
  ENG --> DISCIPLINE & STORE & INSIGHT & EVAL
  ENG --> SANDBOX & KB & HARNESS
  ENG -->|"RemoteTarget"| REMOTE
  REMOTE <-->|"出站 HTTPS / SSH 隧道"| HUB
  WFSRC --> STORE
  SANDBOX --> HARNESS
```

### 2.2 Monorepo 包结构与依赖拓扑

项目采用 npm workspaces 管理的 8 包 Monorepo，边界极其清晰，严格避免循环依赖：

```mermaid
flowchart LR
  CORE["@meshonal/core\n协议·DSL·DAG引擎·存储·洞察·评测·管家·Lead·RSI"]
  HARNESS["@meshonal/harness\n多Harness适配器·ACP·Native·协议桥·配额"]
  KNOW["@meshonal/knowledge\n6类知识库·构建·混合检索·召回评测"]
  WFSRC["@meshonal/workflow-source\nTS AST双向解析·最小文本编辑·校验"]
  SANDBOX["@meshonal/sandbox\nlocal/bwrap/docker沙箱·Repo/Worktree·Skills"]
  SERVER["@meshonal/server\nHTTP/SSE服务·多空间·Team Hub·IM渠道·自动化"]
  CLI["@meshonal/cli\nmeshonal命令行·总装配·Worker/Link运行时"]
  WEB["@meshonal/web\nReact 19控制台·React Flow画布·可视化块"]

  HARNESS --> CORE
  KNOW --> CORE
  WFSRC --> CORE
  SANDBOX --> CORE
  SERVER --> CORE
  SERVER --> WFSRC
  SERVER --> SANDBOX
  SERVER -.->|"运行时协作注入"| HARNESS
  SERVER -.->|"运行时协作注入"| KNOW
  CLI --> CORE
  CLI --> HARNESS
  CLI --> KNOW
  CLI --> WFSRC
  CLI --> SANDBOX
  CLI --> SERVER
  WEB -.->|"仅 import type"| CORE
```

| 包名 | 路径 | 核心职责 | 运行时第三方依赖 |
| --- | --- | --- | --- |
| **`@meshonal/core`** | `packages/core` | 协议契约（`types.ts` / `interfaces.ts` / `api.ts`）、Workflow DSL、DAG 引擎、守卫/指纹/预算/Rewind、文件存储与哈希链、读模型、命令注册表、Lead、Steward、Goal-Drive、统一评测与 RSI、经验库 | `yaml`、`ajv`（仅 2 个） |
| **`@meshonal/harness`** | `packages/harness` | Claude Code、Codex、TRAE、DeepSeek Harness、Gemini CLI、Cursor Agent、Qwen Code、Kimi CLI、OpenCode、Pi、Generic CLI、Native 轻量 Agent、ACP v1 客户端、进程内 OpenAI↔Anthropic 协议桥、配额查询 | 仅 `@meshonal/core` + Node 内置 |
| **`@meshonal/knowledge`** | `packages/knowledge` | 6 类知识库（`rag`、`llm-wiki`、`database`、`api`、`code`、`history`）的接入、增量构建、BM25+向量 RRF 混合检索、只读 SQL 守卫、召回评测 | 仅 `@meshonal/core` + Node 内置 |
| **`@meshonal/workflow-source`** | `packages/workflow-source` | `.workflow.ts` 受限子集 AST 解析、Lint、最小文本区间替换、布局旁路文件、修订存储与三方合并 | `@meshonal/core`、`typescript`、`tsx` |
| **`@meshonal/sandbox`** | `packages/sandbox` | `local` / `bwrap` / `docker` 三档沙箱、代码仓镜像与叠层 `git worktree`、环境 `bootstrap` 引导、Skill 同步 | 仅 `@meshonal/core` + Node 内置 |
| **`@meshonal/server`** | `packages/server` | 原生 `node:http` REST + SSE、多空间托管、RBAC 鉴权、Team Worker Hub & SSH 设备托管、RemoteHarnessAdapter、飞书/微信/GitHub 渠道、自动化 Cron、Web 静态托管 | `@meshonal/core`、`workflow-source`、`sandbox`（加运行时桥接 `harness`/`knowledge`） |
| **`@meshonal/cli`** | `packages/cli` | `meshonal` 全量命令入口、环境诊断 `doctor`、依赖装配、远端 `meshonal worker` / `meshonal link` 及零依赖单文件 `meshonal-link.mjs` | 汇聚上述全部后端包 + `tsx` |
| **`@meshonal/web`** | `packages/web` | 节拍控制室 SPA：双模式侧栏（个人 / 空间）、首页（问总管 + 需要我处理）、需求列表与看板、需求详情（产物 / 对话 / 运行 / 验收）、运行页（画布 / 会话 / 轨迹）、协同画布、设备、自动化、统一评测、知识库、设置与调度 | `react 19`、`react-dom`、`@xyflow/react`、`lucide-react`、`@fontsource/ibm-plex-*`（core 仅类型） |

### 2.3 文件优先存储布局（项目空间与 `.meshonal/`）

```text
<spaces-root>/
  .steward/<userId>/                # 个人 Solo 管家数据（threads/ proposals/ risks.json prefs.json profile.md traces/）
  .shared/knowledge/<kbId>/         # 跨空间共享知识库
  <space>/                          # 单个项目空间（推荐本身即为 git 仓库）
    meshonal.config.json                # 空间配置：成员/职责、仓库、Harness/Provider/模型路由、沙箱、预算、自动化
    agents/<role>.md                # 角色档案（frontmatter + 行为准则 + writeScope + 默认 harness/model）
    workflows/<id>.workflow.ts      # 唯一事实源工作流代码（配旁路 <id>.layout.json）
    skills/<skill>/                 # 空间技能库（含可选 evals/ 触发与增益评测）
    knowledge/<kbId>/               # 知识库配置 kb.json、上传文档/Wiki、评测集 evals/
    requirements/<REQ-ID>/          # 需求级公共存放区（单项目布局在 .meshonal/workspaces/<REQ-ID>/）
      requirement.json              # 需求元数据与外部链接（Meego / Jira / 飞书）
      manifest.json                 # 产物清单：版本号、sha256、溯源、kind、final 标记、traceIds
      comments.jsonl                # 产物评论与讨论
      lead-notes.md                 # Lead Agent 维护的跨回合备忘
      inputs/ spec/ design/ test-plan/ cases/ scripts/ tasks/ evidence/ reviews/ reports/ decisions/
    .meshonal/
      objects/<sha256>              # 内容寻址对象存储（历史产物版本、截图证据、大文件）
      repos/<repoId>/               # 绑定代码仓库的本地镜像
      worktrees/<runId>/<nodeId>/   # 按任务隔离的 git worktree（分支 meshonal/<run>/<node>）
      runs/<RUN-ID>/
        state.json                  # RunState（节点状态、预算、路由决策、worktree 引用）
        workflow.snapshot.json      # 启动时冻结的 Workflow 快照
        events.jsonl                # 只追加 + SHA-256 哈希链事件日志（支持 gzip 归档压缩）
        context/<nodeId>.json       # 上下文账本快照与压缩记录
        transcripts/<nodeId>/       # Harness 原始完整会话记录
      goals/<REQ-ID>.json           # 需求目标与验收项（伴随 <REQ-ID>.drive.json 持续推进状态）
      space-steward/                # 空间成员共享的管家会话、提案与轨迹
      chat/                         # 需求群聊与空间讨论记录
      attention.jsonl               # 待人工处理事项（审批/回答/裁决，含 boundTo 版本绑定与限时状态）
      quality/                      # 质量哈希链、成绩单、逃逸缺陷归因与冻结检查点快照
      evals/suites/<suiteId>/runs/  # 统一基准套件运行记录（双快照 + AgentTrace + GradeResult）
      rsi/history.jsonl             # RSI 卡点挖掘与进化操作记录
      knowledge/<kbId>/v<n>/index/  # 知识库本地构建产物（倒排索引、Float32 向量、DB 结构快照）
```

---

## 三、核心业务与技术链路图

### 3.1 链路一：需求到交付的标准流水线主链路（`meshonal-standard`）

从需求进入、按改动形状自动分档路由，到 9 阶段标准交付流水线完成准出与主干合入的端到端流转：

```mermaid
flowchart LR
  REQ["需求进入\nWeb / CLI / 管家 / 飞书·微信·GitHub"] --> ROUTE["T0-T3 分档路由\n校验改动面是否相交"]
  ROUTE -->|"T0 / T1 轻量"| QF["quick-fix\n短spec -> 实现 -> 代码评审 -> 交付校验"]
  ROUTE -->|"T2 串行 / T3 并行"| S1

  subgraph S1["1. 需求理解"]
    C1["clarify 需求澄清"] --> H1["answer-clarify 人答"]
    H1 --> P1["prd 写 PRD"]
    P1 --> R1["review-prd 交叉评审\nRD+QA <=3轮 + 人确认"]
  end

  subgraph S2["2. 系分设计"]
    D1["design 系分+接口契约"] --> R2["review-design 交叉评审\nPM+QA+架构 <=3轮 + 人确认"]
  end

  subgraph S3["3. 测分设计"]
    T1["test-design 黑盒用例\n不读源码 覆盖 AC"] --> R3["review-cases 交叉评审\nPM+RD <=3轮 + 人确认"]
  end

  subgraph S4["4. 对齐冻结"]
    G1["trace-gate 追溯门禁\n每条 AC 有用例"] --> F1["freeze 冻结基线"]
  end

  subgraph S5["5. 研发 & 6. 自动化并行"]
    PL["implement Planner 拆任务\n路径重叠串行 / 不相交并行"] --> DEV["子任务: worktree 编码 -> 代码评审"]
    DEV --> INT["integration 集成任务分支"]
    AU["automate 实现测试脚本"] --> RS["review-scripts 脚本评审\n防弱化断言"]
  end

  subgraph S6["7. 研发测试 Loop"]
    LOOP["dev-test-loop 最多5轮\n执行 -> 判决归因 -> 定向修复 -> 修复CR -> 集成"]
  end

  subgraph S7["8. 影响面 & 9. 准出"]
    IMP["impact 影响面评估"] --> QR["quality-report 质量报告"]
    QR --> DC["delivery-check 交付校验\n独立 verifier 核验 AC+证据"]
    DC --> ACC["acceptance 人工准出\n绑定产物版本"]
    ACC --> MRG["merge 合入默认分支"]
    ACC --> KWB["knowledge-writeback\n提炼业务规则与教训回流"]
  end

  S1 --> S2 --> S3 --> S4
  F1 --> PL
  F1 --> AU
  INT --> LOOP
  RS --> LOOP
  LOOP --> IMP
```

### 3.2 链路二：单节点执行生命周期与安全防线链路

展示引擎调度一个 `agent` 节点时的完整内部时序——涵盖 Worktree 叠层、缓存友好上下文装配、沙箱隔离、Harness 调度、严格结构化输出修正、写权限守卫与溯源记账：

```mermaid
sequenceDiagram
  participant SCH as DAG 调度器 Runtime
  participant REPO as RepoManager / Sandbox
  participant CTX as 上下文与知识/经验层
  participant GUARD as WriteGuard 写权限守卫
  participant H as Harness / 协议桥 / 远端设备
  participant STORE as 公共存放区 & 哈希链事件

  SCH->>SCH: 检查依赖就绪 / 预算上限 / 失败指纹
  opt 写代码节点声明 repo
    SCH->>REPO: 创建或复用叠层 git worktree + 执行 bootstrap 引导
    REPO-->>SCH: 返回隔离工作目录，写 worktree.created
  end

  SCH->>CTX: 按缓存友好序装配 Prompt（稳定前缀: 角色/技能/知识/经验 -> 易变: 输入版本冻结）
  CTX-->>SCH: 写入 context/<nodeId>.json + context.assembled

  SCH->>GUARD: 记录目录快照并开启受控写窗口
  SCH->>REPO: 同步 Skills + 创建沙箱 (local / bwrap / docker)
  SCH->>H: 进空间队列、打分选 Harness (原会话/顺序/成绩/额度/负载)，出错按 fallback 降级
  loop 流式执行过程
    H-->>SCH: HarnessEvent (started / message / tool_call / usage / compaction)
    SCH->>STORE: 追加哈希链事件 + 推送 SSE 实时流
  end
  H-->>SCH: 返回最终输出与用量

  alt 节点声明输出 Schema 或语义校验
    SCH->>SCH: Ajv 完整 JSON Schema + 语义校验
    opt 校验不通过 (最多修复 N 次)
      SCH->>H: 续聊或只读追问修正 JSON (禁止改文件)
      H-->>SCH: 返回修正 JSON -> 记 output.repaired 或失败 output.invalid
    end
  end

  SCH->>SCH: 校验 completion 完成标准自检 (缺项或无证据即判失败)
  SCH->>GUARD: 结束写窗口，扫描 git diff 与未声明输出
  alt 发现越界修改 (如 dev 改了 tests/)
    GUARD->>GUARD: 排除平台、人和没有工具在跑时的改动
    GUARD-->>STORE: 记录 guard.violation，节点置 blocked/failed
  end

  SCH->>STORE: 收集声明 outputs + 保存 worktree diff -> 内容寻址新版本 + 溯源
  SCH->>STORE: 记录 knowledge.used + 更新经验统计 + 写 node.finished & state.json
```

### 3.3 链路三：判决修复 Loop 与交叉评审回打链路

`Meshonal` 最核心的两大质量保障回路——**测试失败归因修复环**与**多角色交叉评审环**：

```mermaid
flowchart TB
  subgraph LoopBox["研发测试修复 Loop (maxIterations=5, 失败指纹防空转)"]
    RUN["run-cases 执行自动化用例\n生成 evidence/ 与 summary.json"] --> CHK{"门禁是否全部通过?"}
    CHK -->|"全部通过"| EXIT["退出 Loop 进入影响面评估"]
    CHK -->|"存在失败"| FP{"失败指纹 + 输入身份\n是否重复第 2 次?"}
    FP -->|"是: 输入未变且同类失败"| SUP["retry.suppressed 抑制空转\n置 blocked 交人工裁决"]
    FP -->|"否"| JDG["judge 判决 Agent 只读上下文\n权威序: Spec > 契约 > 用例 > 脚本 > 代码"]

    JDG -->|"product_bug"| FIXC["dev 修复产品代码\nwriteScope 仅限 src/"]
    FIXC --> CR["review-fix 独立代码评审"]
    CR --> INTF["integrate-fix 集成修复分支"]
    JDG -->|"script_defect"| FIXS["automation 修复定位/等待\n禁止弱化断言"]
    JDG -->|"case_defect"| FIXK["test-designer 修正用例\n语义修改须人工确认"]
    JDG -->|"flaky"| RETRY["记录不稳定并重跑\n连续 flaky 升级为 script_defect"]
    JDG -->|"env_issue / requirement_gap\n/ test_data / deployment / permission / unknown"| HUM1["生成待办交人处理"]

    INTF & FIXS & FIXK --> VAL["改动扫描 T1–T9\n删跳测试 / 断言变弱 / 跳过校验"]
    VAL -->|"记下命中，交付校验时列出或拦截"| RUN
  end

  subgraph ReviewBox["交叉评审节点 review (记录+修订+正交状态)"]
    RSTART["开始评审修订 revision r\n锁定 targetFingerprint"] --> PAR["并行多评审者 (独立新会话 / 异构模型)\n作者不可评自己"]
    PAR --> CONT["计算问题延续观察\n新增 / 重复 / 变化 / 未提及 / 回潮"]
    CONT --> PASS{"满足 pass 规则?\n(all / majority / minScore)"}
    PASS -->|"是"| SIGN{"需要 humanSignoff?"}
    SIGN -->|"是"| HSIGN["人工确认 (绑定产物版本)"] --> RDONE["评审通过"]
    SIGN -->|"否"| RDONE
    PASS -->|"否"| ARB{"结论冲突且配 arbiter?"}
    ARB -->|"是"| ARBCALL["条件裁决者介入"] --> RAUTH
    ARB -->|"否"| STOP{"达到 maxRounds 或\n连续无进展 no_progress?"}
    STOP -->|"否"| RAUTH["作者新会话逐条修复并回应\nfixed / declined / deferred"] --> PAR
    STOP -->|"是"| EXH{"onExhausted 策略"}
    EXH -->|"rework 未超上限"| REW["打回上游节点重置\n带评审意见进入 revision r+1"]
    EXH -->|"human / 打回超上限"| HUM2["交人裁决 (放行写理由 / 打回 / 终止)"]
  end
```

### 3.4 链路四：Super Agent 管家、统一命令与多机设备池混合协作链路

覆盖个人 Solo 管家、空间共享管家、需求 Lead、Goal-Drive 以及多台 Mac / 云 Linux 异构开发机的混合编排链路：

```mermaid
flowchart TB
  USER["团队成员\nWeb 控制台 / 飞书群 / 个人微信 / GitHub Issue"] --> ENTRY["Server 网关 & 身份鉴权\nX-Meshonal-User / RBAC owner·member·viewer"]

  ENTRY --> STEW["管家 Agent Steward\n工具 = 统一命令注册表 + 只读感知 + 设备池 + show 可视化块"]
  STEW -->|"只读回答"| UI["<=3句结论 + 服务端校验/预设展开的 StewardBlock\n(读数 / 交付泳道 / 风险 / 待办)"]

  STEW -->|"档位 1: Direct 单机直派"| HUB["Team Worker Hub\n空间设备注册 / 多槽并发调度 / 事件总线"]
  STEW -->|"档位 2: Parallel Fan-out\n2-8 子任务并发扇出"| HUB
  STEW -->|"档位 3: 写配置·改流程·建需求·启流程"| PROP["生成变更提案 Proposal\n绑定步骤 SHA-256 + 风险定级"]

  PROP -->|"高/中风险人审\n(低风险可选自动)"| APPROVE["预览 Diff / 画布幽灵层 -> 人批准"]
  APPROVE --> CMDREG["core/commands 统一命令注册表\n顺序执行 / 失败自动回滚 / 24h 可撤销"]
  CMDREG -->|"继续回复执行结果"| STEW

  STEW -->|"需求内事务转达 ask_lead"| LEAD["需求群聊 Lead Agent\n每次触发新会话 + lead-notes.md"]
  GOAL["Goal-Drive 后台驱动\n按验收项证据推进 / 环境熔断 / 停滞检测"] --> LEAD
  LEAD -->|"动作 JSON 校验"| CMDREG
  CMDREG --> ENG["核心 DAG 引擎\n正式流水线 / Ad-hoc 临时任务"]

  ENG -->|"selector.target 指向远端"| REM["RemoteHarnessAdapter\n实现标准 HarnessAdapter + 降级链"]
  REM --> HUB

  HUB <-->|"出站 HTTPS / 反向代理\n配对码 + Bearer Token"| MAC["Mac 节点 (零依赖 meshonal-link.mjs)\n自动发现: claude-code / codex / pi / antigravity(ACP)\n多槽位 + 独立 git worktree 隔离"]
  HUB <-->|"SSH 托管一键反向隧道\nSshDeviceManager 自动轮换 Token"| LINUX["云 Linux 节点 (meshonal link / worker)\n自动发现: codex / claude-code / opencode / 自定义 ACP\n多槽位 + 独立 git worktree 隔离"]
```

### 3.5 链路五：Harness × LLM API 自由搭配与内置协议桥链路

展示 `Meshonal` 如何实现“任意 Harness × 任意 LLM API 自由搭配”，且完全不修改用户本机 CLI 配置文件、密钥不泄露给子进程：

```mermaid
flowchart LR
  SEL["节点/角色/管家配置\nHarnessSelector (harness + model + fallback)"] --> QUOTA["调度 (docs/design/49)\n跳过熔断与额度用完的，其余打分排队"]
  QUOTA --> PAIR["resolvePairing(harness, provider)"]

  PAIR -->|"未选 provider"| BUNDLED["自带模式\n使用 Harness 自身登录/默认模型"]
  PAIR -->|"协议集合有交集"| DIRECT["直连模式\n按 Harness 原生方式注入 Provider"]
  PAIR -->|"协议无交集但桥支持"| BRIDGE_M["桥接模式\n动态开启进程内一次性路由"]
  PAIR -->|"均不满足"| FALL["触发 fallback 降级链\n或报错标明协议差异"]

  subgraph Inject["无侵入原生注入 (不改 ~/.claude ~/.codex ~/.pi)"]
    direction TB
    INJ1["Claude Code / ACP: ANTHROPIC_BASE_URL + AUTH_TOKEN"]
    INJ2["Codex / TRAE: -c model_providers.* + wire_api=responses"]
    INJ3["Pi: 临时扩展文件 pi.registerProvider()"]
    INJ4["Native: 进程内直调 Provider 客户端"]
  end

  DIRECT --> Inject
  BUNDLED --> RUNNER["执行子进程 / ACP stdio JSON-RPC"]
  Inject --> RUNNER

  subgraph Bridge["内置协议桥 @meshonal/harness/bridge (127.0.0.1 随机端口)"]
    ROUTE["一次性路由 /r/<routeId> + 一次性 Token\n调用结束立即销毁, 密钥不出桥进程"]
    NORM["下游入口解析\nAnthropic Messages / OpenAI Responses -> 统一内部请求"]
    STREAM["流式双向翻译\n正文·thinking/reasoning往返·工具映射(含 apply_patch)·保活·错误脱敏"]
    UP["上游客户端\nOpenAI Chat Completions / Anthropic Messages"]
    ROUTE --> NORM --> STREAM --> UP
  end

  BRIDGE_M --> Inject
  RUNNER -->|"桥接路由 + 一次性 Token"| ROUTE
  UP --> API["上游 LLM API\nOpenAI / Anthropic / DeepSeek / Moonshot / GLM / MiniMax / 方舟 / OpenRouter / Ollama"]
  RUNNER -->|"直连 / 自带"| API
```

### 3.6 链路六：`.workflow.ts` 双向协同编辑与统一评测自进化闭环

#### 6a. 人拖拽画布与 AI 改源码的双向协同编辑链路

```mermaid
sequenceDiagram
  participant UI as Web React Flow 画布
  participant API as Server Workflow Routes
  participant SRC as @meshonal/workflow-source
  participant FS as .workflow.ts + .layout.json
  participant AI as Coding Agent / 管家提案

  UI->>API: PATCH 编辑操作 (加删节点/连线/改属性) + baseRevision
  API->>SRC: parseWorkflowSource + applyEdits (TS AST 最小文本替换)
  Note over SRC: 仅替换受影响字符区间，保留注释缩进与代码表达式；坐标另存旁路 .layout.json
  SRC-->>API: 返回新源码 + 静态子集/DAG 校验结果
  API->>API: 校验 baseRevision 乐观锁 (冲突时尝试三方合并)
  API->>FS: 受控写入 .workflow.ts + 记修订历史 (+ git commit)
  API-->>UI: 返回新修订与校验状态

  AI->>FS: 直接修改 .workflow.ts (或通过管家提案写入)
  FS-->>API: 检测文件修订变化 -> 同样执行子集解析与 DAG 校验
  API-->>UI: SSE workflow.changed 事件 (画布增量刷新并高亮差异)
```

#### 6b. 统一评测（Eval）、质量归因与 RSI 自进化闭环

```mermaid
flowchart LR
  subgraph Sources["多源观测输入"]
    S_WF["Workflow 运行事件\nExecutionTrace"]
    S_ST["Steward 管家对话\n真实用量 + Tool Spans"]
    S_KB["知识库查询日志\nHits + knowledge.used"]
    S_DEF["生产逃逸缺陷\n五条件人工归因"]
  end

  Sources --> TRACE["统一轨迹模型 AgentTrace\nRecipeKey 配方哈希 / OTel GenAI 导出"]
  TRACE -->|"坏例一键沉淀\ntraceToSuiteCase"| CASES["Git 版本化基准套件\nEvalSuite JSONL (含难度与标签)"]

  CASES --> RUNNER["评测运行器\n只读检查点快照 / 沙箱隔离 worktree 写型回放"]
  RUNNER --> L1["L1 确定性代码校验\nRegex / JSON Schema / 单测命令 (0 Token)"]
  L1 -->|"Hard 失败短路"| SCORE
  L1 -->|"通过"| L2["L2 轨迹过程断言\n必调/禁调工具 / 零报错 / 预算 / 无空转 (0 Token)"]
  L2 -->|"Hard 失败短路"| SCORE
  L2 -->|"通过"| L3["L3 结构化语义裁判\n多维加权 Rubric + 必填证据 (异构模型)"]
  L3 --> SCORE["双快照汇总报告\nPass@1 (Wilson 95%) / Pass^k / 帕累托 A-B 对比"]

  SCORE --> CAL["评委校准 Meta-Eval\n人工标注 dev/holdout 留出集\n检验误放行率 <=10% & Kappa >=0.70"]

  TRACE --> RSI["零 Token RSI 6 维卡点挖掘\n框架 / 路由 / 流程 / Skill / 知识库 / 守卫经验"]
  S_WF --> LESSONS["软层经验库 Lessons\n试用->启用->退役 + 15% 对照组 + 守卫禁改门禁"]

  RSI -->|"一键生成治理提案"| IMPROVE["优化路由 / 补预检门禁 / 升级 Skill & 知识库"]
  SCORE -->|"发布门槛校验"| IMPROVE
  LESSONS -->|"下一次运行召回 <=3条"| S_WF
```

---

## 四、技术选型全景与架构权衡

### 4.1 技术选型总览表

| 领域 | 选型与版本 | 在项目中的实际应用 | 选型理由 |
| --- | --- | --- | --- |
| **语言与运行时** | TypeScript `5.7` (strict + `noUncheckedIndexedAccess` + `verbatimModuleSyntax`) + Node.js `>=20.12` 原生 ESM (`NodeNext`) + `tsx 4.x` | 全部 8 个包统一 TypeScript 强类型契约；`.workflow.ts` 运行时直接加载执行 | 全栈同构语言、编译期消除协议漂移、`tsx` 实现工作流代码零预编译直跑 |
| **后端 HTTP / 实时推送** | 纯 Node 原生 `node:http` + 自研轻量前缀路由器 + 原生 SSE (`text/event-stream`) | `@meshonal/server` 全部 API、多空间前缀分发、静态资源托管、实时事件流与心跳保活 | **零 Web 框架依赖**（无 Express/Fastify/Koa），启动快、包体极小、完全掌控流式连接与安全头 |
| **Schema 与数据格式** | `ajv ^8.20` (JSON Schema draft 2020-12) + `yaml ^2.9` | 节点严格结构化输出校验、命令参数校验、角色档案 Markdown frontmatter 与配置解析 | Ajv 是业界最完备的 JSON Schema 校验器，配合自研严格化变换满足 OpenAI/Anthropic 原生约束 |
| **工作流 AST 协同引擎** | TypeScript Compiler API (`typescript`) | `@meshonal/workflow-source` 解析 `.workflow.ts` 受限子集、精确定位源码范围并做最小文本替换 | 复用官方编译器 AST 能力，避免正则脆弱性，不重打全文件，保留人类注释和任意 TS 表达式 |
| **存储与审计日志** | 本地文件系统（JSON / JSONL）+ 内容寻址对象存储（SHA-256）+ 文件锁 & 原子重命名 + 256MB LRU 增量 Tail 缓存 | `.meshonal/` 全套持久化、防篡改哈希链 `events.jsonl`、gzip 事件归档压缩、质量链 | 文件即事实源，天然适配 Git 与 CLI；通过文件签名（inode/size/mtime）增量读和 LRU 缓存解决大日志并发读性能 |
| **沙箱与代码隔离** | 三档可插拔 `SandboxProvider`（`local` / Linux `bubblewrap` / `docker`）+ Git 镜像仓 + `git worktree` + macOS `sandbox-exec` | 任务级代码隔离、只读挂载快照与知识库、网络策略限制、worktree 叠层继承与环境 bootstrap | 兼顾本地开发零门槛（无需强制装 Docker）与云端 Linux 生产多任务强隔离 |
| **AI 执行层与协议** | 自研多适配器层（CLI 流解析 + 纯 Node ACP v1 JSON-RPC + Native 轻量循环）+ 进程内 `node:http` 协议桥 | 接入 12+ CLI/ACP Agent、任意自定义 CLI 与国内外主流 OpenAI/Anthropic 兼容 API | 不绑死任一 SDK（不引入重型 LangChain/LlamaIndex），对流式事件、工具调用、思考链和密钥脱敏具备 100% 掌控力 |
| **知识检索与向量** | `ripgrep` (`rg`) + 本地倒排 BM25 + Float32 本地向量暴力余弦 + RRF 融合 + 只读 SQL 守卫 | `@meshonal/knowledge` 6 类知识源检索与召回评测 | 十万级文本块以内本地 Float32 余弦检索性能足够且**零原生二进制/外部向量库依赖**，保持单机开箱即用 |
| **前端架构与可视化** | React `19` + Vite `6` + `@xyflow/react ^12.4` + `lucide-react` + 自研极简 History Router + 原生 CSS（OKLCH `light-dark()` + Container Queries）+ `@fontsource/ibm-plex-sans/mono` | 节拍控制室控制台、DAG 实时画布、协同编辑器、生成式领域组件块（`components/viz/`）、按路由分包与空闲预取 | 放弃 Tailwind / Redux / React Router 等重型外设，用原生 CSS 变量与容器查询精准落实现代高密度控制台美学，首屏轻量可控 |
| **多机远程执行端** | 单文件零依赖 ESM 脚本 `meshonal-link.mjs`（仅用 `node:*`）+ SSH 反向隧道 + `launchd`/`systemd` 服务管理 | Mac / 云 Linux 节点一键配对或 SSH 托管直连、多 Agent 自动发现、多槽 `git worktree` 隔离 | 开发机无需 `npm install` 或拉取整仓，只需 Node ≥ 20.12 即可安全上线 |
| **测试、质量门禁与部署** | `vitest 3` + `playwright-core 1.56` + 自研静态审计脚本（`motion:audit` / `ux:audit` / `layout-audit`）+ 多阶段 `Dockerfile` (Node 22 + git + rg + bwrap) | 全仓单元/集成测试、浏览器 E2E/自动化、UI 动效与布局自动化审计、容器化交付 | 用代码把代码质量、动效性能规范和布局预算固化为自动化检查 |

### 4.2 关键架构取舍（Trade-offs）

| 关键抉择 | 为什么这样选 | 带来的代价 | Meshonal 的工程补偿措施 |
| --- | --- | --- | --- |
| **Workflow 用 TS 代码而非 YAML/JSON** | 复用钩子函数、强类型检查、动态 Prompt、`until` 条件与 Planner 展开都需要真正的代码表达力 | 非研发人员直接编辑代码门槛高；画布双向同步复杂 | 定义 `.workflow.ts` 受限子集，`workflow-source` 做 AST 最小文本替换 + 旁路 `.layout.json`，代码表达式在画布显示为可编辑代码块 |
| **文件优先存储，暂不强依赖外部 DB** | 人与 Agent 直接读写同一目录、天然 Git 审计、无服务进程时 CLI 也能独立运行 | 并发写安全、大日志文件重复扫描耗时、跨运行聚合查询效率受限 | 全链路 `withFileLock` + 原子写；`fs-events.ts` 实现基于 inode/offset 的 256MB LRU 增量缓存与 gzip 压缩；预留只做索引的 SQLite 扩展位 |
| **极致克制的第三方依赖（核心仅 `yaml`+`ajv`）** | 降低供应链风险、避免框架升级绑架、冷启动快、安全边界完全透明 | HTTP 路由、前端路由、BM25/向量检索、ACP 协议栈、协议桥均需自研维护 | 抽象清晰的 `interfaces.ts` 契约，各子系统模块化拆包并配高覆盖率 Vitest 测试 |
| **不自研通用 Coding Agent，主打多 Harness 编排** | Claude Code / Codex / Pi / Antigravity 等专业编码 Agent 迭代极快，重造轮子性价比极低 | 各家 CLI 参数、流格式、API 协议、结构化输出参差不齐 | 统一 `HarnessAdapter` 抽象 + ACP v1 标准化 + 进程内协议桥 + 引擎侧 Ajv 强校验与修正追问 |
| **会话级选 Harness，不在单次会话中途切模型** | 不同 Harness 的工具调用上下文与隐式状态无法无损热迁移 | 同一任务内想换不同强项的模型需拆分粒度 | 通过 DAG 节点拆分实现“按角色与阶段选型”（如 PM/评审/编码/验证各用最合适模型），节点级提供 `fallback` 降级链 |
| **进程内内置协议桥，而非依赖外置网关（如 LiteLLM）** | 零额外部署运维，用户点选“搭配矩阵”即用；密钥留在宿主进程内存不进子进程 | 协议桥需自主维护流式事件、思考链字段与特殊工具（如 `apply_patch`）翻译 | 严格限定回环地址 `127.0.0.1` + 一次性路由与 Token，用完即焚；通过真实 API 往返测试覆盖核心转换对 |
| **执行器以“出站轮询 + SSH 托管”连 Hub，而非 Hub 直连内网机器** | 个人 Mac / 内网开发机通常没有公网 IP 且在防火墙后 | 存在轮询延迟与长连接状态管理需求 | 设计 `poll / events / heartbeat / finish` 租约协议，设备断连租约过期自动止损；提供 `SshDeviceManager` 一键反向隧道托管 |

---

## 五、核心领域模型与机制速查

### 5.1 9 种 DAG 节点类型与 10 种运行状态

- **9 种节点类型（`NodeKind`）**：
  - `script`（确定性脚本/函数）、`agent`（AI 角色执行）、`gate`（确定性/Rubric/交付校验门禁）、`human`（人工审批/回答/裁决，支持限时提醒与绑定产物版本）、`judge`（失败根因判决与动态路由）、`loop`（有界循环容器 + `until` 收敛条件）、`planner`（有边界的动态子任务展开 + 写路径冲突自动串行）、`review`（多角色独立上下文交叉评审 + 修订回打）、`subflow`（子流程嵌套）。
- **10 种节点状态（`NodeStatus`）**：
  - `pending`、`ready`、`running`、`succeeded`、`failed`、`blocked`（缺输入/守卫拦截/引导失败/重复指纹抑制）、`waiting_human`、`skipped`、`stale`（上游语义修改导致过期）、`cancelled`。

### 5.2 11 类判决根因与 6 类知识库

- **11 类判决根因（`VerdictCategory`）**：
  `product_bug`（代码缺陷）、`case_defect`（用例缺陷）、`script_defect`（脚本缺陷）、`env_issue`（环境问题）、`flaky`（不稳定）、`requirement_gap`（需求缺口）、`test_data`（测试数据）、`deployment`（部署问题）、`permission`（鉴权权限）、`external_dependency`（外部依赖）、`unknown`（交人）。
- **6 类知识库（`KnowledgeKind`）**：
  `rag`（混合文档检索）、`llm-wiki`（基于 Git 可由 Agent 从源码生成与增量维护的模块百科）、`database`（只读事务 + 自动 `LIMIT` + 敏感列脱敏）、`api`（OpenAPI 导入 + 只开允许操作）、`code`（ripgrep / CodeGraph）、`history`（git log + 过往需求存放区）。

### 5.3 外部参考与工程吸收谱系

Meshonal 在演进中广泛吸收了开源生态与一线工程实践的精华，并全部内化为统一架构：

- **精益生产节拍理念**：按节拍流转、门禁准入、控制台“节拍控制室”视觉母题。
- **Metis**：按改动形状 T0–T3 分档、运行时强制禁止作者自审、失败指纹抑制空转、带对照组与守卫的自学习软层。
- **OpenBitFun**：评审记录与修订分离、正交状态（阶段/结论/覆盖/新鲜度）、问题延续观察与人工处置分离、缓存友好 Prompt 拼接、动效静态审计。
- **秘秘 Mimi & intelligence-ui**：管家生成式领域组件块（`StewardBlock`）、服务端校验与真实数据预设展开、从“长文回复”转向“可点击的决策界面”。
- **MeowCode & Agent HUD**：动词开头的跨 Harness 动作清单、检查点与回退预览、有状态的原创 Agent 形象（角色蜂）、转达回执与派活跳数上限。
- **Collie / Persona / Orca**：一次性配对码出站接入、单文件零依赖 Link 常驻服务、SSH 托管一键直连、同机多槽位 `git worktree` 并发隔离、Super Agent 三档混合编排。

---

## 六、延伸阅读索引

- **愿景与整体框架**：[00-愿景与问题.md](docs/design/00-愿景与问题.md) · [02-总体架构.md](docs/design/02-总体架构.md) · [19-外部参考与改进.md](docs/design/19-外部参考与改进.md)
- **核心引擎与质量保障**：[03-workflow即代码与DAG.md](docs/design/03-workflow即代码与DAG.md) · [04-公共存放区.md](docs/design/04-公共存放区.md) · [05-判决Agent与修复Loop.md](docs/design/05-判决Agent与修复Loop.md) · [18-评审机制与默认流水线.md](docs/design/18-评审机制与默认流水线.md)
- **协作、编辑与基础设施**：[15-需求群聊与Lead-Agent.md](docs/design/15-需求群聊与Lead-Agent.md) · [16-工作流协同编辑.md](docs/design/16-工作流协同编辑.md) · [17-文件系统与沙箱.md](docs/design/17-文件系统与沙箱.md) · [22-管家与操作体验.md](docs/design/22-管家与操作体验.md) · [23-知识库体系.md](docs/design/23-知识库体系.md)
- **前沿扩展与评测进化**：[31-Harness与LLM自由搭配和严格结构化输出.md](docs/design/31-Harness与LLM自由搭配和严格结构化输出.md) · [34-统一评测与基准体系.md](docs/design/34-统一评测与基准体系.md) · [35-多机设备池与混合Agent编排.md](docs/design/35-多机设备池与混合Agent编排.md)
- **视觉与产品规范**：[PRODUCT.md](PRODUCT.md) · [DESIGN.md](DESIGN.md)
