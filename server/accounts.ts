import type { Agent, BoardState, Accounts } from '../src/types.ts'
import type { Payload, Transport } from './codex.ts'
import { check } from './policy.ts'
import { claudeLogin, claudeLogout } from './claude.ts'

export function emptyAccounts(): Accounts {
  return {
    codex: { installed: false, signedIn: false, label: '연결 안 됨' },
    claude: { installed: false, signedIn: false, label: '연결 안 됨' },
  }
}
export function authLink(agent: Agent, value: string) {
  const u = new URL(value)
  const roots =
    agent === 'codex' ? ['openai.com', 'chatgpt.com'] : ['anthropic.com', 'claude.ai', 'claude.com']
  check(
    u.protocol === 'https:' &&
      !u.username &&
      !u.password &&
      !u.port &&
      roots.some((x) => u.hostname === x || u.hostname.endsWith('.' + x)),
    '공식 로그인 링크를 확인하지 못했습니다.'
  )
  return u.href
}
export class SignIn {
  state: BoardState['login']
  private loginId?: string
  private cancelClaude?: () => void
  private timeout?: NodeJS.Timeout
  private working = false
  private changed: () => void
  private refresh: () => Promise<void>
  constructor(changed: () => void, refresh: () => Promise<void>) {
    this.changed = changed
    this.refresh = refresh
  }
  get busy() {
    return this.working || !!(this.state && !this.state.error)
  }
  private clear() {
    clearTimeout(this.timeout)
    this.state = undefined
    this.loginId = undefined
    this.cancelClaude = undefined
  }
  private finish(agent: Agent, ok: boolean) {
    if (this.state?.agent !== agent || this.state.error) return
    this.clear()
    if (!ok) this.state = { agent, error: '로그인이 완료되지 않았습니다. 다시 시도하세요.' }
    this.changed()
    void this.refresh()
  }
  event(method: string, p: Payload) {
    if (method === 'account/login/completed' && p.loginId === this.loginId && this.loginId)
      this.finish('codex', p.success)
  }
  async command(p: Payload, accounts: Accounts, busy: boolean, rpc?: Transport) {
    if (p.action === 'refresh') {
      check(!this.busy && !busy, '다른 작업이 끝난 뒤 연결을 확인하세요.')
      this.clear()
      this.working = true
      try {
        await this.refresh()
      } finally {
        this.working = false
        this.changed()
      }
      return
    }
    const agent: Agent = p.agent
    check(agent === 'codex' || agent === 'claude', '잘못된 에이전트입니다.')
    check(!this.working, '계정 작업이 진행 중입니다.')
    if (p.action === 'cancel') {
      check(this.state?.agent === agent, '진행 중인 로그인이 없습니다.')
      const loginId = this.loginId,
        abort = this.cancelClaude
      this.clear()
      abort?.()
      if (loginId) await rpc?.call('account/login/cancel', { loginId }).catch(() => {})
      this.changed()
      return
    }
    check(!this.busy && !busy, '진행·대기 중인 업무나 계정 작업이 끝난 뒤 변경하세요.')
    check(accounts[agent].installed, '해당 CLI가 설치되어 있지 않습니다.')
    this.clear()
    this.working = true
    try {
      if (p.action === 'logout') {
        check(p.confirm === true, '로그아웃을 확인하세요.')
        if (agent === 'codex') {
          check(rpc, 'Codex 연결을 확인하세요.')
          await rpc.call('account/logout', {})
        } else await claudeLogout()
        await this.refresh()
      } else {
        check(p.action === 'login', '계정 요청을 확인하세요.')
        this.state = { agent }
        if (agent === 'codex') {
          check(rpc, 'Codex 연결을 확인하세요.')
          const res = await rpc.call('account/login/start', {
            type: 'chatgpt',
            useHostedLoginSuccessPage: true,
          })
          this.loginId = res.loginId
          this.state.url = authLink('codex', res.authUrl)
        } else {
          const current = this.state
          this.cancelClaude = claudeLogin(
            (url) => {
              if (this.state === current) {
                try {
                  current.url = authLink('claude', url)
                  this.changed()
                } catch {}
              }
            },
            (ok) => {
              if (this.state === current) this.finish('claude', ok)
            }
          )
        }
        this.timeout = setTimeout(() => {
          if (this.state?.agent === agent)
            void this.command({ agent, action: 'cancel' }, accounts, false, rpc).catch(() => {})
        }, 300000)
      }
    } catch (e) {
      this.clear()
      throw e
    } finally {
      this.working = false
      this.changed()
    }
  }
  shutdown() {
    this.cancelClaude?.()
    this.clear()
  }
}
