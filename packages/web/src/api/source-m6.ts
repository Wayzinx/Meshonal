import type { CatalogList, PairingInfo, RuntimeCatalog, RuntimeConfig, RuntimeConfigPatch, RuntimeTestRequest, RuntimeTestResult, SchedulingView, SecretStatus } from '@meshonal/core'

/** 运行配置 PATCH 时 baseRevision 不一致（409）：别人刚改过，需要重新载入。 */
export class RuntimeConflictError extends Error {
  constructor(message = '运行配置刚被别人改过') {
    super(message)
  }
}

/** M6 接口：设置页「模型与 Harness」可编辑（docs/design/27 §4）。路由见 packages/core/src/api.ts 顶部的接口表。 */
export interface M6Source {
  runtimeConfig(): Promise<RuntimeConfig>
  /** 409 时抛 RuntimeConflictError；校验失败（400）的消息里指出字段与下一步。 */
  patchRuntime(patch: RuntimeConfigPatch): Promise<RuntimeConfig>
  /** 调度此刻的样子：名额、在跑和排队的、冷却中的执行器、同角色成绩（docs/design/49 §6）。 */
  scheduling(): Promise<SchedulingView>
  /** 搭配矩阵：每个 harness × [自带, 各 provider] 能不能用、走直连还是协议桥（docs/design/31 §2）。 */
  pairings(): Promise<PairingInfo[]>
  /** 模型目录：各 provider 实时列出的模型、各 harness 自带的模型与搭配（docs/design/32 §7）。没拉完的项带 error「正在获取…」。 */
  runtimeCatalog(): Promise<RuntimeCatalog>
  /** 强制重拉一项（owner）。 */
  refreshCatalog(target: { kind: 'provider' | 'harness'; id: string }): Promise<CatalogList>
  /** provider 只列模型不计费；model / pairing 要 allowBilled；harness 跑可用性探测 / ACP 握手。 */
  testRuntime(body: RuntimeTestRequest): Promise<RuntimeTestResult>
  /** 存到本机密钥库；任何接口都不回传值。 */
  putSecret(name: string, value: string, reason: string): Promise<SecretStatus>
  deleteSecret(name: string, reason: string): Promise<SecretStatus>
  /** Hub 这台机器上各 agent 装没装、登没登录、怎么装（docs/design/42）；演示数据源不提供。 */
  agentSetup?(): Promise<import('./agent-setup.js').AgentSetupView>
  /** 后台安装（owner）；同一个 agent 正在装时返回那一份。 */
  installAgent?(harness: string, reason: string): Promise<import('./agent-setup.js').AgentInstallJob>
  agentInstallJob?(id: string): Promise<import('./agent-setup.js').AgentInstallJob>
  /** 给某个 agent 存密钥（按 agent 隔开存，不回传值）；value 为 null 删除。 */
  setAgentKey?(harness: string, env: string, value: string | null, reason: string): Promise<SecretStatus>
}
