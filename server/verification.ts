import { stripVTControlCharacters } from 'node:util'
import { resolve } from 'node:path'
import type { Payload } from './codex.ts'
import type { Message, Verification } from '../src/types.ts'
import type { CommandEvidence, ReviewEvidence } from '../src/review-evidence.ts'
import { ChangeLog } from './change-log.ts'
import { gitObservation, verifyOperation } from './git-observations.ts'
import { pullVerdict } from './git-worktree.ts'
import { check } from './policy.ts'

// Only keep a bounded set of structured signals for a run. Raw stdout and
// command arguments may include credentials, local documents or pasted prompts.
const tools = [
  /\b(?:npm|pnpm|yarn)(?:\.cmd)?\s+(?:run\s+)?(?:test|check|build|lint|typecheck)\b/i,
  /\bnode(?:\.exe)?\s+--test\b/i,
  /\b(?:tsc|pytest|vitest|jest|playwright|vite build|dotnet test|cargo test|go test)\b/i,
  /\bgit(?:\.exe)?\s+(?:diff --check|status|ls-remote|rev-parse|rev-list|pull|push|merge|commit|tag|fetch|diff)\b/i,
  /\bgh(?:\.exe)?\s+(?:release (?:view|create)|run view|pr merge)\b/i,
  /\b(?:build|verify)\.ps1\b/i,
]
export function commandLabel(command: string) {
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
  return [...labels].join(', ').slice(0, 110)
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

function group(c: CommandEvidence) {
  if (/^git(?:\.exe)? pull\b/i.test(c.command)) return 'pull'
  if (c.update) return 'merge-result'
  if (c.status) return 'worktree'
  if (c.localRefs) return 'local-refs'
  if (c.range) return 'range'
  if (c.command === 'git merge-base') return 'history'
  if (c.commit || c.command === 'Git commit') return 'commit'
  if (c.release || c.command === 'GitHub release') return 'release'
  if (c.ci || c.command === 'GitHub Actions') return 'ci'
  if (c.remoteRefs || c.command === 'git ls-remote') return c.query === 'tags' ? 'tags' : 'refs'
  if (c.counts.length || /\b(test|pytest|jest|vitest|playwright)\b/i.test(c.command)) return 'tests'
  if (/build/i.test(c.command)) return 'build'
  if (/push|merge/i.test(c.command)) return 'publish'
  return 'other'
}

export class RunEvidence {
  private recent: string[] = []
  private checks: CommandEvidence[] = []
  private streams = new Map<string, { command: string; output: string; truncated: boolean }>()
  private approvals: ReviewEvidence['approvals'] = []
  private log: ChangeLog
  private root: string
  private step = 0
  private partial = false
  constructor(root = process.cwd()) {
    this.root = resolve(root)
    this.log = new ChangeLog(root)
  }
  // Some clients only stream the output. The aggregate, when present,
  // is authoritative. Never concatenate both or persist the stream.
  appendOutput(item: Payload | undefined, delta: unknown) {
    if (item?.type !== 'commandExecution' || typeof item.command !== 'string' || typeof delta !== 'string')
      return
    let stream = this.streams.get(item.id)
    if (!stream) {
      if (
        !gitObservation(item.command, '', false) &&
        !/test|jest|playwright/i.test(commandLabel(item.command.slice(0, 16000)))
      )
        return
      if (this.streams.size >= 4) {
        this.partial = true
        return
      }
      stream = { command: item.command, output: '', truncated: false }
      this.streams.set(item.id, stream)
    }
    if (stream.output.length + delta.length > 128000) stream.truncated = true
    stream.output = (stream.output + delta).slice(-128000)
  }
  approval(entry: ReviewEvidence['approvals'][number]) {
    this.approvals.push(entry)
    if (this.approvals.length > 24) {
      this.partial = true
      const expendable = this.approvals.findIndex((a) => a.result === 'delegated')
      this.approvals.splice(Math.max(0, expendable), 1)
    }
  }
  add(item: Payload, message: Message) {
    const step = ++this.step
    if (item.type === 'fileChange') this.log.observe(item, step)
    const outcome = [
      ['completed', 'failed', 'declined', 'cancelled'].includes(item.status) ? item.status : '',
      Number.isInteger(item.exitCode) ? 'exit ' + item.exitCode : '',
    ]
      .filter(Boolean)
      .join(' ')
    let label = message.role === 'change' ? '파일 변경' : '도구'
    if (item.type === 'commandExecution') {
      const raw = typeof item.command === 'string' ? item.command : ''
      const stream = this.streams.get(item.id)
      this.streams.delete(item.id)
      const aggregate = typeof item.aggregatedOutput === 'string' ? item.aggregatedOutput : ''
      const fallback = !aggregate && stream?.command === raw ? stream : undefined
      const output = aggregate || fallback?.output || ''
      const ok = item.exitCode === 0 && (!item.status || item.status === 'completed')
      const inScope = !item.cwd || (typeof item.cwd === 'string' && resolve(item.cwd) === this.root)
      const truncated = !!(fallback?.truncated || item.outputTruncated || output.length > 128000)
      const observation = inScope
        ? gitObservation(raw, output, ok && !truncated, item.exitCode, truncated)
        : undefined
      if (!inScope || truncated) this.partial = true
      const command = observation?.command || commandLabel(raw.slice(0, 16000))
      label = command || '명령'
      if (command) {
        this.checks.push({
          step,
          command,
          outcome,
          counts: inScope && /test|jest|playwright/i.test(command) ? counts(output) : [],
          ...observation,
        })
        // Keep the last observation of every kind even when later commands
        // would have pushed the only proof of an earlier step off the queue.
        if (this.checks.length > 24) {
          const i = this.checks.findIndex((c, n) =>
            this.checks.some((later, k) => k > n && group(later) === group(c))
          )
          this.checks.splice(i, 1)
          this.partial = true
        }
      }
    }
    this.recent.push([step, message.role, label, outcome].join(' '))
    if (this.recent.length > 100) {
      this.recent.shift()
      this.partial = true
    }
  }
  snapshot(diff = '', answer = '') {
    const changes = this.log.finish(diff, answer)
    const recent = this.recent.join('\n')
    return {
      recent: recent.slice(-6500),
      checks: [...this.checks],
      changes,
      approvals: [...this.approvals],
      partial: this.partial || this.log.partial || recent.length > 6500,
    }
  }
}

export function verificationFor(
  raw: unknown,
  before: boolean,
  plan: Verification[],
  checks: CommandEvidence[] = []
): Verification[] {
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
    const required = plan.find((r) => key(r.criterion) === key(criterion))
    const proof = required?.proof || row.proof || 'general'
    check(['general', 'pull', 'merge', 'release', 'ci'].includes(proof), '알 수 없는 검증 근거 유형입니다.')
    const target = typeof row.target === 'string' ? row.target.trim().slice(0, 60) : ''
    const details = proof === 'general' ? {} : { proof, target: required?.target || target }
    if (before) rows.push({ criterion, state: 'planned', evidence: '', ...details })
    else if (proof === 'pull' && (row.state === 'passed' || row.state === 'unverified'))
      rows.push({ criterion, ...details, ...pullVerdict(checks, details.target) })
    else if (!evidence || row.state === 'planned')
      rows.push({ criterion, state: 'unverified', evidence: '판정에 필요한 확인 결과가 없습니다.' })
    else if (proof !== 'general' && row.state === 'passed') {
      const observed = verifyOperation(proof, required?.target || target, checks)
      const reason =
        proof === 'merge'
          ? '병합 커밋의 부모와 원격 main 이력 포함'
          : proof === 'release'
            ? '해당 버전의 정식 릴리스 게시'
            : '해당 GitHub Actions 실행 성공'
      rows.push(
        observed
          ? { criterion, state: 'passed', evidence: observed + ' · ' + evidence, ...details }
          : {
              criterion,
              state: 'unverified',
              evidence: reason + ' 여부를 이번 실행 기록에서 확인할 수 없습니다.',
              ...details,
            }
      )
    } else rows.push({ criterion, state: row.state, evidence, ...details })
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
