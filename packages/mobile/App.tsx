import React from 'react'
import { SafeAreaProvider } from 'react-native-safe-area-context'
import { AppRoot } from './src/AppRoot'
import { ThemeProvider } from './src/theme/ThemeContext'

export default function App() {
  return (
    <SafeAreaProvider>
      <ThemeProvider>
        <AppRoot />
      </ThemeProvider>
    </SafeAreaProvider>
  )
}
