type Guard = (target: string) => boolean
const guards = new Set<Guard>()

export function registerNavigationGuard(guard: Guard): () => void {
  guards.add(guard)
  return () => { guards.delete(guard) }
}
export function allowNavigation(target: string): boolean {
  for (const guard of guards) if (!guard(target)) return false
  return true
}
export function navigationGuardActive(): boolean {
  return guards.size > 0
}
