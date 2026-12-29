import { execFile } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { release } from 'node:os'
import { join } from 'node:path'

const wsl = process.platform === 'linux' && /microsoft/i.test(release())

// WSL에서는 C:\ 형식의 경로를 기본 마운트 위치(/mnt/c)로 바꾼다. 다른 환경과 형식은 그대로 둔다.
export function localPath(path: string, enabled = wsl) {
  if (!enabled || !/^[a-z]:[\\/]/i.test(path)) return path
  return `/mnt/${path[0].toLowerCase()}/${path.slice(3).replaceAll('\\', '/')}`
}

// localPath의 반대 방향. Windows 드라이브 밖의 폴더에는 대응하는 경로가 없다.
export function windowsPath(path: string) {
  const [, drive, rest] = path.match(/^\/mnt\/([a-z])\/(.*)$/) || []
  return drive && `${drive.toUpperCase()}:\\${rest.replaceAll('/', '\\')}`
}
export type WindowsSide = {
  home(): Promise<string | undefined>
  toLocal(path: string): string
  toWindows(path: string): string | undefined
}
// 여러 곳에서 동시에 물어도 한 번만 조회하고 같은 결과를 기다린다. 실패하면 잠시 뒤 다시 조회한다.
export function remembered(find: () => Promise<string | undefined>, retry = 60000) {
  let known: string | undefined
  let pending: Promise<string | undefined> | undefined
  let checked = -Infinity
  return async () => {
    if (known) return known
    if (!pending && Date.now() - checked >= retry)
      pending = find().then((value) => {
        known = value
        checked = Date.now()
        pending = undefined
        return value
      })
    return pending
  }
}
// 로그인 직후에는 Windows 명령이 실패할 수 있다.
const windowsHome = remembered(
  () =>
    new Promise((resolve) =>
      execFile(
        '/mnt/c/Windows/System32/cmd.exe',
        ['/u', '/c', 'echo %USERPROFILE%'],
        { cwd: '/mnt/c', encoding: 'utf16le', timeout: 5000 },
        (error, stdout) => {
          const path = localPath(String(stdout).trim())
          resolve(!error && path.startsWith('/mnt/') ? path : undefined)
        }
      )
    )
)
export const windowsSide: WindowsSide | undefined = wsl
  ? { home: windowsHome, toLocal: (path) => localPath(path), toWindows: windowsPath }
  : undefined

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
