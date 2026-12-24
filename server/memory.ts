import { execFile } from 'node:child_process'
import { totalmem, freemem } from 'node:os'
import { join } from 'node:path'
import { readFile } from 'node:fs/promises'
import type { MemoryInfo } from '../src/types.ts'
export function pressure(percent: number, limit: number, previous: boolean) {
  return previous ? percent > limit - 4 : percent >= limit
}
export async function rss(pid?: number): Promise<number> {
  if (!pid || !Number.isSafeInteger(pid) || pid <= 0) return 0
  if (process.platform === 'win32') {
    const ps = join(
      process.env.SystemRoot || 'C:\\Windows',
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe'
    )
    return new Promise((resolve) =>
      execFile(
        ps,
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          '(Get-Process -Id ' + pid + ' -ErrorAction SilentlyContinue).WorkingSet64',
        ],
        { timeout: 4500, windowsHide: true },
        (e, out) => resolve(e ? 0 : Number(out.trim()) || 0)
      )
    )
  }
  try {
    return (
      Number((await readFile('/proc/' + pid + '/status', 'utf8')).match(/VmRSS:\s+(\d+)/)?.[1] || 0) * 1024
    )
  } catch {
    return 0
  }
}
export function sample(limit: number, old?: MemoryInfo): MemoryInfo {
  const total = totalmem(),
    free = freemem(),
    percent = Math.floor(((total - free) * 100) / total)
  return {
    total,
    free,
    percent,
    bridge: old?.bridge || 0,
    node: process.memoryUsage().rss,
    pressure: pressure(percent, limit, !!old?.pressure),
    last: old?.last,
    sampled: Date.now(),
  }
}
