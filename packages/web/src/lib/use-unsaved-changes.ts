import { useEffect } from 'react'
import { registerNavigationGuard } from './navigation-guard'

/** 草稿只留组件内存；离开时询问，不把密钥或权限草稿写入本机存储。 */
export function useUnsavedChanges(dirty: boolean, label = '当前表单') {
  useEffect(() => {
    if (!dirty) return
    const from = location.pathname + location.search
    const off = registerNavigationGuard((target) => target === from || window.confirm(`${label}有未保存的修改，离开后会丢失。继续？`))
    const before = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = '' }
    window.addEventListener('beforeunload', before)
    return () => { off(); window.removeEventListener('beforeunload', before) }
  }, [dirty, label])
}
