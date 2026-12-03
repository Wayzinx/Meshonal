import { withLock } from '@meshonal/core'

export function serialize<T>(projectDir: string, operation: () => Promise<T>): Promise<T> {
  return withLock(projectDir, operation)
}
