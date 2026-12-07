import { useLocation } from './router'
import { personalSteward } from './space'

/**
 * 同一套管家实现的两个身份（docs/design/46 §2）：空间成员共享的叫总管，个人的叫管家。
 * 按地址判断，和 api/client 选接口用同一个函数：问的是哪个，就显示哪个。
 */
export type StewardName = '总管' | '管家'

export const stewardName = (pathname = location.pathname): StewardName => (personalSteward(pathname) ? '管家' : '总管')

/** 组件里用：在个人页和空间页之间切换时跟着重渲染。 */
export function useStewardName(): StewardName {
  useLocation()
  return stewardName()
}

/** 数据里带着称呼的按钮文案（风险的"让管家协助处理"由服务端算好）：换成现在问的那个。 */
export const withStewardName = (label: string, name: StewardName): string => label.replace(/^让(?:管家|总管)/, `让${name}`)
