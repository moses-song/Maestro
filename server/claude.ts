import { spawn, execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { createInterface } from 'node:readline'
import type { Choice, Model, Account, Access } from '../src/types.ts'
import { resultText } from './claude-history.ts'
import type { Payload } from './codex.ts'

const native = join(homedir(), '.local', 'bin', process.platform === 'win32' ? 'claude.exe' : 'claude')
const cli = process.env.CLAUDE_BIN || (existsSync(native) ? native : 'claude')
export const claudeModels: Model[] = ['sonnet', 'opus', 'fable', 'haiku'].map((id) => ({
  agent: 'claude',
  id,
  name: 'Claude ' + id[0].toUpperCase() + id.slice(1),
  primary: id === 'sonnet',
  efforts: id === 'haiku' ? [] : ['low', 'medium', 'high'],
  effort: id === 'haiku' ? '' : 'medium',
}))
// 기록에는 전체 모델 이름이 남는다. 선택 목록에 있는 계열이면 같은 항목으로 맞춘다.
export const claudeAlias = (model: string) =>
  claudeModels.find((m) => model.startsWith('claude-') && model.split('-').includes(m.id))?.id || model
export function claudeAccount() {
  return new Promise<Account>((resolve) => {
    execFile(
      cli,
      ['auth', 'status', '--json'],
      { windowsHide: true, timeout: 12000, maxBuffer: 32000 },
      (err, stdout) => {
        try {
          const data = JSON.parse(stdout)
          resolve({
            installed: true,
            signedIn: data.loggedIn === true,
            label: data.email || (data.loggedIn ? 'Claude Code' : '로그인 필요'),
            description: data.loggedIn ? data.authMethod : undefined,
          })
        } catch {
          resolve({
            installed: err?.code !== 'ENOENT',
            signedIn: false,
            label: err?.code === 'ENOENT' ? '설치 필요' : '로그인 확인 실패',
          })
        }
      }
    )
  })
}
export function claudeLogout() {
  return new Promise<void>((resolve, reject) =>
    execFile(cli, ['auth', 'logout'], { windowsHide: true, timeout: 15000 }, (err) =>
      err ? reject(new Error('Claude 로그아웃 실패')) : resolve()
    )
  )
}
export function claudeLogin(onUrl: (url: string) => void, done: (ok: boolean) => void) {
  const child = spawn(cli, ['auth', 'login', '--claudeai'], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let buf = ''
  function scan(data: Buffer) {
    buf = (buf + data.toString()).slice(-24000)
    const link = buf.match(
      /https:\/\/(?:[a-z]+\.)?(?:anthropic\.com|claude\.ai|claude\.com)\/[^\s\x1b]+(?=\s|\x1b)/i
    )?.[0]
    if (link) onUrl(link)
  }
  child.stdout.on('data', scan)
  child.stderr.on('data', scan)
  child.on('error', () => done(false))
  child.on('close', (code) => done(code === 0))
  return () => child.kill()
}
export function claudeArgs(
  choice: Choice,
  access: Access,
  instructions: string,
  session?: { id: string; resume: boolean }
) {
  const writes = !!session && access === 'workspace-write'
  const args = [
    '-p',
    '--output-format',
    'stream-json',
    '--verbose',
    '--model',
    choice.model,
    '--permission-mode',
    // 폴더 수정에서는 Claude Code가 명령마다 허용 여부를 판단한다. 물어볼 창이 없어 확인이 필요한 명령은 거절된다.
    writes ? 'auto' : 'dontAsk',
    '--strict-mcp-config',
    '--setting-sources',
    'user',
    '--append-system-prompt',
    instructions,
  ]
  if (choice.effort) args.push('--effort', choice.effort)
  if (session) {
    args.push(session.resume ? '--resume' : '--session-id', session.id)
    args.push(
      '--tools',
      writes ? 'Read,Glob,Grep,Edit,Write,Bash' : 'Read,Glob,Grep',
      '--allowedTools',
      'Read',
      'Glob',
      'Grep'
    )
    if (writes) args.push('Edit(./**)', 'Write(./**)')
  } else args.push('--no-session-persistence', '--tools', '')
  return args
}
// 검토 근거로 쓸 수 있게 명령의 종료 코드와 출력을 남긴다. 끝났는지 알 수 없는 명령에는 종료 코드를 적지 않는다.
export function commandResult(id: string, command: string, result: Payload, detail?: Payload): Payload {
  const output = resultText(result.content)
  const item = {
    type: 'commandExecution',
    id,
    command,
    aggregatedOutput: output.slice(-128000),
    ...(output.length > 128000 ? { outputTruncated: true } : {}),
  }
  if (result.is_error) {
    const code = output.match(/^Exit code (\d+)/)?.[1]
    return { ...item, status: 'failed', ...(code ? { exitCode: Number(code) } : {}) }
  }
  if (detail?.backgroundTaskId || detail?.interrupted) return { ...item, status: '완료 여부 미확인' }
  return { ...item, status: 'completed', exitCode: 0 }
}
export function runClaude(
  cwd: string,
  choice: Choice,
  prompt: string,
  signal: AbortSignal,
  opts?: {
    id: string
    resume: boolean
    access: Access
    instructions: string
    event: (item: Payload, started?: boolean) => void
  }
) {
  signal.throwIfAborted()
  const args = claudeArgs(
    choice,
    opts?.access || 'read-only',
    opts?.instructions || 'Return only the requested JSON. No tool use.',
    opts
  )
  return new Promise<string>((resolve, reject) => {
    const child = spawn(cli, args, { cwd, windowsHide: true, signal, stdio: ['pipe', 'pipe', 'pipe'] })
    const timer = opts ? undefined : setTimeout(() => child.kill(), 150000)
    const changes = new Map<string, { path: string; kind: 'write' | 'update' }>()
    const commands = new Map<string, string>()
    let answer = '',
      denied = false,
      success = false,
      seq = 0
    child.on('error', (e) => {
      clearTimeout(timer)
      reject(e)
    })
    child.stderr.resume()
    child.stdin.on('error', () => {})
    createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', (line) => {
      let data
      try {
        data = JSON.parse(line)
      } catch {
        return
      }
      if (data.type === 'assistant' && opts)
        for (const block of data.message?.content || []) {
          if (block.type === 'text')
            opts.event({ type: 'agentMessage', id: 'partial' + seq++, phase: 'commentary', text: block.text })
          if (
            block.type === 'tool_use' &&
            block.name === 'Bash' &&
            typeof block.input?.command === 'string'
          ) {
            const command = block.input.command
            commands.set(block.id, command)
            opts.event({ type: 'commandExecution', id: block.id, command, status: '실행 중' }, true)
          } else if (block.type === 'tool_use') {
            if (['Write', 'Edit'].includes(block.name) && typeof block.input?.file_path === 'string') {
              const path = block.input.file_path
              const kind = block.name === 'Edit' ? 'update' : 'write'
              changes.set(block.id, { path, kind })
              opts.event(
                {
                  type: 'fileChange',
                  id: 'edit-' + block.id,
                  status: 'inProgress',
                  changes: [{ path, kind: { type: kind }, diff: '' }],
                },
                true
              )
            }
            opts.event({
              type: 'commandExecution',
              id: block.id,
              command: [block.name, block.input?.file_path || block.input?.path].filter(Boolean).join(' · '),
              status: '요청됨',
            })
          }
        }
      if (data.type === 'user' && opts && Array.isArray(data.message?.content)) {
        for (const result of data.message.content) {
          if (result.type !== 'tool_result') continue
          const command = commands.get(result.tool_use_id)
          if (command !== undefined) {
            commands.delete(result.tool_use_id)
            opts.event(commandResult(result.tool_use_id, command, result, data.tool_use_result))
            continue
          }
          const change = changes.get(result.tool_use_id)
          changes.delete(result.tool_use_id)
          if (change && !result.is_error)
            opts.event({
              type: 'fileChange',
              status: 'completed',
              id: 'edit-' + result.tool_use_id,
              changes: [
                {
                  path: change.path,
                  kind: { type: change.kind },
                  diff: 'Claude Code에서 파일을 수정했습니다. 파일명을 눌러 현재 내용을 확인하세요.',
                },
              ],
            })
        }
      }
      if (data.type === 'result') {
        success = !data.is_error && data.subtype === 'success'
        answer = String(data.result || '')
        denied = !!data.permission_denials?.length
      }
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code !== 0 || !success || !answer.trim())
        return reject(new Error('Claude Code 실행 실패 · 로그인, 모델 및 사용 한도를 확인하세요.'))
      resolve(denied ? answer + '\n\n도구 실행 권한이 거절되었습니다.\n[[MAESTRO:BLOCKED]]' : answer)
    })
    child.stdin.end(prompt)
  })
}
