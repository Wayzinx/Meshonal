<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/banner-dark.zh-CN.svg">
  <img src="docs/assets/readme/banner-light.zh-CN.svg" alt="Meshonal — 按节拍推进的 AI 交付控制室 · 验证优先 · 全程可审计" width="100%">
</picture>

[English](README.md) · **简体中文**

### 让 AI 写代码已不再是瓶颈——证明它真的交付对了才是。<br>让多角色编码 Agent 按同一节拍分工，过确定性门禁再流转，人只在例外处拍板。

[![agent: Claude Code](docs/assets/readme/badge-claude-code.svg)](#进阶与参考) [![agent: Codex](docs/assets/readme/badge-codex.svg)](#进阶与参考) [![agent: Antigravity](docs/assets/readme/badge-antigravity.svg)](#进阶与参考) [![agent: Cursor](docs/assets/readme/badge-cursor.svg)](#进阶与参考) [![agent: Gemini CLI](docs/assets/readme/badge-gemini-cli.svg)](#进阶与参考) [![agent: OpenCode](docs/assets/readme/badge-opencode.svg)](#进阶与参考) [![agent: DeepSeek](docs/assets/readme/badge-deepseek.svg)](#进阶与参考) [![protocol: ACP / Custom CLI](docs/assets/readme/badge-acp.svg)](#进阶与参考)<br>
[![surface: Control Room UI](docs/assets/readme/badge-web.svg)](#为什么用-meshonal) [![channel: Feishu / Lark](docs/assets/readme/badge-feishu.svg)](examples/team-delivery/feishu.md) [![channel: WeChat](docs/assets/readme/badge-wechat.svg)](examples/team-delivery/wechat.md) [![channel: GitHub Issues](docs/assets/readme/badge-github.svg)](examples/team-delivery/github.md) [![fleet: Mac · Linux Link](docs/assets/readme/badge-devices.svg)](examples/team-delivery/README.md)<br>
[![engine: TS DAG](docs/assets/readme/badge-dag.svg)](#流程即代码) [![verify: Judge Agent](docs/assets/readme/badge-judge.svg)](docs/design/05-判决Agent与修复Loop.md) [![routing: Protocol Bridge](docs/assets/readme/badge-bridge.svg)](docs/design/31-Harness与LLM自由搭配和严格结构化输出.md) [![quality: Eval · Pass^k · RSI](docs/assets/readme/badge-eval.svg)](docs/design/34-统一评测与基准体系.md) [![license: MIT](docs/assets/readme/badge-mit.svg)](LICENSE)

[快速开始](#快速开始) · [为什么用 Meshonal](#为什么用-meshonal) · [系统架构](#系统架构) · [流程即代码](#流程即代码) · [进阶与参考](#进阶与参考) · [文档](#文档)

</div>

<br>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/screen-overview-dark.png">
  <img src="docs/assets/readme/screen-overview-light.png" alt="Meshonal 节拍控制室总览：交付泳道、验证读数、14 天趋势与实时需求状态" width="100%">
</picture>

<p align="center"><sub><b>Meshonal 节拍控制室</b>（内置 <code>?mock=1</code> 实时演示界面，自动跟随深浅主题）——无真实运行时画面保持安静；需求逐站过门禁推进，所有例外与拍板信息都在手边。</sub></p>

> **`COMPLETED ≠ PASS`（调度结束不等于业务通过）。** Meshonal 是一套开源、文件优先（File-First）的 AI 软件交付控制室：需求进入独立的公共存放区，按角色分工的 **节拍蜂（Meshonal Bees）** 依据 TypeScript 定义的 DAG 或多机混合编排在你的 Mac / 云 Linux 上协同交付；测试失败先由只读的 **判决 Agent** 归因再定向隔离修复；每个节点的输入、产物、上下文账本、评审轮次与 SHA-256 哈希链事件全部落盘，全程可追溯、可审计、可人工介入后断点重跑。

---

## 为什么用 Meshonal

- **验证优先，拒绝假通过（`COMPLETED ≠ PASS`）。** 生成者与验证者物理及上下文双隔离：`dev` 的 `writeScope` 不含测试目录，`test-designer` 黑盒读 PRD 与契约写用例，节点写到范围外，`WriteGuard` 就判它失败。用例失败先交由只读 **判决 Agent** 归因（`product_bug` / `case_defect` / `script_defect` / `env_issue` / `flaky` / `requirement_gap` 等 11 类），定向路由给对应角色修复后重跑。交付门禁 fail-closed：**写代码的 agent 自己填的测试结果不算数**。内置流水线由平台执行用例并记下被测提交，之后产品代码再改就算过期。[判决 Agent 与修复 Loop](docs/design/05-判决Agent与修复Loop.md) · [准出可信](docs/design/50-准出可信与等外部事件.md)
- **带着工具分工的节拍蜂，交叉评审杜绝自审。** 控制台里每个 Agent 都是一只带角色道具的节拍蜂——产品（便签）、架构（尺子）、开发（扳手）、测试（试管）、评审（放大镜）、判决（法槌）、Lead（指挥棒）、管家（铃铛）。`review` 节点在定义期静态禁止作者评自己，多评审者独立会话并行审阅，支持异构厂商模型互补。[评审机制与默认流水线](docs/design/18-评审机制与默认流水线.md)
- **Super Agent 管家 + 三档混合编排。** 在个人 Solo 模式或团队项目空间打开 **管家（Steward）**（同时支持 Web、飞书群、个人微信、GitHub Issue）。回复严格控制在「≤ 3 句结论 + 服务端校验的**生成式领域 UI 块**」，写操作坚持 *管家提案（绑定 SHA-256）→ 人审批准 → 失败自动回滚 / 24h 可撤销*。按改动形状（**T0–T3**）平滑切换三档编排：单机直派、2–8 子任务并发扇出、或正式门禁 DAG。[管家与操作体验](docs/design/22-管家与操作体验.md)
- **需求级公共存放区 + 防篡改哈希链审计。** PRD、spec、系分、用例、证据、评审记录与报告按需求集中存放在版本化、内容寻址的目录（`.meshonal/`）中，人机共读共写——绕过引擎的人工改动会被自动识别（语义修改传播 `stale`，措辞微调不触发无效重跑），并生成 SHA-256 哈希链事件日志与 `需求 → AC → 用例 → 证据 → 判决` 全链路追溯图。[公共存放区](docs/design/04-公共存放区.md) · [追溯与审计](docs/design/06-追溯与审计.md)
- **任意 Harness × 任意 LLM API 自由搭配，零全局配置污染。** Claude Code、Codex、Antigravity、Cursor、Gemini CLI、OpenCode、DeepSeek Harness、TRAE、Kimi、Qwen、Pi 或任意自定义 CLI，均可按角色或节点自由挂载任意 OpenAI / Anthropic 兼容模型。协议匹配时按子进程原生注入，**绝不修改 `~/.claude` / `~/.codex`**；协议不匹配时自动走进程内 `127.0.0.1` **一次性 Token 协议桥**，支持熔断与降级链。[Harness × LLM 自由搭配](docs/design/31-Harness与LLM自由搭配和严格结构化输出.md)
- **多机设备池与团队共享空间。** 在「设备与 Agent → 添加电脑」下载零依赖单文件 `meshonal-link.mjs` 扫码/配对码接入 Mac，或用托管 SSH 反向隧道一键接入云 Linux——自动发现本机已装 Agent，多槽位 `git worktree` 并发隔离，无缝融入同一条 DAG 或管家调度。[多机设备池与混合编排](docs/design/35-多机设备池与混合Agent编排.md)
- **6 类存量知识库 + 统一评测（`Pass^k`）与 RSI 自进化。** 内置 `RAG`、`LLM-Wiki`、只读 `Database`、`OpenAPI`、`Code`、`History` 六类可插拔知识库。自动沉淀 OTel 兼容 `AgentTrace`，支持三层混合评分器（确定性 → 轨迹 → 校准语义裁判）、$\text{Pass}^k$ 稳定性基准、**零 Token 6 维 RSI 卡点挖掘**与带 15% 对照组的软层经验库（`Lessons`）。[知识库体系](docs/design/23-知识库体系.md) · [统一评测与基准体系](docs/design/34-统一评测与基准体系.md)

<table>
<tr>
<td width="50%">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/screen-run-dag-dark.png">
  <img src="docs/assets/readme/screen-run-dag-light.png" alt="React Flow 实时执行 DAG 画布、阶段轨道与判决归因环">
</picture>
<br><sub><b>实时 DAG 与判决环</b>：阶段轨道推进、交互式画布、上下文账本与根因定向修复</sub>
</td>
<td width="50%">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/screen-steward-dark.png">
  <img src="docs/assets/readme/screen-steward-light.png" alt="空间管家 Super Agent、生成式领域 UI 块与 SHA-256 变更提案">
</picture>
<br><sub><b>空间管家 Steward</b>：&le; 3 句结论配服务端校验的生成式 UI 块与人审变更提案</sub>
</td>
</tr>
<tr>
<td width="50%">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/screen-requirement-dark.png">
  <img src="docs/assets/readme/screen-requirement-light.png" alt="需求级公共存放区、交叉评审记录与全链路追溯视图">
</picture>
<br><sub><b>需求公共存放区</b>：版本化产物、交叉评审、Lead 群聊与 AC 到证据的追溯链</sub>
</td>
<td width="50%">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/screen-eval-dark.png">
  <img src="docs/assets/readme/screen-eval-light.png" alt="统一评测成绩单、Pass^k 稳定性基准与 6 维 RSI 卡点进化">
</picture>
<br><sub><b>统一评测与 RSI</b>：节点 / 技能成绩单、<code>Pass^k</code> 稳定性套件与 6 维卡点自进化</sub>
</td>
</tr>
</table>

---

## 快速开始

需要 **Node.js ≥ 20.12**（文件优先架构，无需外置数据库）。

```bash
git clone https://github.com/Wayzinx/Meshonal.git && cd Meshonal
npm install
npm run build
npm run demo                                                   # 用 mock 跑通示例需求：失败 → 判决 → 修复 → 通过
npm run meshonal -- serve --project examples/hello-delivery    # 启动 Web 控制台（默认 http://127.0.0.1:4870）
```

随时检查本机已发现的 CLI Harness、模型 Provider 与插件状态：

```bash
npm run meshonal -- doctor --project examples/hello-delivery
```

> [!TIP]
> **想先直接看控制台界面？** 运行 `npm run dev:web` 并打开 `http://localhost:5173/?mock=1`——前端自带完整演示数据（6 个需求、多次运行、判决、评审与度量），支持浅色暖纸 / 深色石墨夜主题。

<details>
<summary><b>让本机 AI 助手帮你一键安装并自检 Meshonal</b></summary>

直接把下面这段粘贴给 Claude Code、Codex、Cursor 或任意本地编码 Agent：

```text
请帮我在当前工作区构建并验证 Meshonal：
1. 检查 Node.js 版本（需要 >= 20.12）。
2. 执行 `npm install && npm run build`。
3. 执行 `npm run demo`，确认「失败 -> 判决 -> 修复 -> 通过」闭环跑通。
4. 执行 `npm run meshonal -- doctor --project examples/hello-delivery`，向我汇报本机已发现的 Harness 和模型 Provider。
5. 严禁修改我本机的全局 ~/.claude、~/.codex 或 ~/.pi 配置文件。
```

</details>

<details>
<summary><b>体验更多演示场景（标准交付线、需求群聊、轻量快修、管家）</b></summary>

```bash
npm run demo:standard     # 完整门禁流水线（需求澄清 → 系分 → 黑盒用例 → 冻结 → 研发测试 Loop → 准出）
npm run demo:chat         # 需求群聊与 Lead Agent 动作驱动
npm run demo:quick        # T0/T1 轻量快速修复链路
npm run demo:steward      # 管家问答、生成式领域 UI 块与变更提案流
```

</details>

---

## 系统架构

<p align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/architecture-dark.zh-CN.svg">
  <img src="docs/assets/readme/architecture-light.zh-CN.svg" alt="Meshonal 分层架构：交互入口与团队渠道、智能协同与编排控制面、验证优先核心引擎、知识协议桥与多机执行层" width="100%">
</picture>
</p>

### 一条需求如何按节拍交付

```text
  需求进入（Web / CLI / 管家 / 飞书 · 微信 · GitHub）
        │
        ▼
  T0–T3 改动形状路由 ──▶ T0/T1：quick-fix（短 spec → 实现 → 代码评审 → 交付校验）
        │
        ▼ T2 串行 / T3 并行
  [1. 需求澄清与 PRD] ──▶ [2. 系分与契约] ──▶ [3. 黑盒用例] ──▶ [4. 追溯门禁与冻结]
                                                                       │
                              ┌────────────────────────────────────────┘
                              ▼
                  ┌─── 研发测试判决 Loop（最多 5 轮 · 失败指纹防空转）────────────────────┐
                  │  执行用例 ──▶ 失败？ ──▶ 判决 Agent（只读）──▶ 按根因路由：             │
                  │    • product_bug   → dev（仅写 src/）→ 修复评审 → 集成                 │
                  │    • script_defect → automation（禁止弱化断言）                        │
                  │    • case_defect   → test-designer（语义修改须人工确认）                │
                  │    • env / req_gap → 生成待办交人处理（绑定产物版本）                   │
                  │  平台执行用例、记下被测提交 ──▶ 重跑直到全绿                           │
                  └──────────────────────────────────────────────────────────────────────┘
                              │
                              ▼
          [影响面评估] ──▶ [交付校验（fail-closed）] ──▶ [人工准出] ──▶ [合入主干 + 知识回流]
```

> [!NOTE]
> **确定的交给代码，不确定的交给模型。** DAG 调度、`WriteGuard` 写权限 diff 守卫、Ajv 严格 JSON Schema 校验与修正、失败指纹抑制、SHA-256 哈希链、预算上限与 L1/L2 评测断言全部由确定性 TypeScript 代码强制执行，不靠提示词自觉。

---

## 流程即代码

`.workflow.ts` 是唯一事实源。在 Web React Flow 画布上拖拽编辑会通过 TypeScript AST 做**最小文本区间替换**（完整保留人工注释与代码表达式），而 AI 或工程师也可以直接修改同一份文件，底层以乐观锁与三方合并保障协同不丢改动。

```ts
import { defineWorkflow, agent, human, judge, loop, script } from '@meshonal/core'

export default defineWorkflow({
  id: 'mini',
  title: '最小验证流水线',
  version: '0.1.0',
  stages: [
    { id: 'spec', title: '需求' },
    { id: 'loop', title: '研发测试' },
  ],
  nodes: [
    agent({
      id: 'spec', title: '写 spec', stage: 'spec', role: 'pm',
      prompt: '基于需求输入起草结构化 spec 与验收标准。',
      outputs: [{ path: 'spec/spec.md', kind: 'spec' }],
    }),
    human({
      id: 'review', title: '人工评审', stage: 'spec',
      needs: ['spec'], form: 'approve', ask: '确认 spec 无误后进入研发',
    }),
    loop({
      id: 'dev-test', title: '研发测试 Loop', stage: 'loop',
      needs: ['review'], maxIterations: 5,
      until: (ctx) => (ctx.resultOf('run') as { failures: unknown[] }).failures.length === 0,
      body: [
        script({ id: 'run', title: '执行用例', run: 'npm test' }),
        judge({
          id: 'judge', title: '根因判决', role: 'judge',
          needs: ['run'], target: 'run', routes: { product_bug: 'fix' },
        }),
        agent({ id: 'fix', title: '定向修复', role: 'dev', needs: ['judge'], prompt: '仅在 src/ 内修复根因。' }),
      ],
    }),
  ],
})
```

完整流水线模板：[meshonal-standard.workflow.ts](templates/workflows/meshonal-standard.workflow.ts) · [quick-fix.workflow.ts](templates/workflows/quick-fix.workflow.ts) · [sdlc.workflow.ts](templates/workflows/sdlc.workflow.ts)

---

## 进阶与参考

<details>
<summary><b>支持的 Harness、大模型 API 与内置协议桥</b></summary>

| 类别 | 支持范围 |
|---|---|
| **内置 Agent Harness** | Claude Code（CLI & ACP）、Codex、Antigravity（ACP）、Cursor Agent、Gemini CLI、TRAE、DeepSeek Harness、Qwen Code、Kimi CLI、OpenCode、Pi、Goose、Copilot、Hermes、OpenClaw、`mock` |
| **任意 CLI（零代码接入）** | 在 `meshonal.config.json` 的 `harnesses` 中声明命令模板与输出映射（如 Aider 或内部自研 CLI） |
| **LLM API Provider** | OpenAI 兼容（OpenAI、DeepSeek、Kimi / Moonshot、智谱 GLM、通义千问 / 百炼、火山方舟、MiniMax、硅基流动、OpenRouter、Azure、Ollama、vLLM、LM Studio、LiteLLM）、Anthropic 兼容 |
| **Harness × 模型自由搭配** | 支持按角色或节点自由组合（如 Claude Code + GLM / DeepSeek）。协议兼容时子进程原生注入，**绝不改写全局配置**；协议不兼容时走进程内 `127.0.0.1` 一次性 Token 协议桥，密钥永不暴露给子进程 |

通过 `meshonal doctor`、`meshonal harness ls`、`meshonal models ls` 查看本机实时可用性与能力矩阵。

</details>

<details>
<summary><b>多机团队协作与外部消息渠道（飞书 / 微信 / GitHub）</b></summary>

在项目空间打开 **管家**，团队成员共享同一份会话列表，可接着同事的讨论继续推进，从空间讨论直接创建需求、启动流水线，或派发到任意在线开发机。

- **接入 Mac / 云 Linux 开发机**：在 **设备与 Agent → 添加电脑** 选择系统，按向导下载零依赖 `meshonal-link.mjs` 并输入配对码即可上线；云 Linux 支持 SSH 托管一键反向隧道。
- **消息与代码托管渠道**：[团队空间与多机示例](examples/team-delivery/README.md) · [飞书群（长连接与交互卡片）](examples/team-delivery/feishu.md) · [GitHub Issue](examples/team-delivery/github.md) · [个人微信](examples/team-delivery/wechat.md)

> [!WARNING]
> `meshonal serve` 默认监听 `127.0.0.1:4870`。如需使用 `--host` 对局域网或团队开放，请置于 HTTPS / Tailscale / VPN 之后并合理配置空间 RBAC（`owner` / `member` / `viewer`）。

</details>

<details>
<summary><b>常用 CLI 命令速查</b></summary>

```bash
# 空间、需求与公共存放区
meshonal init [dir] [--layout space|legacy]
meshonal space new <id> --name <名称> --spaces <根目录> [--template standard|quick|blank]
meshonal req new "<标题>" [--workflow <id>] [--start]
meshonal ws ls <REQ> | ws put <REQ> <path> <file> | ws log <REQ> <path>

# 运行、追溯、审计与诊断
meshonal run <workflowId|auto> --req <REQ> [--budget-tokens N]
meshonal status [--req <REQ>]
meshonal trace <REQ>
meshonal audit verify <runId>
meshonal doctor | harness ls | models ls

# 管家、知识库、评测与远端设备
meshonal steward ask "<问题>" [--space <id>]
meshonal steward risks | proposals | approve <id> | undo <id>
meshonal kb ls | kb build <id> | kb query "<问题>"
meshonal eval scorecards | eval run <target> --repeats 3
meshonal serve [--spaces <dir>] [--port 4870]
meshonal link --hub <URL> --space <ID> --node <ID> --project <目录> --worktree
```

</details>

<details>
<summary><b>Monorepo 结构与文件优先存储（<code>.meshonal/</code>）</b></summary>

8 包 TypeScript ESM Monorepo，边界清晰无循环依赖（`@meshonal/core` 仅 2 个运行时第三方依赖 `yaml` + `ajv`；`@meshonal/server` 基于原生 `node:http` 零 Web 框架依赖）：

```text
packages/core             协议契约、TS DSL、DAG 引擎、文件存储与哈希链、管家、Lead、Goal-Drive、统一评测与 RSI
packages/harness          12+ CLI/ACP 适配器、进程内 OpenAI↔Anthropic 协议桥、配额查询与熔断降级
packages/knowledge        6 类知识库（RAG / LLM-Wiki / DB / API / Code / History）与 BM25+向量 RRF 混合检索
packages/workflow-source  .workflow.ts 受限子集 TS AST 解析、最小文本区间替换、布局旁路与三方合并
packages/sandbox          local / bwrap / docker 三档沙箱、仓库镜像、叠层 git worktree 与 Skill 同步
packages/server           原生 node:http REST + SSE、多空间 RBAC、Team Worker Hub、飞书 / 微信 / GitHub 渠道
packages/cli              meshonal 命令行入口、doctor 诊断、零依赖单文件 meshonal-link.mjs
packages/web              节拍控制室 SPA（React 19 + React Flow + OKLCH 深浅主题 + 生成式领域 UI）
templates/                默认流水线、角色档案与 Git 托管预设
examples/                 hello-delivery、standard-delivery、team-delivery
docs/design/              43 篇完整架构与设计文档（00–42）
```

</details>

---

## 文档

[完整架构全景](ARCHITECTURE.md) · [视觉与设计系统](DESIGN.md) · [产品定义](PRODUCT.md) · [设计文档总目录（00–42）](docs/design/README.md) · [愿景与问题](docs/design/00-愿景与问题.md) · [竞品对比](docs/design/01-竞品对比.md) · [扩展性与生态](docs/design/13-扩展性与生态.md) · [团队多机交付示例](examples/team-delivery/README.md)

## Star History

<a href="https://www.star-history.com/#Wayzinx/Meshonal&Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=Wayzinx/Meshonal&type=Date&theme=dark" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=Wayzinx/Meshonal&type=Date" />
    <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=Wayzinx/Meshonal&type=Date" />
  </picture>
</a>

## 许可证

Meshonal 基于 [MIT License](LICENSE) 开源。
