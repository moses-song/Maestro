import { readdirSync } from 'node:fs'
import { release } from 'node:os'
import { join } from 'node:path'

const wsl = process.platform === 'linux' && /microsoft/i.test(release())

// WSL에서는 C:\ 형식의 경로를 기본 마운트 위치(/mnt/c)로 바꾼다. 다른 환경과 형식은 그대로 둔다.
export function localPath(path: string, enabled = wsl) {
  if (!enabled || !/^[a-z]:[\\/]/i.test(path)) return path
  return `/mnt/${path[0].toLowerCase()}/${path.slice(3).replaceAll('\\', '/')}`
}

// Windows 드라이브는 대소문자를 가리지 않아 realpath도 입력한 표기를 그대로 돌려준다.
// 같은 폴더가 다른 프로젝트로 나뉘지 않도록 디스크에 있는 이름으로 맞춘다.
export function diskCase(path: string, enabled = wsl && /^\/mnt\/[a-z]\//.test(path)) {
  if (!enabled) return path
  let result = '/'
  for (const name of path.split('/').filter(Boolean)) {
    let actual = name
    try {
      const names = readdirSync(result)
      if (!names.includes(name)) {
        const same = names.filter((n) => n.toLowerCase() === name.toLowerCase())
        if (same.length === 1) actual = same[0]
      }
    } catch {}
    result = join(result, actual)
  }
  return result
}
