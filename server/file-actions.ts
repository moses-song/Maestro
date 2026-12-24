import { execFile } from 'node:child_process'
import { readFileSync, lstatSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { openMode, type FileAction } from '../src/file-actions.ts'
import { check } from './policy.ts'

export type FileTarget = { path: string; directory: boolean }
export function nativeAction(target: FileTarget, action: unknown) {
  check(action === 'reveal' || action === 'open' || action === 'choose', '파일 동작을 확인하세요.')
  if (action === 'reveal') return action
  if (target.directory) {
    check(action === 'open', '폴더는 탐색기에서 열어 주세요.')
    return 'reveal'
  }
  const mode = openMode(target.path)
  check(mode !== 'restricted', '이 파일 형식은 탐색기에서 직접 확인하세요.')
  if (mode === 'text') {
    check(action === 'open', '스크립트와 코드는 텍스트 편집기로 열 수 있습니다.')
    return 'text'
  }
  return action
}
const messages: Record<string, string> = {
  folder: '폴더를 열었습니다.',
  selected: '탐색기에서 파일을 선택했습니다.',
  opened: '파일을 열었습니다.',
  chosen: '연결 프로그램을 선택했습니다.',
  cancelled: '프로그램 선택을 취소했습니다.',
}
// Keep paths as separate arguments, including spaces, quotes and non-ASCII names.
export function desktopCommand(target: FileTarget, action: FileAction, platform: NodeJS.Platform) {
  const command = nativeAction(target, action)
  const path = target.path
  check(command !== 'choose', '연결 프로그램 선택은 Windows에서 지원합니다.')
  if (platform === 'darwin') {
    const flags = command === 'reveal' && !target.directory ? ['-R'] : command === 'text' ? ['-e'] : []
    return { file: '/usr/bin/open', args: [...flags, path] }
  }
  check(platform === 'linux', '파일 경로를 복사해 확인하세요.')
  check(command !== 'text', '코드 파일은 대시보드에서 미리 보세요.')
  return { file: 'xdg-open', args: [command === 'reveal' && !target.directory ? dirname(path) : path] }
}
export async function launchFile(target: FileTarget, action: FileAction) {
  const command = nativeAction(target, action)
  const stat = lstatSync(target.path)
  check(
    !stat.isSymbolicLink() &&
      (target.directory ? stat.isDirectory() : stat.isFile() && (command === 'reveal' || stat.nlink === 1)),
    '파일 경로가 변경되었거나 링크입니다.'
  )
  if (process.platform !== 'win32') {
    const { file, args } = desktopCommand(target, action, process.platform)
    try {
      await promisify(execFile)(file, args, { shell: false, timeout: 20000, maxBuffer: 64000 })
    } catch {
      throw new Error('시스템에서 열 수 없습니다. 데스크톱 환경과 기본 프로그램을 확인하세요.')
    }
    return { message: command === 'reveal' ? '파일 관리자에서 위치를 열었습니다.' : messages.opened }
  }
  const program = join(
    process.env.SystemRoot || 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe'
  )
  const script = readFileSync(join(import.meta.dirname, 'windows-shell.ps1'), 'utf8')
  return await new Promise<{ message: string }>((resolve, reject) => {
    execFile(
      program,
      ['-NoProfile', '-NonInteractive', '-STA', '-Command', script],
      {
        windowsHide: true,
        shell: false,
        encoding: 'utf8',
        env: { ...process.env, MAESTRO_FILE_TARGET: target.path, MAESTRO_FILE_ACTION: command },
        timeout: command === 'choose' ? 180000 : 20000,
        maxBuffer: 64000,
      },
      (err, out, stderr) => {
        const status = out.trim()
        if (!err && Object.hasOwn(messages, status)) return resolve({ message: messages[status] })
        const reason = stderr.includes('EXPLORER_NOT_CONFIRMED')
          ? '탐색기에서 대상 창이나 선택된 파일을 확인하지 못했습니다. 경로를 복사해 확인하세요.'
          : stderr.includes('NO_DESKTOP')
            ? 'Maestro를 Windows에 로그인한 사용자 세션에서 실행하세요.'
            : stderr.includes('OPEN_ERROR_')
              ? '기본 프로그램으로 열 수 없습니다. 연결 프로그램을 선택하세요.'
              : command === 'choose'
                ? '연결 프로그램 선택을 완료하지 못했습니다.'
                : command === 'reveal'
                  ? '탐색기를 열지 못했습니다. Windows 세션과 파일 접근 권한을 확인하세요.'
                  : '파일을 열지 못했습니다. 경로와 연결 프로그램을 확인하세요.'
        reject(new Error(reason))
      }
    )
  })
}
