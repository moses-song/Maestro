import { spawn, execFileSync, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface } from 'node:readline'
import { existsSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { homedir } from 'node:os'

export type Payload = Record<string, any>
export type RpcId = string | number
export interface Transport {
  call(method: string, params: Payload): Promise<any>
  respond(id: RpcId, result: Payload): void
  fail(id: RpcId): void
}

// Windows npm installs expose a .cmd shim. Invoke the package entry point with
// Node so project names and paths never need to be interpreted by cmd.exe.
export function windowsCodex(folders: string[]) {
  for (const dir of folders) {
    if (!isAbsolute(dir)) continue
    const exe = join(dir, 'codex.exe')
    if (existsSync(exe)) return { command: exe, args: [] as string[] }
    const entry = join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js')
    if (existsSync(join(dir, 'codex.cmd')) && existsSync(entry))
      return { command: process.execPath, args: [entry] }
  }
}
function codexCommand() {
  const override = process.env.CODEX_BIN
  if (override)
    return /\.m?js$/i.test(override)
      ? { command: process.execPath, args: [override] }
      : { command: override, args: [] }
  if (process.platform !== 'win32') return { command: 'codex', args: [] }
  const found = windowsCodex([
    ...(process.env.PATH || '').split(';').map((folder) => folder.replaceAll('"', '')),
    join(homedir(), '.local', 'bin'),
    ...(process.env.APPDATA ? [join(process.env.APPDATA, 'npm')] : []),
  ])
  if (found) return found
  // The Microsoft Store desktop build may only put codex.exe on PATH for its own children.
  try {
    const ps = join(
      process.env.SystemRoot || 'C:\\Windows',
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe'
    )
    const installed = execFileSync(
      ps,
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '(Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1).InstallLocation',
      ],
      { windowsHide: true, encoding: 'utf8', timeout: 10000 }
    ).trim()
    if (installed) {
      const cli = join(installed, 'app', 'resources', 'codex.exe')
      if (existsSync(cli)) return { command: cli, args: [] }
    }
  } catch {
    /* The spawn error below will be shown in the dashboard. */
  }
  throw new Error('Codex 실행 파일을 찾지 못했습니다. CODEX_BIN에 codex.exe 전체 경로를 지정하세요.')
}

// One local stdio connection multiplexes independent threads. Never expose raw RPC to the browser.
export class Codex implements Transport {
  private child?: ChildProcessWithoutNullStreams
  get pid() {
    return this.child?.pid
  }
  get pending() {
    return this.waiting.size > 0
  }
  async recycle() {
    if (this.pending) throw new Error('동기화가 끝난 후 다시 시도하세요.')
    const previous = this.child
    this.child = undefined
    previous?.stdin.end()
    previous?.kill()
    await this.open()
  }
  private seq = 0
  private waiting = new Map<number, { resolve(value: any): void; reject(error: Error): void }>()
  onEvent = (_method: string, _params: Payload) => {}
  onRequest = (id: RpcId, _method: string, _params: Payload) => {
    this.fail(id)
  }
  onClose = (_reason: string) => {}

  async open() {
    if (this.child) throw new Error('Codex 연결이 이미 열려 있습니다.')
    const { command, args } = codexCommand()
    const child = spawn(command, [...args, 'app-server', '--listen', 'stdio://'], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.child = child
    const disconnect = (reason: string) => {
      if (child !== this.child) return
      this.child = undefined
      for (const w of this.waiting.values()) w.reject(new Error(reason))
      this.waiting.clear()
      this.onClose(reason)
    }
    child.on('error', (e) => disconnect(e.message))
    child.on('exit', (code) => disconnect(`Codex 연결이 종료됐습니다 (${code ?? '중단'}).`))
    child.stdin.on('error', () => child.kill())
    child.stderr.resume()
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
    lines.on('line', (line) => {
      if (child !== this.child) return
      let msg
      try {
        msg = JSON.parse(line)
      } catch {
        return
      }
      if (msg.method && msg.id != null) this.onRequest(msg.id, msg.method, msg.params ?? {})
      else if (msg.method) this.onEvent(msg.method, msg.params ?? {})
      else {
        const w = this.waiting.get(msg.id)
        this.waiting.delete(msg.id)
        if (msg.error) w?.reject(new Error(msg.error.message || 'Codex 요청 오류'))
        else w?.resolve(msg.result)
      }
    })
    try {
      await this.call('initialize', {
        clientInfo: { name: 'maestro_local', title: 'Maestro', version: '0.2.5' },
        // Command-specific extra permissions and available decisions are otherwise omitted.
        capabilities: { experimentalApi: true },
      })
      this.send({ method: 'initialized', params: {} })
    } catch (e) {
      child.kill()
      throw e
    }
  }

  private send(msg: Payload) {
    if (!this.child?.stdin.writable) throw new Error('Codex에 연결되지 않았습니다.')
    this.child.stdin.write(JSON.stringify(msg) + '\n')
  }

  call(method: string, params: Payload) {
    const id = ++this.seq
    const timeout = setTimeout(() => {
      this.waiting.get(id)?.reject(new Error(`Codex 응답 시간 초과 (${method})`))
      this.waiting.delete(id)
    }, 60000)
    return new Promise<any>((resolve, reject) => {
      this.waiting.set(id, { resolve, reject })
      this.send({ id, method, params })
    }).finally(() => {
      clearTimeout(timeout)
      this.waiting.delete(id)
    })
  }
  respond(id: RpcId, result: Payload) {
    this.send({ id, result })
  }
  fail(id: RpcId) {
    this.send({ id, error: { code: -32601, message: 'Unsupported client request' } })
  }
  close() {
    this.child?.stdin.end()
    this.child?.kill()
  }
}

export const threadQuery = {
  limit: 100,
  sourceKinds: ['cli', 'vscode', 'appServer', 'exec'],
  sortKey: 'updated_at',
  useStateDbOnly: true,
  currentAccountOnly: true,
}
