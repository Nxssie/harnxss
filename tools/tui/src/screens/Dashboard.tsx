import { Box, Text } from 'ink'
import React, { useEffect, useState } from 'react'
import { getToolStatuses, type ToolStatus } from '../utils/fs.js'

export function Dashboard() {
  const [tools, setTools] = useState<ToolStatus[]>([])

  useEffect(() => {
    setTools(getToolStatuses())
  }, [])

  return (
    <Box flexDirection="column" gap={1}>
      <Box flexDirection="column">
        <Text bold>Tools</Text>
        <Box flexDirection="row" gap={3} flexWrap="wrap">
          {tools.map(t => (
            <Box key={t.id} gap={1}>
              <Text color={t.installed ? 'green' : 'gray'}>{t.installed ? '●' : '○'}</Text>
              <Text color={t.installed ? 'white' : 'gray'}>{t.name}</Text>
            </Box>
          ))}
        </Box>
      </Box>

      <Text color="gray" dimColor>Tab / 1-2 to navigate  q to quit</Text>
    </Box>
  )
}
