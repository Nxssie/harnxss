import { existsSync } from 'fs'
import { homedir } from 'os'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'

const __dirname = dirname(fileURLToPath(import.meta.url))

export const HOME = homedir()
export const REPO_ROOT = join(__dirname, '../../../..')
export const INSTALL_SCRIPT = join(REPO_ROOT, 'install.sh')

export interface ToolStatus {
  id: string
  name: string
  installed: boolean
}

export function getToolStatuses(): ToolStatus[] {
  return [
    { id: 'claude',   name: 'Claude Code', installed: existsSync(join(HOME, '.claude')) },
    { id: 'opencode', name: 'OpenCode',    installed: existsSync(join(HOME, '.config/opencode')) },
    { id: 'factory',  name: 'Factory',     installed: existsSync(join(HOME, '.factory')) },
    { id: 'mise',     name: 'Mise',        installed: existsSync(join(HOME, '.config/mise')) },
  ]
}
