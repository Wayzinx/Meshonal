<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/banner-dark.svg">
  <img src="docs/assets/readme/banner-light.svg" alt="Meshonal — Verification-first AI delivery control room. COMPLETED != PASS." width="100%">
</picture>

**English** · [简体中文](README.zh-CN.md)

### AI writing code is no longer the bottleneck — proving it actually works is.<br>Run specialized coding agents on a shared beat, verify every gate with evidence, and step in only for exceptions.

[![agent: Claude Code](docs/assets/readme/badge-claude-code.svg)](#reference) [![agent: Codex](docs/assets/readme/badge-codex.svg)](#reference) [![agent: Antigravity](docs/assets/readme/badge-antigravity.svg)](#reference) [![agent: Cursor](docs/assets/readme/badge-cursor.svg)](#reference) [![agent: Gemini CLI](docs/assets/readme/badge-gemini-cli.svg)](#reference) [![agent: OpenCode](docs/assets/readme/badge-opencode.svg)](#reference) [![agent: DeepSeek](docs/assets/readme/badge-deepseek.svg)](#reference) [![protocol: ACP / Custom CLI](docs/assets/readme/badge-acp.svg)](#reference)<br>
[![surface: Control Room UI](docs/assets/readme/badge-web.svg)](#why-meshonal) [![channel: Feishu / Lark](docs/assets/readme/badge-feishu.svg)](examples/team-delivery/feishu.md) [![channel: WeChat](docs/assets/readme/badge-wechat.svg)](examples/team-delivery/wechat.md) [![channel: GitHub Issues](docs/assets/readme/badge-github.svg)](examples/team-delivery/github.md) [![fleet: Mac · Linux Link](docs/assets/readme/badge-devices.svg)](examples/team-delivery/README.md)<br>
[![engine: TS DAG](docs/assets/readme/badge-dag.svg)](#pipeline-as-code) [![verify: Judge Agent](docs/assets/readme/badge-judge.svg)](docs/design/05-判决Agent与修复Loop.md) [![routing: Protocol Bridge](docs/assets/readme/badge-bridge.svg)](docs/design/31-Harness与LLM自由搭配和严格结构化输出.md) [![quality: Eval · Pass^k · RSI](docs/assets/readme/badge-eval.svg)](docs/design/34-统一评测与基准体系.md) [![license: MIT](docs/assets/readme/badge-mit.svg)](LICENSE)

[Quick Start](#quick-start) · [Why Meshonal](#why-meshonal) · [Architecture](#architecture) · [Pipeline as Code](#pipeline-as-code) · [Reference](#reference) · [Docs](#docs)

</div>

<br>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/screen-overview-dark.png">
  <img src="docs/assets/readme/screen-overview-light.png" alt="Meshonal Control Room Overview: delivery swimlanes, verification readouts, 14-day sparklines, and live requirement status" width="100%">
</picture>

<p align="center"><sub>The <b>Meshonal Control Room</b> (live built-in <code>?mock=1</code> demo, auto-switches Light / Dark) — quiet until live. Every requirement advances station by station through deterministic gates while humans focus exclusively on exceptions.</sub></p>

> **`COMPLETED ≠ PASS`.** A process exiting `0` does not mean a requirement was delivered. **Meshonal** is an open-source, file-first AI software delivery control room: requirements enter a shared workspace, role-specialized agents (our **Meshonal Bees**) execute TypeScript-defined DAGs or hybrid multi-machine dispatches across your Macs and Linux boxes, a read-only **Judge Agent** attributes every failure before routing isolated fixes, and every artifact, context ledger, review round, and SHA-256 hash-chained event lands on disk for full auditability.

---

## Why Meshonal

- **Verification-first (`COMPLETED ≠ PASS`).** Generators and verifiers are strictly isolated: `dev` cannot edit `tests/`, `test-designer` writes black-box cases from PRD & contracts without reading source code, and `WriteGuard` fails a node that edits outside its scope. Failed tests go to a read-only **Judge Agent** (`product_bug`, `case_defect`, `script_defect`, `env_issue`, `flaky`, `requirement_gap`...) before targeted fixes are re-run. Acceptance gates are fail-closed: **a coding agent's own test report does not count**. The built-in pipelines have the platform run the cases and record the tested commit; results go stale when product code changes. [Judge & Fix Loop](docs/design/05-判决Agent与修复Loop.md) · [Release Evidence](docs/design/50-准出可信与等外部事件.md)
- **Meshonal Bees with clear roles, moving on one beat.** Every role in the console is an animated Meshonal Bee carrying its craft tool — PM (sticky note), Architect (ruler), Dev (wrench), QA (test tube), Reviewer (lens), Judge (gavel), Lead (baton), and Steward (bell). Cross-review enforces independent sessions, bans self-review at compile time, and pairs heterogeneous models. [Review & Standard Pipeline](docs/design/18-评审机制与默认流水线.md)
- **Super Agent Steward + 3-tier hybrid dispatch.** Talk to the **Steward** in Solo mode or a shared Team Space (Web, Feishu / Lark, WeChat, GitHub Issues). Replies stay under 3 sentences paired with server-verified **Generative UI blocks** (`StewardBlocks`), and write operations follow *Steward proposes (SHA-256 bound) → Human approves → 24h undoable*. Dispatch scales smoothly by change shape (**T0–T3**): single-machine direct dispatch, 2–8 parallel fan-out, or formal gated DAGs. [Steward UX](docs/design/22-管家与操作体验.md)
- **Requirement-level shared workspace & hash-chain audit.** PRDs, specs, designs, test cases, evidence, reviews, and reports live in a versioned, content-addressed directory per requirement (`.meshonal/`). Human edits outside the engine are detected (`semantic` changes propagate `stale`; `cosmetic` edits don't trigger reruns), and every execution builds a tamper-evident SHA-256 event chain and `Requirement → AC → Case → Evidence → Verdict` traceability graph. [Shared Workspace](docs/design/04-公共存放区.md) · [Audit & Trace](docs/design/06-追溯与审计.md)
- **Any Harness × any LLM API — zero config pollution.** Mix Claude Code, Codex, Antigravity, Cursor, Gemini CLI, OpenCode, DeepSeek Harness, Kimi, Qwen, Pi, TRAE, or any custom CLI with any OpenAI/Anthropic-compatible provider per role or node. Native per-process injection never modifies `~/.claude` or `~/.codex`; mismatched protocols route through a built-in `127.0.0.1` **in-process protocol bridge** with one-time ephemeral tokens and fallback chains. [Harness × LLM Pairing](docs/design/31-Harness与LLM自由搭配和严格结构化输出.md)
- **Multi-machine fleet & team collaboration.** Pair Macs and cloud Linux servers with zero-dependency `meshonal-link.mjs` or managed SSH reverse tunnels — multi-slot `git worktree` isolation, automatic local agent discovery, and seamless `RemoteHarnessAdapter` scheduling from the same DAG or Steward. [Multi-Machine Fleet](docs/design/35-多机设备池与混合Agent编排.md)
- **6-kind knowledge layer, unified Eval (`Pass^k`) & RSI.** Ground agents on existing codebases via pluggable `RAG`, `LLM-Wiki`, read-only `DB`, `OpenAPI`, `Code`, and `History` knowledge bases. Capture OTel-compatible `AgentTrace` runs into Git-versioned benchmark suites with 3-tier hybrid graders (deterministic → trajectory → calibrated LLM rubric), **6-dimension zero-token RSI** bottleneck mining, and guarded `Lessons` with a 15% holdout control group. [Knowledge Bases](docs/design/23-知识库体系.md) · [Unified Eval & RSI](docs/design/34-统一评测与基准体系.md)

<table>
<tr>
<td width="50%">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/screen-run-dag-dark.png">
  <img src="docs/assets/readme/screen-run-dag-light.png" alt="Live React Flow DAG execution canvas with StageRail and Judge attribution loop">
</picture>
<br><sub><b>Live DAG &amp; Judge Loop</b>: StageRail progress, interactive React Flow canvas, context ledger &amp; isolated fix routing</sub>
</td>
<td width="50%">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/screen-steward-dark.png">
  <img src="docs/assets/readme/screen-steward-light.png" alt="Space Steward Super Agent with Generative Domain UI blocks and SHA-256 proposals">
</picture>
<br><sub><b>Space Steward</b>: &le;3-sentence briefs with server-verified Generative UI blocks &amp; human-approved proposals</sub>
</td>
</tr>
<tr>
<td width="50%">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/screen-requirement-dark.png">
  <img src="docs/assets/readme/screen-requirement-light.png" alt="Requirement shared workspace with versioned artifacts, reviews, and traceability">
</picture>
<br><sub><b>Requirement Workspace</b>: shared versioned artifacts, cross-review threads &amp; AC-to-evidence traceability</sub>
</td>
<td width="50%">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/screen-eval-dark.png">
  <img src="docs/assets/readme/screen-eval-light.png" alt="Unified Eval benchmark scorecards, Pass^k stability, and 6-dimension RSI">
</picture>
<br><sub><b>Unified Eval &amp; RSI</b>: node/skill scorecards, <code>Pass^k</code> stability suites &amp; 6-dimension bottleneck evolution</sub>
</td>
</tr>
</table>

---

## Quick Start

Requires **Node.js ≥ 20.12** (monorepo with zero external database required).

```bash
git clone https://github.com/Wayzinx/Meshonal.git && cd Meshonal
npm install
npm run build
npm run demo                                                   # Run mock requirement: fail → judge → fix → pass
npm run meshonal -- serve --project examples/hello-delivery    # Launch Web Control Room at http://127.0.0.1:4870
```

Check detected local CLIs, LLM providers, and plugin readiness anytime:

```bash
npm run meshonal -- doctor --project examples/hello-delivery
```

> [!TIP]
> **Just want to inspect the Control Room UI?** Start `npm run dev:web` and open `http://localhost:5173/?mock=1` — the frontend ships with built-in demo data (6 requirements, runs, verdicts, reviews, and metrics) in both Light and Dark themes.

<details>
<summary><b>Ask your local AI assistant to set up &amp; verify Meshonal for you</b></summary>

Paste this prompt into Claude Code, Codex, Cursor, or any local coding agent:

```text
Set up and verify Meshonal in this workspace:
1. Check Node.js version (requires >= 20.12).
2. Run `npm install && npm run build`.
3. Run `npm run demo` to verify the fail -> judge -> fix -> pass loop end to end.
4. Run `npm run meshonal -- doctor --project examples/hello-delivery` and summarize which local harnesses and providers were detected.
5. Never modify my global ~/.claude, ~/.codex, or ~/.pi configuration files.
```

</details>

<details>
<summary><b>Try more interactive demos (Standard SDLC, Lead Chat, Quick Fix, Steward)</b></summary>

```bash
npm run demo:standard     # Full gated SDLC workflow (spec → design → cases → freeze → dev/test loop → acceptance)
npm run demo:chat         # Requirement group chat with Lead Agent actions
npm run demo:quick        # T0/T1 lightweight quick-fix path
npm run demo:steward      # Steward Q&A with Generative UI blocks & proposal workflow
```

</details>

---

## Architecture

<p align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/architecture-dark.svg">
  <img src="docs/assets/readme/architecture-light.svg" alt="Meshonal layered architecture: Surfaces & Channels, Steward & Lead Control Plane, Verification-First Core Engine, Knowledge & Multi-Machine Execution Base" width="100%">
</picture>
</p>

### How a Requirement Moves on the Beat

```text
  Requirement (Web / CLI / Steward / Feishu · WeChat · GitHub)
        │
        ▼
  T0–T3 Change-Shape Router ──▶ T0/T1: quick-fix (spec → dev → review → delivery-check)
        │
        ▼ T2 serial / T3 parallel
  [1. Clarify & PRD] ──▶ [2. Design & Contracts] ──▶ [3. Black-Box Cases] ──▶ [4. Trace Gate & Freeze]
                                                                                       │
                              ┌────────────────────────────────────────────────────────┘
                              ▼
                  ┌─── Dev-Test Judge Loop (max 5 rounds · failure fingerprint anti-spin) ───┐
                  │  run-cases ──▶ fail? ──▶ Judge (read-only) ──▶ route by root cause:      │
                  │    • product_bug   → dev (src/ only) → CR → integrate                    │
                  │    • script_defect → automation (no weakened assertions)                 │
                  │    • case_defect   → test-designer (semantic diff requires human signoff)│
                  │    • env / req_gap → human inbox (version-bound approval)                │
                  │  platform runs the cases, records the commit ──▶ re-run until green      │
                  └──────────────────────────────────────────────────────────────────────────┘
                              │
                              ▼
        [Impact Analysis] ──▶ [Delivery Check (fail-closed)] ──▶ [Human Acceptance] ──▶ [Merge + Knowledge Writeback]
```

> [!NOTE]
> **Deterministic code owns safety; models own reasoning.** DAG scheduling, `WriteGuard` diff enforcement, Ajv strict JSON Schema validation, failure-fingerprint suppression, SHA-256 hash chains, budget caps, and L1/L2 eval assertions are all executed by deterministic TypeScript code — never left to prompt compliance.

---

## Pipeline as Code

`.workflow.ts` is the single source of truth. Dragging nodes on the React Flow canvas performs minimal TypeScript AST range edits (preserving comments and expressions), while AI or engineers can edit the exact same file with optimistic locking and 3-way merge.

```ts
import { defineWorkflow, agent, human, judge, loop, script } from '@meshonal/core'

export default defineWorkflow({
  id: 'mini',
  title: 'Minimal Verified Pipeline',
  version: '0.1.0',
  stages: [
    { id: 'spec', title: 'Spec' },
    { id: 'loop', title: 'Dev & Verify' },
  ],
  nodes: [
    agent({
      id: 'spec', title: 'Author Spec', stage: 'spec', role: 'pm',
      prompt: 'Draft acceptance criteria from the requirement inputs.',
      outputs: [{ path: 'spec/spec.md', kind: 'spec' }],
    }),
    human({
      id: 'review', title: 'Spec Sign-off', stage: 'spec',
      needs: ['spec'], form: 'approve', ask: 'Approve spec before coding',
    }),
    loop({
      id: 'dev-test', title: 'Dev-Test Loop', stage: 'loop',
      needs: ['review'], maxIterations: 5,
      until: (ctx) => (ctx.resultOf('run') as { failures: unknown[] }).failures.length === 0,
      body: [
        script({ id: 'run', title: 'Run Test Suite', run: 'npm test' }),
        judge({
          id: 'judge', title: 'Root-Cause Verdict', role: 'judge',
          needs: ['run'], target: 'run', routes: { product_bug: 'fix' },
        }),
        agent({ id: 'fix', title: 'Isolated Fix', role: 'dev', needs: ['judge'], prompt: 'Fix root cause within src/.' }),
      ],
    }),
  ],
})
```

Full production templates: [meshonal-standard.workflow.ts](templates/workflows/meshonal-standard.workflow.ts) · [quick-fix.workflow.ts](templates/workflows/quick-fix.workflow.ts) · [sdlc.workflow.ts](templates/workflows/sdlc.workflow.ts)

---

## Reference

<details>
<summary><b>Supported Harnesses, LLM Providers &amp; In-Process Protocol Bridge</b></summary>

| Category | Supported |
|---|---|
| **Built-in Agent Harnesses** | Claude Code (CLI & ACP), Codex, Antigravity (ACP), Cursor Agent, Gemini CLI, TRAE, DeepSeek Harness, Qwen Code, Kimi CLI, OpenCode, Pi, Goose, Copilot, Hermes, OpenClaw, `mock` |
| **Zero-Code Custom CLI** | Declare command templates & output mappings in `meshonal.config.json` `harnesses` (e.g., Aider or internal CLIs) |
| **LLM API Providers** | OpenAI-compatible (OpenAI, DeepSeek, Kimi / Moonshot, Zhipu GLM, Qwen / Bailian, Volcengine Ark, MiniMax, SiliconFlow, OpenRouter, Azure, Ollama, vLLM, LM Studio, LiteLLM) & Anthropic-compatible |
| **Free Pairing (Harness × Model)** | Mix any harness with any provider per role or node (e.g., Claude Code backed by GLM or DeepSeek). Matching protocols inject natively per child process; mismatched protocols route through the built-in `127.0.0.1` protocol bridge using one-time tokens (API keys never enter child process env) |

Inspect live availability and capabilities via `meshonal doctor`, `meshonal harness ls`, and `meshonal models ls`.

</details>

<details>
<summary><b>Multi-Machine Team Fleet &amp; Collaboration Channels (Feishu / WeChat / GitHub)</b></summary>

Open **Steward** inside a project space so teammates share one session list, create requirements from discussions, trigger workflows, or dispatch directly to online devboxes.

- **Add a Mac or Linux machine**: Go to **Devices & Agents → Add Computer**, choose Mac or Linux, download zero-dependency `meshonal-link.mjs`, and pair via one-time code (or use managed SSH reverse tunnels for cloud Linux boxes).
- **Team Channels**: Connect [Feishu / Lark](examples/team-delivery/feishu.md) (WebSocket long connection + interactive cards), [GitHub Issues](examples/team-delivery/github.md), or [Personal WeChat](examples/team-delivery/wechat.md). Full walkthrough: [Team Delivery Guide](examples/team-delivery/README.md).

> [!WARNING]
> `meshonal serve` binds `127.0.0.1:4870` by default. When exposing across a LAN or team network with `--host`, place it behind HTTPS / Tailscale / VPN and configure space RBAC (`owner` / `member` / `viewer`).

</details>

<details>
<summary><b>CLI Cheatsheet</b></summary>

```bash
# Project, Spaces & Requirements
meshonal init [dir] [--layout space|legacy]
meshonal space new <id> --name <name> --spaces <root> [--template standard|quick|blank]
meshonal req new "<title>" [--workflow <id>] [--start]
meshonal ws ls <REQ> | ws put <REQ> <path> <file> | ws log <REQ> <path>

# Execution, Audit & Diagnostics
meshonal run <workflowId|auto> --req <REQ> [--budget-tokens N]
meshonal status [--req <REQ>]
meshonal trace <REQ>
meshonal audit verify <runId>
meshonal doctor | harness ls | models ls

# Steward, Knowledge, Eval & Fleet
meshonal steward ask "<question>" [--space <id>]
meshonal steward risks | proposals | approve <id> | undo <id>
meshonal kb ls | kb build <id> | kb query "<question>"
meshonal eval scorecards | eval run <target> --repeats 3
meshonal serve [--spaces <dir>] [--port 4870]
meshonal link --hub <URL> --space <ID> --node <ID> --project <dir> --worktree
```

</details>

<details>
<summary><b>Monorepo &amp; File-First Storage Layout (<code>.meshonal/</code>)</b></summary>

8-package TypeScript ESM monorepo with strictly acyclic dependencies (`@meshonal/core` has only 2 runtime deps: `yaml` + `ajv`; `@meshonal/server` runs on native `node:http` with zero web-framework bloat):

```text
packages/core             Protocol contracts, TS DSL, DAG runtime, file store, hash-chain audit, Steward, Lead, Goal-Drive, Eval & RSI
packages/harness          12+ CLI/ACP adapters, in-process OpenAI↔Anthropic protocol bridge, quota & circuit breaker
packages/knowledge        6-kind knowledge bases (RAG / LLM-Wiki / DB / API / Code / History) + hybrid RRF retrieval
packages/workflow-source  TS AST subset parser, minimal text-range edits, layout sidecar, optimistic 3-way merge
packages/sandbox          local / bwrap / docker sandboxes, repo mirrors, stacked git worktrees, skill sync
packages/server           Native node:http REST + SSE, multi-space RBAC, Team Worker Hub, Feishu / WeChat / GitHub channels
packages/cli              meshonal CLI entrypoint, doctor, standalone zero-dep meshonal-link.mjs
packages/web              Meshonal Control Room SPA (React 19 + React Flow + OKLCH light/dark + Generative UI)
templates/                Default workflows, role profiles, and git forge presets
examples/                 hello-delivery, standard-delivery, team-delivery
docs/design/              43 architecture & design specifications (00–42)
```

</details>

---

## Docs

[Full Architecture](ARCHITECTURE.md) · [Design System](DESIGN.md) · [Product Spec](PRODUCT.md) · [Design Docs Index (00–42)](docs/design/README.md) · [Vision & Problems](docs/design/00-愿景与问题.md) · [Competitor Matrix](docs/design/01-竞品对比.md) · [Extensibility & Ecosystem](docs/design/13-扩展性与生态.md) · [Team Delivery](examples/team-delivery/README.md)

## Star History

<a href="https://www.star-history.com/#Wayzinx/Meshonal&Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=Wayzinx/Meshonal&type=Date&theme=dark" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=Wayzinx/Meshonal&type=Date" />
    <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=Wayzinx/Meshonal&type=Date" />
  </picture>
</a>

## License

Meshonal is released under the [MIT License](LICENSE).
