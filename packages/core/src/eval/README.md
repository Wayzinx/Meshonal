# 回放实验

在空间的 **评测 → 回放实验** 里选任务节点或会话回复。也可以从节点抽屉、Trace 中的某次调用、节点追问，或个人管家和空间总管回复的 **更多操作 → 回放实验** 进入。个人会话会先让你选择使用哪个空间的模型。查看记录和播放时间线不会调用模型。

## 找出分歧并验证修改

1. 在 **逐步回放** 中找到首次工具失败、输出校验失败或不满意的回复。打开 **较上一步**，检查新增和移除的消息、工具定义及结构约束。反馈出现在最后一轮时，向前核对几步。异常标记只是排查线索。
2. 点 **从这步创建分支**。先只改一个因素，比如补一条系统指令、修正一条资料或工具回执。调用和对应回执要成组保留或移除。选择原生模型时，还能关闭个别工具定义。原始任务和消息保留不变。
3. 选择 A 和可选的 B。可以换执行器、模型或追加角色指令。角色指令会追加到该组的系统提示中。想单独测模型时，两组沿用同一套指令。每组可以重复 1 至 5 次。
4. 打开 **评分工作流**，添加需要的规则。选中字段提取节点后新增文本规则，就会用提取的字段评分。工具与 Token 检查直接连接执行节点。可以拖动、连线、自动排版，也可以保存流程供其他任务复用。
5. 确认数据范围、执行次数和模型，再点 **确认运行**。实验报告支持切换配对、查看每次输出和评分依据。原生模型分支的 **首次分歧** 会比较同一轮的工具名、参数和回复。点对应分支可以看到它自己的请求并继续做实验。

| 选择 | 观察的变化 |
| --- | --- |
| A / A+ 或 B / B+ | 同一个 Agent 在原始输入和编辑后输入上的差异 |
| A / B 或 A+ / B+ | 相同编辑条件下更换 Agent 的差异 |

例如，回答应返回包含 `sql` 的 JSON，对已付费用户去重。可以把 **提取 JSON 字段** 设为 `sql`，下游增加 **包含文本** 并填写 `DISTINCT`，另从执行节点连接 **Token 上限**。两个规则均权时，通过一个得 50 分，两个都通过得 100 分。关键词命中无法证明 SQL 语义正确，仍需检查过滤条件、去重对象和执行结果。

总分按权重计算，所有规则都通过才判通过。没有规则时只比较输出。可选一个独立的模型裁判，它会收到评分标准、原始用户问题和候选回复。证据不足、执行失败或取消的结果不参与均分差比较。单样本探索适合发现问题，发布前还需要在一组有代表性的样本上回归。

## 记录与隔离

- **模型请求** 展示平台在调用时组装的消息、工具、结构约束和可见输出。外部执行器可能只提供边界输入。历史数据缺少快照时会标为 **事件还原**。平台无法读取模型未返回的内部思考。带图追问与输入记录不完整的步骤只能查看。
- **单步** 只向原生模型请求一次。**续跑** 在当前调用范围内最多请求 12 轮，仅当工具名、顺序和参数匹配时复用同一轮回执。新工具请求或缺失回执会中止分支并跳过评分。不会执行原任务的工具、恢复文件系统或推进下游节点。外部执行器从临时目录接受一次只读文本请求，无法复原设备会话或控制其内部轮数。
- 已知凭据会被遮盖。历史和工具回执仍可能包含敏感业务数据，确认运行前请检查内容和模型服务。报告和分支快照按用户及实验空间保存。导出的 JSON 含修改、输出与证据摘要，逐轮快照单独读取。删除实验会同时清理该报告和分支快照，依赖这些快照的后续报告仍能查看。
- 实验工作流只接受声明式节点，最多 24 个节点和 48 条连线。原有的只读检查点评测与基准套件沿用各自规则。

# m5-replay 交付说明

## 按编号完成

1. **样本**：`addEvalSample` 从原检查点、成功调用与快照创建样本。`must_catch` 要求有效缺陷、人工确认的五项漏检条件，并在日志追加时检查缺陷 `baseRevision`。`clean` 必须由人明确确认，来源为已完成且无 blocker / major 的评审调用。支持人工退役、版本冲突和幂等添加。旧节点用例仍可读取，不能执行整节点回放。
2. **回放范围**：只允许 reviewer、arbiter、rubric、auditor、evaluator。producer、author、command、acceptance、judge、planner，以及没有检查点的旧整节点用例，都在调用模型前返回 `refused`。
3. **隔离**：候选及评委的全部 fallback 先检查可用性与隔离。允许声明 `readOnly` 的 harness（实际请求传 `readOnly: true`，禁用写工具 / shell），或支持沙箱的 harness 使用 bwrap / docker、临时环境只读挂载、网络 none。验证 provider 返回的实际 spec，拒绝额外、可写或外部挂载；真正调用前再次检查。mock 明确记 simulated，不作为发布依据。
4. **候选与材料**：技能、prompt、角色档案按内容哈希冻结到 `.meshonal/quality/candidates/<id>/`，只读权限保护，复用前和执行前验证哈希。每次重复与评委都有独立临时目录及存储；快照按清单校验哈希、角色与路径后重映射。技能同步使用临时副本，避免来源标记写入不可变候选包。不把候选文件写回正式空间。
5. **重复与结论**：重复数按请求、空间配置、3 的优先级选择。环境错误、无效输出、评委缺证据均为 insufficient；无缺陷样本提出 blocker / major 记录误报。逐次输出、结论、完整调用身份与 frozenCases 保存在评测日志数据中，并由质量读模型回读。
6. **评委**：两组使用冻结的同一评委角色、技能、模型选择器与 recipeKey；按哈希稳定打乱评判顺序。评委载荷不包含组别、label、模型、候选路径、重复序号或被测调用身份。每次 fallback 与评委调用独立记身份，requested / resolved / reported 分开记录。
7. **报告**：逐样本、逐变体统计 pass / fail / insufficient / falsePositive；Wilson 95% 分母不含 insufficient，0/0 为 n=0、区间 [0,1]。门槛在启动前冻结，报告保留配置；不足样本 / 重复次数、模拟隔离、缺少对照返回 not_applicable。证据不足、回归未全部通过或超出降幅 / 误报增量返回 fail。旧 comparison 先汇总全部重复，探索性或未达门槛时不宣称 better。

## 接入入口

以下函数已由 `@meshonal/core` 包根导出：

- `samples.ts`：`addEvalSample`、`retireEvalSample`。
- `quality-access.ts`：`evalRevision`，供调用方计算样本变更的 `baseRevision`。
- `statistics.ts`：`wilson95`、`blindOrder`、`buildEvalReport`、`validateEvalGate`。
- `runner.ts`：`getEvalInvocations`；现有包入口已经 `export * from './eval/runner.js'`，因此无需额外接线即可导出。

原有入口继续保留：`runEval`、`waitEvalRun`、`getEvalRun`、`listEvalRuns`、`compareEval`、`listEvalCases`、`saveEvalCase`、`collectCases`、`freezeNode`、`defectCases`、`validateEvalCase`、`getEvalOutput`。`readOnlyModel` 保留原调用签名供归因模块使用，但增加前置隔离要求和身份日志。

其余导出是 eval 模块内部协作 / 测试用，不建议暴露为 HTTP 操作。

`addEvalSample(stores, request, by)` 在 must_catch 时要求请求体的 `baseRevision` 为当前缺陷版本；clean 时不需要缺陷版本。`retireEvalSample(stores, id, by, reason, evalRevision(sample))` 必须由人调用。命令 / server 不要通过 `saveEvalCase` 创建 clean 样本，应统一走人工样本入口。

`getEvalOutput` 对 M5 返回每次重复的 JSON 输出与结论；对 M3 保留原文件读取逻辑。`getEvalInvocations` 从质量评测读模型返回被测及评委调用，包括失败 fallback。旧运行没有身份时返回空数组。

## 正式协议接入（m5-integrate）

- `evalView` 通过 `QualityStore.samples()` / `evaluations()` 读取，不依赖 views 的布局。读模型去掉日志内部的 baseRevision，`evalRevision` 对旧对象也会忽略该字段。
- 样本 / 评测写入用 `append.options.baseRevision` 的 objectKind / objectId / revision，在质量提交锁内比较内容哈希。`eval-mutations` 锁保留，用于读改写、重复创建判断与退役串行；不再把它当作跨入口 CAS 保证。
- must_catch 创建另有缺陷版本前提，使用同一正式协议的 defectId / revision 分支，在提交内保证缺陷确认未变；不使用函数第四参数。
- 调用审计采用 `invocation.started` / `invocation.finished`，data 直接放 InvocationStart / InvocationEnd 加 reason、可选 runId；actor.invocationId 与 data.id 必须一致。历史 recovery 扩展记录仍可读。
- `EvalRun.frozenCases` / `judgeCandidate` / `replayEvidence` 与回退结果均使用正式协议类型，移除结构兼容断言。

## 验证

第二批交付时的历史验证（第三批结果见 `.taktdev/out/m5-integrate.md`）：

- `npx tsc -b packages/core packages/harness`：通过。
- `npx vitest run packages/core/src/eval`：5 个文件、59 条测试全部通过，其中 `m5-replay.test.ts` 39 条。覆盖拒绝原因、snapshot / 路径 / symlink、候选冻结、正负样本、重复优先级、Wilson 0/0 和 3/3、误报、盲评顺序、门槛、旧数据导入、并发退役、fallback 身份及 mock 端到端。
- `npm run demo`：通过；运行 `run-20261108-180200-ebef`，完整演示校验通过。
- `npm run demo:standard`：退出码 1。主流程、知识库、评审记录、审计链与真实脚本修复循环校验通过；在 `examples/standard-delivery/demo.ts:123` 的旧断言 `regressions.length === 2` 失败，实际 0。该示例仅确认 M3 的节点级归因，没有人工确认的检查点漏检五条件。按 M5 不应据此生成回放样本。示例属于 m5-integrate 范围，未修改；需改用 M5 漏检确认及样本入口，不应把生成旧写节点样本的行为恢复回来。

标准 demo 证据目录：`/var/folders/v1/n6z6msv922g3jqc1ylnmb2qm0000gn/T/meshonal-standard-delivery-cmUTS5`，运行 `run-20261108-180315-00ea`。

原 eval 测试中依赖 M3 写节点回放的断言已按新契约调整；没有跳过这些测试。真实模型、真实 bwrap / docker 环境未执行；harness_readonly 和 sandbox 的集成断言使用测试替身，不能作为真实隔离验收。未运行其他执行者目录的测试。

## 未做与文件清单

未修改 server、commands、core 包入口、协议或其他执行者文件；未安装依赖、提交、推送、派发子 agent 或创建 worktree。没有实现写代码节点回放、CLI / HTTP 接线、自动确认或真实环境发布验收。标准 demo 的 M5 接线尚未完成。

本任务新增：`eval/candidates.ts`、`eval/isolation.ts`、`eval/quality-access.ts`、`eval/read-only-call.ts`、`eval/replay.ts`、`eval/samples.ts`、`eval/statistics.ts`、`eval/m5-replay.test.ts`、`eval/README.md`。

本任务修改：`eval/cases.ts`、`eval/model.ts`、`eval/output.ts`、`eval/runner.ts`、`eval/fixture.test.ts`、`eval/m3-fix.test.ts`、`eval/variants.test.ts`。

工作区 `eval/scorecards.ts` 的改动属于 m5-attribution，本任务未改动，也不计入以上交付清单。
