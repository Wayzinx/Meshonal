import React, { useEffect, useRef } from 'react'
import { Animated, Easing, View } from 'react-native'
import Svg, { Circle, Ellipse, Path } from 'react-native-svg'
import { useTheme } from '../theme/ThemeContext'

/** Meshonal 原创节拍蜂标（与 Web 控制台同源矢量）。 */
export function BeeMark({ size = 28 }: { size?: number }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 64 64">
      <Path
        d="M25 31C15 17 3 21 6.6 30c2.4 6 12 6 18.4 1z"
        fill="#E6EDF3"
        stroke="#2A241F"
        strokeWidth={3.4}
        strokeLinejoin="round"
      />
      <Path
        d="M39 31c10-14 22-10 18.4-1-2.4 6-12 6-18.4 1z"
        fill="#E6EDF3"
        stroke="#2A241F"
        strokeWidth={3.4}
        strokeLinejoin="round"
      />
      <Path
        d="M27 25Q25 15 21 10.5M37 25Q39 15 43 10.5"
        fill="none"
        stroke="#2A241F"
        strokeWidth={3.6}
        strokeLinecap="round"
      />
      <Circle cx={21} cy={10.5} r={3.8} fill="#2A241F" />
      <Circle cx={43} cy={10.5} r={3.8} fill="#2A241F" />
      <Ellipse cx={32} cy={40.5} rx={19} ry={18} fill="#F0B14A" />
      <Path
        d="M14.6 44q17.4 4.8 34.8 0l-.9 5.2q-16.5 4.4-33 0zM17.4 51.2q14.6 4 29.2 0l-3.6 4.8q-11 3-22 0z"
        fill="#2A241F"
      />
      <Ellipse cx={32} cy={40.5} rx={19} ry={18} fill="none" stroke="#2A241F" strokeWidth={3.6} />
      <Ellipse cx={25.6} cy={34.6} rx={3.2} ry={3.8} fill="#2A241F" />
      <Ellipse cx={38.4} cy={34.6} rx={3.2} ry={3.8} fill="#2A241F" />
    </Svg>
  )
}

export type DotTone = 'success' | 'running' | 'failed' | 'waiting' | 'stale' | 'accent'

/** 遵循 Quiet Until Live：只在 pulse=true 时按 1200ms 节拍呼吸，静止状态绝不闪烁。 */
export function StatusDot({ tone, pulse = false, size = 8 }: { tone: DotTone; pulse?: boolean; size?: number }) {
  const { palette } = useTheme()
  const scale = useRef(new Animated.Value(1)).current
  const opacity = useRef(new Animated.Value(1)).current

  const color =
    tone === 'success'
      ? palette.success
      : tone === 'running'
        ? palette.running
        : tone === 'failed'
          ? palette.failed
          : tone === 'waiting'
            ? palette.waiting
            : tone === 'accent'
              ? palette.accent
              : palette.ink3

  useEffect(() => {
    if (!pulse) {
      scale.setValue(1)
      opacity.setValue(1)
      return
    }
    const loop = Animated.loop(
      Animated.sequence([
        Animated.parallel([
          Animated.timing(scale, { toValue: 1.35, duration: 600, easing: Easing.inOut(Easing.ease), useNativeDriver: true }),
          Animated.timing(opacity, { toValue: 0.45, duration: 600, easing: Easing.inOut(Easing.ease), useNativeDriver: true }),
        ]),
        Animated.parallel([
          Animated.timing(scale, { toValue: 1, duration: 600, easing: Easing.inOut(Easing.ease), useNativeDriver: true }),
          Animated.timing(opacity, { toValue: 1, duration: 600, easing: Easing.inOut(Easing.ease), useNativeDriver: true }),
        ]),
      ]),
    )
    loop.start()
    return () => loop.stop()
  }, [pulse, scale, opacity])

  return (
    <View style={{ width: size + 4, height: size + 4, alignItems: 'center', justifyContent: 'center' }}>
      <Animated.View
        style={{
          width: size,
          height: size,
          borderRadius: size / 2,
          backgroundColor: color,
          transform: [{ scale }],
          opacity,
        }}
      />
    </View>
  )
}
