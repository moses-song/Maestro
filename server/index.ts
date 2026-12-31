import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { Board } from './board.ts'
import { Codex } from './codex.ts'
import { dashboard, type Host } from './http.ts'
import { fileStore, type Store } from './store.ts'
import { Evaluator } from './assessment.ts'
import { claudeAccount, runClaude } from './claude.ts'
import { ClaudeHistory } from './claude-history.ts'
import { WindowsCodexHistory } from './codex-history.ts'
import { windowsSide } from './wsl.ts'
import { emptyAccounts, SignIn } from './accounts.ts'
import { sample, rss } from './memory.ts'
import { defaults } from '../src/types.ts'
import { check } from './policy.ts'
import { desktop, ready } from './desktop.ts'

const root = resolve(import.meta.dirname, '..')
const dist = resolve(root, 'dist')
const port = desktop ? 0 : Number(process.env.PORT || 4317)
if (!existsSync(resolve(dist, 'index.html'))) throw new Error('먼저 npm run build를 실행하세요.')
const userSkill = resolve(
  process.env.CODEX_HOME || resolve(homedir(), '.codex'),
  'skills/maestro-orchestrator/SKILL.md'
)
const skill = existsSync(userSkill) ? userSkill : resolve(root, 'skills/maestro-orchestrator/SKILL.md')
const folder =
  desktop && process.env.MAESTRO_DATA_DIR ? resolve(process.env.MAESTRO_DATA_DIR) : resolve(root, '.local')
let rpc: Codex | undefined
let connecting = false,
  cleaning = false,
  error = '',
  scope = '',
  lastClean = 0
let accounts = emptyAccounts()
let memory = sample(defaults.memoryLimit)
let lastSync = 0
let codexKey = ''
const claudeSessions = new ClaudeHistory(undefined, windowsSide)
const windowsCodex = windowsSide && new WindowsCodexHistory(windowsSide)
const identity = (a: { account?: { email?: string; type?: string }; userId?: string }) =>
  a.userId || a.account?.email || a.account?.type || 'local'
const login = new SignIn(
  () => notify(),
  async () => host.reconnect()
)

function accountStore(key: string, claudeKey?: string): Store {
  const primary = fileStore(folder, key)
  const secondary = claudeKey ? fileStore(folder, 'claude|' + claudeKey) : null
  return {
    load() {
      const saved = primary.load(),
        other = secondary?.load()
      if (!saved && !other) return null
      return {
        settings: saved?.settings || defaults,
        projects: saved?.projects || [],
        hidden: saved?.hidden,
        aliases: saved?.aliases,
        taskAliases: saved?.taskAliases,
        hiddenTasks: saved?.hiddenTasks,
        tasks: [...(saved?.tasks || []), ...(other?.tasks || [])],
      }
    },
    write(s) {
      primary.write({ ...s, tasks: s.tasks.filter((t) => t.agent !== 'claude') })
      secondary?.write({
        ...s,
        projects: [],
        hidden: undefined,
        aliases: undefined,
        taskAliases: undefined,
        hiddenTasks: undefined,
        tasks: s.tasks.filter((t) => t.agent === 'claude'),
      })
    },
  }
}
const host: Host = {
  stop: shutdown,
  locked: () => connecting || login.busy || cleaning,
  account: (p) => login.command(p, accounts, connecting || cleaning || !!host.board?.busy(), rpc),
  memory: () => cleanup(false),
  snapshot() {
    const extra = { connecting, accounts, scope, memory, login: login.state }
    if (host.board) return { ...host.board.snapshot(), ...extra }
    return {
      ...extra,
      connected: false,
      error,
      synced: 0,
      tasks: [],
      projects: [],
      home: root,
      models: [],
      settings: defaults,
      now: Date.now(),
    }
  },
  async reconnect() {
    if (connecting || cleaning || host.board?.busy()) return
    connecting = true
    error = ''
    const old = rpc
    rpc = undefined
    host.board = undefined
    accounts = emptyAccounts()
    scope = ''
    codexKey = ''
    old?.close()
    notify()
    const next = new Codex()
    const evaluator = new Evaluator()
    const claude = claudeAccount()
    let key = ''
    try {
      try {
        await next.open()
        rpc = next
        const { account, userId, requiresOpenaiAuth } = await next.call('account/read', {
          refreshToken: false,
        })
        const signedIn = !!account || !requiresOpenaiAuth
        accounts.codex = {
          installed: true,
          signedIn,
          label: account?.email || (signedIn ? 'Codex' : '로그인 필요'),
          description: [account?.type, account?.planType, account?.workspaceName].filter(Boolean).join(' · '),
        }
        if (signedIn) key = codexKey = identity({ userId, account })
      } catch {
        accounts.codex = { installed: false, signedIn: false, label: 'CLI 연결 실패' }
      }
      accounts.claude = await claude
      const claudeKey = accounts.claude.signedIn ? accounts.claude.label : undefined
      const codex = accounts.codex.signedIn
      next.onEvent = (method, p) => {
        if (rpc !== next) return
        login.event(method, p)
        if (method === 'account/updated' && !login.busy && !connecting && !cleaning && !host.board?.busy()) {
          void host.reconnect()
          return
        }
        if (!evaluator.event(method, p)) host.board?.event(method, p)
      }
      next.onRequest = (id, method, p) => {
        if (rpc === next && host.board) host.board.request(id, method, p)
        else next.fail(id)
      }
      next.onClose = (reason) => {
        evaluator.close()
        if (rpc === next) {
          rpc = undefined
          accounts.codex.signedIn = false
          host.board?.disconnect(reason)
        }
      }
      if (!codex && !claudeKey) {
        error =
          accounts.codex.installed || accounts.claude.installed
            ? '계정 및 에이전트에서 Codex 또는 Claude Code에 로그인하세요.'
            : '이 PC에서 에이전트를 찾지 못했습니다. 계정 연결에서 Codex 또는 Claude Code 설치 방법을 확인하세요.'
        return
      }
      if (!key) key = 'claude-only-' + claudeKey
      scope = createHash('sha256')
        .update(JSON.stringify([key, claudeKey]))
        .digest('hex')
        .slice(0, 20)
      const board = new Board(next, accountStore(key, claudeKey), skill, {
        codex,
        claude: !!claudeKey,
        claudeSessions,
        windowsCodex,
        inspect: (choice, cwd, prompt, signal, schema) =>
          choice.agent === 'claude'
            ? runClaude(cwd, choice, prompt, signal)
            : evaluator.run(next, cwd, choice, prompt, signal, schema),
      })
      board.notify = notify
      await board.connect()
      memory = sample(board.snapshot().settings.memoryLimit!, memory)
      board.pressureChanged(memory.pressure)
      host.board = board
      lastSync = Date.now()
      console.log(
        `Maestro ready · ${board.snapshot().tasks.length} sessions · ${board.snapshot().models.length} models`
      )
    } catch (e) {
      error = e instanceof Error ? e.message : '연결 실패'
      console.warn(error)
    } finally {
      connecting = false
      notify()
    }
  },
}
const { server, notify, hasClients } = dashboard(host, dist)
server.listen(port, '127.0.0.1', () => {
  const url = ready(server, () => !!host.board?.busy(), shutdown)
  console.log('Maestro · ' + url)
  void host.reconnect()
})

async function cleanup(auto: boolean) {
  const board = host.board
  check(board && !connecting && !login.busy && !cleaning, '다른 작업이 끝난 후 다시 시도하세요.')
  lastClean = Date.now()
  board.trim()
  let result = '실시간 기록 캐시 정리 완료'
  if (rpc?.pid && !board.active && !rpc.pending && accounts.codex.signedIn) {
    cleaning = true
    board.maintenance(true)
    try {
      await rpc.recycle()
      const resultAccount = await rpc.call('account/read', { refreshToken: false })
      check(
        (resultAccount.account || !resultAccount.requiresOpenaiAuth) && identity(resultAccount) === codexKey,
        '계정이 바뀌었습니다. 연결을 다시 확인하세요.'
      )
      memory.bridge = 0
      result = '유휴 Codex 연결 재시작 및 캐시 정리 완료'
    } catch (e) {
      const failed = rpc
      rpc = undefined
      failed?.close()
      accounts.codex.signedIn = false
      board.disconnect('메모리 정리 후 재연결이 필요합니다.')
      throw e
    } finally {
      cleaning = false
      board.maintenance(false)
    }
  } else if (board.active) result += ' · 실행 중인 업무는 유지'
  memory.last = new Date().toLocaleTimeString('ko-KR') + ' · ' + (auto ? '자동 ' : '') + result
  notify()
  return { message: result }
}
let measuring = false,
  measured = 0
setInterval(() => {
  const board = host.board
  const settings = board?.configuration || defaults
  const now = Date.now()
  if (!host.locked?.() && board && hasClients() && now - lastSync >= (settings.syncSeconds || 4) * 1000) {
    lastSync = now
    void board.sync()
  }
  if (now - memory.sampled < 4900) return
  memory = sample(settings.memoryLimit || 88, memory)
  board?.pressureChanged(memory.pressure)
  if (!measuring && rpc?.pid && now - measured >= 14000) {
    const pid = rpc.pid
    measuring = true
    measured = now
    void rss(pid)
      .then((size) => {
        if (rpc?.pid === pid) memory.bridge = size
      })
      .finally(() => {
        measuring = false
      })
  }
  if (memory.pressure && settings.autoMemory && board && !host.locked?.() && now - lastClean > 90000) {
    void cleanup(true).catch(() => {})
  }
  notify()
}, 1000).unref()
function shutdown() {
  login.shutdown()
  rpc?.close()
  server.close()
  process.exit(0)
}
for (const event of ['SIGINT', 'SIGTERM']) process.once(event, shutdown)
