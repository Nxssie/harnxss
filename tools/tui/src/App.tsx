import { Box, Text, useApp, useInput } from 'ink'
import React, { useState } from 'react'
import { Dashboard } from './screens/Dashboard.js'
import { Install } from './screens/Install.js'

type Screen = 'dashboard' | 'install'

const TABS: Array<{ id: Screen; label: string; num: string }> = [
  { id: 'dashboard', label: 'Dashboard', num: '1' },
  { id: 'install',   label: 'Install',   num: '2' },
]

export function App() {
  const { exit } = useApp()
  const [screen, setScreen] = useState<Screen>('dashboard')

  useInput((input, key) => {
    if (input === 'q') { exit(); return }
    if (key.tab) {
      const idx = TABS.findIndex(t => t.id === screen)
      setScreen(TABS[(idx + 1) % TABS.length]!.id)
      return
    }
    if (input === '1') { setScreen('dashboard'); return }
    if (input === '2') { setScreen('install'); return }
  })

  return (
    <Box flexDirection="column">
      <Box borderStyle="round" borderColor="cyan" paddingX={1} marginBottom={1}>
        <Text bold color="cyan">harnxss  </Text>
        {TABS.map(t => {
          const active = t.id === screen
          return (
            <Text key={t.id} color={active ? 'cyan' : 'gray'}>
              {active ? `[${t.num}.${t.label}]` : `${t.num}.${t.label}`}
              {'  '}
            </Text>
          )
        })}
        <Text color="gray">tab:next  q:quit</Text>
      </Box>

      <Box paddingX={2} flexDirection="column">
        {screen === 'dashboard' && <Dashboard />}
        {screen === 'install' && <Install />}
      </Box>
    </Box>
  )
}
