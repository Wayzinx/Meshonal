/**
 * Meshonal「节拍控制室」移动端 Design Tokens（对齐仓库根 DESIGN.md）：
 * - 浅色：暖纸 Paper + 纸面 Surface + 墨 Ink
 * - 深色：石墨夜 Graphite Night + 石墨面 Surface + 暖白墨
 * - 节拍橙（#D96B27 / #E78D4B）克制使用（<5%）：仅品牌标、活跃刻度、焦点环、实时脉动
 * - Ink Not Paint：主按钮使用墨色，不滥用高饱和品牌底色
 */

export interface ThemePalette {
  mode: 'light' | 'dark'
  paper: string
  paperSunken: string
  surface: string
  rail: string
  border: string
  borderStrong: string
  ink: string
  ink2: string
  ink3: string
  inkInverse: string
  accent: string
  accentSoft: string
  success: string
  successSoft: string
  running: string
  runningSoft: string
  failed: string
  failedSoft: string
  waiting: string
  waitingSoft: string
  stale: string
  staleSoft: string
  userBubble: string
  userBubbleText: string
  codeBg: string
  scrim: string
}

export const LIGHT_PALETTE: ThemePalette = {
  mode: 'light',
  paper: '#F6F4F0',
  paperSunken: '#EFECE6',
  surface: '#FEFDFA',
  rail: '#EFECE6',
  border: 'rgba(29, 26, 23, 0.10)',
  borderStrong: 'rgba(29, 26, 23, 0.18)',
  ink: '#1D1A17',
  ink2: '#56504A',
  ink3: '#736C64',
  inkInverse: '#FEFDFA',
  accent: '#D96B27',
  accentSoft: 'rgba(217, 107, 39, 0.12)',
  success: '#267A50',
  successSoft: 'rgba(38, 122, 80, 0.12)',
  running: '#2E62C4',
  runningSoft: 'rgba(46, 98, 196, 0.12)',
  failed: '#C23838',
  failedSoft: 'rgba(194, 56, 56, 0.12)',
  waiting: '#A66E12',
  waitingSoft: 'rgba(166, 110, 18, 0.13)',
  stale: '#704CA8',
  staleSoft: 'rgba(112, 76, 168, 0.12)',
  userBubble: '#1D1A17',
  userBubbleText: '#FEFDFA',
  codeBg: '#F1EDE6',
  scrim: 'rgba(20, 18, 15, 0.48)',
}

export const DARK_PALETTE: ThemePalette = {
  mode: 'dark',
  paper: '#151412',
  paperSunken: '#1B1917',
  surface: '#201E1B',
  rail: '#1B1917',
  border: 'rgba(236, 233, 227, 0.11)',
  borderStrong: 'rgba(236, 233, 227, 0.20)',
  ink: '#ECE9E3',
  ink2: '#ABA49B',
  ink3: '#8A837A',
  inkInverse: '#151412',
  accent: '#E78D4B',
  accentSoft: 'rgba(231, 141, 75, 0.16)',
  success: '#4DB67F',
  successSoft: 'rgba(77, 182, 127, 0.16)',
  running: '#6A9BFF',
  runningSoft: 'rgba(106, 155, 255, 0.16)',
  failed: '#E56B6B',
  failedSoft: 'rgba(229, 107, 107, 0.16)',
  waiting: '#E0A63E',
  waitingSoft: 'rgba(224, 166, 62, 0.16)',
  stale: '#A783E6',
  staleSoft: 'rgba(167, 131, 230, 0.16)',
  userBubble: '#ECE9E3',
  userBubbleText: '#151412',
  codeBg: '#272420',
  scrim: 'rgba(0, 0, 0, 0.65)',
}

export const RADIUS = {
  xs: 4,
  sm: 8,
  md: 14,
  lg: 18,
  pill: 999,
} as const

export const SPACE = {
  1: 4,
  2: 8,
  3: 12,
  4: 16,
  5: 20,
  6: 24,
} as const
