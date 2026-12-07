import React, { createContext, useContext, useEffect, useMemo, useState } from 'react'
import { useColorScheme } from 'react-native'
import { loadThemePreference, saveThemePreference, type ThemePreference } from '../core/storage'
import { DARK_PALETTE, LIGHT_PALETTE, type ThemePalette } from './tokens'

interface ThemeContextValue {
  palette: ThemePalette
  preference: ThemePreference
  setPreference: (pref: ThemePreference) => void
}

const ThemeContext = createContext<ThemeContextValue>({
  palette: LIGHT_PALETTE,
  preference: 'system',
  setPreference: () => undefined,
})

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const system = useColorScheme()
  const [preference, setPrefState] = useState<ThemePreference>('system')

  useEffect(() => {
    void loadThemePreference().then(setPrefState)
  }, [])

  const setPreference = (next: ThemePreference) => {
    setPrefState(next)
    void saveThemePreference(next)
  }

  const palette = useMemo(() => {
    const resolved = preference === 'system' ? (system === 'dark' ? 'dark' : 'light') : preference
    return resolved === 'dark' ? DARK_PALETTE : LIGHT_PALETTE
  }, [preference, system])

  const value = useMemo(() => ({ palette, preference, setPreference }), [palette, preference])
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>
}

export const useTheme = () => useContext(ThemeContext)
