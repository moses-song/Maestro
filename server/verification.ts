import { stripVTControlCharacters } from 'node:util'
import type { Payload } from './codex.ts'
import type { Message, Verification } from '../src/types.ts'
import { check } from './policy.ts'

// Only keep a bounded set of structured signals for a run. Raw stdout and
// command arguments may include credentials, local documents or pasted prompts.
const tools = [
  /\b(?:npm|pnpm|yarn)(?:\.cmd)?\s+(?:run\s+)?(?:test|check|build|lint|typecheck)\b/i,
  /\bnode(?:\.exe)?\s+--test\b/i,
  /\b(?:tsc|pytest|vitest|jest|playwright|vite build|dotnet test|cargo test|go test)\b/i,
  /\bgit(?:\.exe)?\s+(?:diff --check|status|ls-remote|rev-parse|push|merge|commit|tag|fetch|diff)\b/i,
  /\b(?:build|verify)\.ps1\b/i,
]
function commandLabel(command: string) {
  // Look at invocations, not a test name mentioned in a quoted argument.
  const invocations = command.split(/(?:\r?\n|;|&&|\|\||\s-Command\s+)/i)
  const labels = new Set<string>()
  for (const part of invocations) {
    const invocation = part.trimStart().replace(/^["']?(?:\$\w+\s*=\s*)?/, '')
    for (const tool of tools) {
      const match = tool.exec(invocation)
      if (
        match &&
        (match.index === 0 ||
          /^(?:&\s+)?(?:node\s+|\.?[\\/])[\w.\\/-]*[\\/]$/i.test(invocation.slice(0, match.index)))
      )
        labels.add(match[0].replace(/\s+/g, ' '))
    }
    if (labels.size >= 6) break
  }
  return [...labels].join(', ')
}
function remoteRefs(output: string) {
  const refs: string[] = []
  for (const line of output.slice(-16000).split(/\r?\n/)) {
    const ref = /^([0-9a-f]{40})\s+refs\/(heads\/main|tags\/v\d+\.\d+\.\d+)$/.exec(line)
    if (ref) refs.push(ref[2] + ' ' + ref[1].slice(0, 12))
  }
  return refs.slice(-6)
}
function counts(output: string) {
  const result: string[] = []
  for (const line of stripVTControlCharacters(output.slice(-16000)).split(/\r?\n/)) {
    const match = /^(?:ℹ|#)?\s*(tests|suites|pass|fail|cancelled|skipped|todo)\s+(\d{1,8})$/i.exec(
      line.trim()
    )
    if (match) result.push(match[1] + ' ' + match[2])
    else if (/^(?:tests?|test files|test suites|=+|\d+\s+(?:passed|failed))\b/i.test(line.trim())) {
      for (const part of line.matchAll(/\b\d{1,8}\s+(?:passed|failed|skipped|errors?|pending)\b/gi))
        result.push(part[0])
    }
  }
  return result.slice(-10)
}

export class RunEvidence {
  private recent: string[] = []
  private checks: {
    step: number
    command: string
    outcome: string
    counts: string[]
    remoteRefs?: string[]
  }[] = []
  private step = 0
  add(item: Payload, message: Message) {
    const step = ++this.step
    const command =
      item.type === 'commandExecution' ? commandLabel(String(item.command || '').slice(0, 16000)) : ''
    const label = item.type === 'commandExecution' ? command || '명령' : message.text.slice(0, 400)
    const outcome = [
      ['completed', 'failed', 'declined', 'cancelled'].includes(item.status) ? item.status : '',
      Number.isInteger(item.exitCode) ? 'exit ' + item.exitCode : '',
    ]
      .filter(Boolean)
      .join(' ')
    if (command) {
      const output = typeof item.aggregatedOutput === 'string' ? item.aggregatedOutput : ''
      this.checks.push({
        step,
        command,
        outcome,
        counts: /test|jest|pytest|vitest|playwright/i.test(command) ? counts(output) : [],
        ...(/ls-remote/i.test(command) ? { remoteRefs: remoteRefs(output) } : {}),
      })
      if (this.checks.length > 24) this.checks.shift()
    }
    this.recent.push([step, message.role, label, outcome].join(' '))
    if (this.recent.length > 100) this.recent.shift()
  }
  snapshot() {
    return { recent: this.recent.join('\n').slice(-6500), checks: this.checks }
  }
}

export function verificationFor(raw: unknown, before: boolean, plan: Verification[]): Verification[] {
  check(Array.isArray(raw) && raw.length <= 12, '필수 검증 목록을 확인할 수 없습니다.')
  const rows: Verification[] = []
  const key = (s: string) => s.replace(/\s+/g, ' ').trim()
  for (const row of raw) {
    check(
      row &&
        typeof row.criterion === 'string' &&
        row.criterion.trim() &&
        row.criterion.length <= 400 &&
        ['planned', 'passed', 'failed', 'missing', 'unverified'].includes(row.state) &&
        typeof row.evidence === 'string',
      '필수 검증 항목이 불완전합니다.'
    )
    const criterion = row.criterion.trim()
    check(!rows.some((r) => key(r.criterion) === key(criterion)), '필수 검증 항목이 중복되었습니다.')
    const evidence = row.evidence.trim().slice(0, 800)
    if (before) rows.push({ criterion, state: 'planned', evidence: '' })
    else if (!evidence || row.state === 'planned')
      rows.push({ criterion, state: 'unverified', evidence: '판정에 필요한 확인 결과가 없습니다.' })
    else rows.push({ criterion, state: row.state, evidence })
  }
  if (!before) {
    for (const { criterion } of plan) {
      if (!rows.some((r) => key(r.criterion) === key(criterion)))
        rows.push({ criterion, state: 'unverified', evidence: '실행 전 정한 항목의 확인 결과가 없습니다.' })
    }
    if (!rows.length)
      rows.push({
        criterion: '요청한 결과 확인',
        state: 'unverified',
        evidence: '검토자가 확인 내역을 남기지 않았습니다.',
      })
  }
  return rows
}
