<h1 align="center"><img src="docs/readme/delivery-trace.svg" width="100%" alt="Meshonal · 验证优先的 AI 交付流水线。一次示例：测试失败 → 判决为代码缺陷 → 修复后两条用例通过。"></h1>

<p align="center"><strong>把需求交给一组 Agent，把验收留给测试和证据。</strong><br>
Meshonal 用 TypeScript 定义交付流程：产品、开发和测试 Agent 按节点分工。<br>
测试失败时，先判定该改代码、脚本还是用例；需要人做决定时，流水线停下来等你。</p>

<p align="center"><a href="#快速开始"><strong>运行本地 Demo</strong></a> · <a href="#一次失败如何走到交付">跟读一次交付</a> · <a href="#流程即代码">查看工作流</a> · <a href="examples/team-delivery/README.md">接入团队</a> · <a href="docs/design/README.md">设计文档</a></p>

## 快速开始

推荐使用 macOS 或 Linux、Git 和 Node.js 22 LTS。第一个示例不需要 API Key，也不用先安装 Claude Code 或 Codex。

```bash
git clone https://github.com/Wayzinx/Meshonal.git
cd Meshonal
npm ci
npm run build
npm run demo
```

看到 **「演示校验全部通过。」** 就跑通了。启动 Web 控制台，打开 <http://127.0.0.1:4870>，进入需求 `REQ-001`，查看它的运行和逐条用例证据：

```bash
npm run meshonal -- serve --project examples/hello-delivery
```

> Demo 用 mock 模拟 Agent 的判决和修改，并自动确认人工节点；测试执行器会真正调用产品函数。重复运行会重置 `examples/hello-delivery` 的示例数据，退出时恢复带缺陷的源码，保留本次证据。

## 一次失败如何走到交付

[hello-delivery](examples/hello-delivery/README.md) 的需求很小：`greet("Alice")` 仍然返回 `Hello, Alice!`，但没填名字时，要称呼对方为 `stranger`。它故意从一个不满足第二条要求的版本开始。

| 这一站 | 发生了什么 | 去哪里核对 |
| :--- | :--- | :--- |
| **01 · 测试** | 普通名字通过；空名字实际返回 `Hello, !`，与预期不符。 | 用例 `TC-GREET-002` 的输入、预期和实际值 |
| **02 · 判决** | 判决节点把失败归为 `product_bug`，交给开发节点 `fix-code`，不改测试预期。 | 运行事件 `judge.verdict` 的类别、证据引用和路由 |
| **03 · 复验** | 修复后重跑同一组用例：空名字返回 `Hello, stranger!`，两条均通过。 | 需求存放区里的 `evidence/summary.json` 和 `reports/quality.md` |

想知道为什么两条绿灯还不等于「没有缺陷」？[标准交付示例](examples/standard-delivery/README.md#交付后的逃逸归因演示) 再喂一个**两边带空格的名字**：原有用例都过了，这个输入却暴露出错误的 `trim()`。示例会沿着当时的需求和评审记录，找出在哪引入、在哪漏检，并留下回归用例。

## 控制台里看什么

- **卡在哪，轮到谁？** 打开运行画布，看各节点的状态和依赖。遇到人工评审，可以先读对应版本的产物和评审意见，再决定放行还是打回。
- **凭什么判通过？** 从验收标准（AC）找到覆盖它的用例、执行证据和判决。每个需求有自己的公共存放区；产物可看版本，运行事件可用哈希链校验。
- **Agent 当时知道什么？** 点开节点，查看注入的上下文、token 用量和压缩记录。排查错误时，不必从整段聊天里猜它读的是哪份材料。
- **同事怎么接手？** 在项目空间的「管家」里继续同一段讨论，从讨论创建需求、启动流水线，或派给已连接的 Mac / Linux 开发机。[连接 Worker](examples/team-delivery/README.md) · [飞书群](examples/team-delivery/feishu.md) · [GitHub Issue](examples/team-delivery/github.md) · [个人微信](examples/team-delivery/wechat.md)

## 流程即代码

上面的分工不是写在提示词里碰运气。示例在 `.workflow.ts` 中声明了下面这个判决节点：依赖哪个测试、不同失败该交给谁，都能在代码评审时看到。

```ts
judge({
  id: 'judge', title: '失败判决', role: 'judge',
  needs: ['run-cases'], target: 'run-cases',
  routes: {
    product_bug: 'fix-code', script_defect: 'fix-script', case_defect: 'fix-case',
    env_issue: 'human', requirement_gap: 'human', unknown: 'human', flaky: 'ignore',
  },
})
```

[读这个示例的完整工作流](examples/hello-delivery/.takt/workflows/sdlc.workflow.ts) · [从标准模板开始](templates/workflows/meshonal-standard.workflow.ts) · [工作流画布如何编辑同一份源文件](docs/design/16-工作流协同编辑.md)

## 接入自己的 Agent 和模型

**Harness** 是执行节点任务的工具，例如 Claude Code 或 Codex；**模型**是它调用的推理服务。可以按角色或节点配置两者，也可以配置降级路径。先用 `npm run meshonal -- doctor --project examples/hello-delivery` 检查本机有哪些工具可用。

<details>
<summary><strong>展开接入方式和模型兼容范围</strong></summary>

| 接入方式 | 选择 |
| :--- | :--- |
| 内置适配器 | Claude Code、Codex、DeepSeek Harness、Gemini CLI、Cursor Agent、Qwen Code、Kimi CLI、OpenCode、mock 等 |
| 自定义 CLI | 在 `takt.config.json` 的 `harnesses` 中声明命令模板与输出映射，例如 Aider、Goose |
| 内置轻量 Agent | `native` 可直接调用模型 API；工具先校验写权限，默认不开启 bash |
| 模型服务 | OpenAI 兼容或 Anthropic 兼容 API，包括 DeepSeek、Kimi、GLM、通义千问、火山方舟、MiniMax、硅基流动、OpenRouter、Azure 和本地 Ollama、vLLM、LM Studio 等 |

不同 harness 支持的模型组合不同。用 `meshonal harness ls` / `meshonal models ls` 查看目录，或读[运行时与模型搭配](docs/design/31-Harness与LLM自由搭配和严格结构化输出.md)和[插件扩展指南](docs/design/13-扩展性与生态.md)。

</details>

## 仓库导航

| 想做什么 | 从这里开始 |
| :--- | :--- |
| 跑一个例子 | [最小交付](examples/hello-delivery/README.md) · [带交叉评审的标准交付](examples/standard-delivery/README.md) · [团队开发机](examples/team-delivery/README.md) |
| 定制角色与流程 | [角色档案](templates/agents/) · [工作流模板](templates/workflows/) · [工作流源码编辑器](packages/workflow-source/) |
| 理解引擎与执行环境 | [引擎与存储](packages/core/) · [Agent 适配器](packages/harness/) · [知识源](packages/knowledge/) · [沙箱](packages/sandbox/) |
| 开发控制台和工具 | [Web](packages/web/) · [HTTP / SSE 服务](packages/server/) · [CLI](packages/cli/) · [模块开发简报](docs/dev/) |

<details>
<summary><strong>从 Taktflow 旧版本升级</strong></summary>

- CLI 入口和 npm 脚本现在都叫 `meshonal`；自定义工作流、插件里的包导入改为 `@meshonal/*`。
- 已有项目的 `takt.config.json`、`.takt/`、`TAKT_*` 环境变量和 `X-Takt-User` 身份头不变，不必迁移数据或修改网关。新空间使用 `meshonal-standard` 模板；不要为改名重写历史运行或审计日志。
- 已部署的 Link 请从新版控制台重新下载 `meshonal-link.mjs`，并更新下载地址或脚本路径。个人微信渠道先[迁移接收进度文件](examples/team-delivery/wechat.md#保留接收进度)。
- 现有 Docker Compose 部署如依赖旧项目名，升级时用 `docker compose -p <原项目名>` 继续管理同一组容器。

</details>

## License

[MIT](LICENSE)
