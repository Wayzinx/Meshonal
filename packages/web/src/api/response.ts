export class ApiRequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly detail?: unknown,
    readonly body?: unknown,
    readonly request?: { method: string; path: string },
  ) {
    super(message)
    this.name = 'ApiRequestError'
  }
}

/** 不回显 HTML/畸形响应；保留 HTTP 状态与请求上下文，供上层分类及重试。 */
export async function readApiResponse(res: Response, method: string, path: string): Promise<unknown> {
  const text = await res.text()
  let data: unknown
  if (text.trim()) {
    try {
      data = JSON.parse(text)
    } catch {
      throw new ApiRequestError(res.status, res.ok ? '服务返回的数据格式不正确，请重试；若持续出现，请联系维护者。' : `服务请求失败（HTTP ${res.status}），请稍后重试。`, undefined, undefined, { method, path })
    }
  }
  if (!res.ok) {
    const err = typeof data === 'object' && data !== null ? data as { error?: unknown; detail?: unknown } : undefined
    throw new ApiRequestError(res.status, typeof err?.error === 'string' && err.error.trim() ? err.error : `服务请求失败（HTTP ${res.status}），请稍后重试。`, err?.detail, data, { method, path })
  }
  return data
}
