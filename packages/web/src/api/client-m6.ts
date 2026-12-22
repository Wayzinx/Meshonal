import { ApiRequestError } from './client'
import { RuntimeConflictError, type M6Source } from './source-m6'

interface Http {
  req: <T>(method: string, path: string, body?: unknown) => Promise<T>
  get: <T>(path: string) => Promise<T>
}

const enc = encodeURIComponent

/** M6 接口的 HTTP 实现（docs/design/27 §4）。 */
export function createM6Http({ req, get }: Http): M6Source {
  return {
    runtimeConfig: () => get('/space/runtime'),
    patchRuntime: (patch) =>
      req<Awaited<ReturnType<M6Source['patchRuntime']>>>('PATCH', '/space/runtime', patch).catch((e: unknown) => {
        if (e instanceof ApiRequestError && e.status === 409) throw new RuntimeConflictError(e.message)
        throw e
      }),
    scheduling: () => get('/space/scheduling'),
    pairings: () => get('/pairings'),
    runtimeCatalog: () => get('/space/runtime/catalog'),
    refreshCatalog: (target) => req('POST', '/space/runtime/catalog/refresh', { target }),
    testRuntime: (body) => req('POST', '/space/runtime/test', body),
    putSecret: (name, value, reason) => req('PUT', `/secrets/${enc(name)}`, { value, reason }),
    deleteSecret: (name, reason) => req('DELETE', `/secrets/${enc(name)}`, { reason }),
    agentSetup: () => get('/space/runtime/agents'),
    installAgent: (harness, reason) => req('POST', `/space/runtime/agents/${enc(harness)}/install`, { reason }),
    agentInstallJob: (id) => get(`/space/runtime/agents/jobs/${enc(id)}`),
    setAgentKey: (harness, env, value, reason) => req(value === null ? 'DELETE' : 'PUT', `/space/runtime/agents/${enc(harness)}/keys/${enc(env)}`, value === null ? { reason } : { value, reason }),
  }
}
