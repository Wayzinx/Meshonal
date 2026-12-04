import { localSecretValues } from '@meshonal/core'
import { AGENT_SETUP, agentSecretName, type AgentSetupSpec } from '@meshonal/core/agent-setup'

export {
  AGENT_SETUP,
  agentSearchPath,
  agentSecretName,
  describeInstall,
  formatLoginCommand,
  managedAgentsDir,
  type AgentKey,
  type AgentLoginSpec,
  type AgentSetupSpec,
  type AgentSetupState,
  type InstallRecipe,
} from '@meshonal/core/agent-setup'

/** 本机密钥库里给这个 agent 填过的密钥，按 agent 自己读的变量名注入。 */
export function agentSecretEnv(harness: string, spec: AgentSetupSpec | undefined = AGENT_SETUP[harness]): Record<string, string> {
  if (!spec?.keys?.length) return {}
  let local: Record<string, string>
  try { local = localSecretValues() } catch { return {} }
  const env: Record<string, string> = {}
  for (const key of spec.keys) {
    const value = local[agentSecretName(harness, key.env)]
    if (value?.trim()) env[key.env] = value
  }
  return env
}
