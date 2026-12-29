import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import type { Settings, Task } from '../src/types.ts'

export interface Saved {
  settings: Settings
  projects: string[]
  hidden?: string[]
  aliases?: Record<string, string>
  taskAliases?: Record<string, string>
  hiddenTasks?: string[]
  tasks: Task[]
}
export interface Store {
  load(): Saved | null
  write(snapshot: Saved): void
}

export function fileStore(dir: string, accountKey: string): Store {
  const key = createHash('sha256').update(accountKey).digest('hex').slice(0, 24)
  const path = join(dir, key + '.json')
  return {
    load: () => (existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null),
    write(data) {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      writeFileSync(path + '.tmp', JSON.stringify(data), { mode: 0o600 })
      renameSync(path + '.tmp', path)
    },
  }
}
