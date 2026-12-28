import { release } from 'node:os'

const wsl = process.platform === 'linux' && /microsoft/i.test(release())

// WSL에서는 C:\ 형식의 경로를 기본 마운트 위치(/mnt/c)로 바꾼다. 다른 환경과 형식은 그대로 둔다.
export function localPath(path: string, enabled = wsl) {
  if (!enabled || !/^[a-z]:[\\/]/i.test(path)) return path
  return `/mnt/${path[0].toLowerCase()}/${path.slice(3).replaceAll('\\', '/')}`
}
