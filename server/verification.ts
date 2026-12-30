import { stripVTControlCharacters } from 'node:util'
import { resolve } from 'node:path'
import type { Payload } from './codex.ts'
import type { Message, Verification } from '../src/types.ts'
import type { CommandEvidence, ReviewEvidence } from '../src/review-evidence.ts'
import { ChangeLog } from './change-log.ts'
import { gitObservation, verifyOperation } from './git-observations.ts'
import { pullVerdict } from './git-worktree.ts'
import { queryLabel } from './approval-scope.ts'
import { check } from './policy.ts'

import { commandLabel, commandSignals } from './run-observations.ts'
export { commandLabel }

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
  return result.slice(-10).filter((value, i, all) => i === all.lastIndexOf(value))
}

function group(c: CommandEvidence) {
  if (c.command === '파일·폴더 조회' || c.command === '로컬 Git 조회') return 'read'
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
  if (c.sslVerify) return 'ssl-' + c.sslVerify.action
  if (c.ignored) return 'ignore'
  if (c.restartWaiting) return 'restart'
  if (c.pushMain) return 'push'
  if (c.vite) return 'build'
  if (c.counts.length || /\b(test|pytest|jest|vitest|playwright)\b/i.test(c.command)) return 'tests'
  if (c.noEmit) return 'tsc'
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
  private approvalItems = new WeakMap<ReviewEvidence['approvals'][number], string>()
  private filtered = 0
  private trimmedChecks = 0
  private trimmedApprovals = 0
  private agent: ReviewEvidence['agent']
  constructor(root = process.cwd(), agent?: ReviewEvidence['agent']) {
    this.agent = agent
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
      if (!gitObservation(item.command, '', false) && !commandLabel(item.command.slice(0, 16000))) return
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
  approval(entry: ReviewEvidence['approvals'][number], itemId?: string) {
    if (itemId) this.approvalItems.set(entry, itemId)
    this.approvals.push(entry)
    if (this.approvals.length > 24) {
      this.trimmedApprovals++
      this.partial = true
      const expendable = this.approvals.findIndex((a) => a.result === 'delegated')
      this.approvals.splice(Math.max(0, expendable), 1)
    }
  }
  add(item: Payload, message: Message) {
    const step = ++this.step
    for (const entry of this.approvals) {
      if (item.id && this.approvalItems.get(entry) === item.id && !entry.step) entry.step = step
    }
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
      const incomplete = !inScope || truncated || raw.length > 16000
      if (incomplete) this.partial = true
      const recognized = observation?.command || commandLabel(raw.slice(0, 16000))
      const command = recognized || (inScope ? queryLabel(raw) : undefined)
      label = command || '명령'
      if (!command) this.filtered++
      if (command) {
        this.checks.push({
          step,
          command,
          outcome,
          counts: !incomplete && /test|jest|playwright/i.test(command) ? counts(output) : [],
          ...(incomplete
            ? { incomplete: true }
            : !observation && recognized
              ? commandSignals(raw, command, output, ok)
              : {}),
          ...observation,
        })
        // Keep the last observation of every kind even when later commands
        // would have pushed the only proof of an earlier step off the queue.
        if (this.checks.length > 24) {
          const i = this.checks.findIndex((c, n) =>
            this.checks.some((later, k) => k > n && group(later) === group(c))
          )
          this.checks.splice(i < 0 ? 0 : i, 1)
          this.trimmedChecks++
          this.partial = true
        }
      }
    }
    this.recent.push([step, message.role, label, outcome].join(' '))
    if (this.recent.length > 100) {
      this.recent.shift()
      this.partial = true
    }
    return step
  }
  snapshot(diff = '', answer = ''): ReviewEvidence & { recent: string } {
    const changes = this.log.finish(diff, answer)
    const recent = this.recent.join('\n')
    return {
      recent: recent.slice(-6500),
      agent: this.agent,
      coverage: {
        steps: this.step,
        filteredCommands: this.filtered,
        trimmedChecks: this.trimmedChecks,
        trimmedApprovals: this.trimmedApprovals,
        filteredFiles: this.log.partial,
      },
      checks: [...this.checks],
      changes,
      approvals: [...this.approvals],
      partial: this.partial || !!this.filtered || this.log.partial || recent.length > 6500,
    }
  }
}

export function verificationFor(
  raw: unknown,
  before: boolean,
  plan: Verification[],
  checks: CommandEvidence[] = [],
  expandedScope = false
): Verification[] {
  const input = !before && raw == null ? [] : raw
  check(Array.isArray(input) && input.length <= 12, '필수 검증 목록을 확인할 수 없습니다.')
  const rows: Verification[] = []
  const key = (s: string) => s.replace(/\s+/g, ' ').trim()
  // Omitted and inconclusive checks use the same resolution path, including local Git evidence.
  const candidates = input.slice()
  if (!before) {
    for (const required of plan) {
      if (
        !input.some(
          (row) => typeof row?.criterion === 'string' && key(row.criterion) === key(required.criterion)
        )
      )
        candidates.push({ ...required, state: 'unverified', evidence: '' })
    }
    if (!candidates.length)
      candidates.push({ criterion: '요청한 핵심 결과', state: 'unverified', evidence: '' })
  }
  for (const row of candidates) {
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
    const required = plan.find((r) => key(r.criterion) === key(criterion))
    if (!before && plan.length && !required && !expandedScope) continue
    check(!rows.some((r) => key(r.criterion) === key(criterion)), '필수 검증 항목이 중복되었습니다.')
    const evidence = row.evidence.trim().slice(0, 800)
    const proof = required?.proof || row.proof || 'general'
    check(['general', 'pull', 'merge', 'release', 'ci'].includes(proof), '알 수 없는 검증 근거 유형입니다.')
    const target = typeof row.target === 'string' ? row.target.trim().slice(0, 60) : ''
    const details = proof === 'general' ? {} : { proof, target: required?.target || target }
    if (before) rows.push({ criterion, state: 'planned', evidence: '', ...details })
    else if (row.state === 'failed' || row.state === 'missing')
      rows.push({
        criterion,
        state: row.state,
        evidence: evidence || '검토자가 세부 내용을 남기지 않았습니다.',
        ...details,
      })
    else if (proof === 'pull') rows.push({ criterion, ...details, ...pullVerdict(checks, details.target) })
    else if (proof !== 'general') {
      const observed = verifyOperation(proof, required?.target || target, checks)
      const reason =
        proof === 'merge'
          ? '병합 커밋의 부모와 원격 main 이력 포함'
          : proof === 'release'
            ? '해당 버전의 정식 릴리스 게시'
            : '해당 GitHub Actions 실행 성공'
      rows.push(
        observed
          ? {
              criterion,
              state: 'passed',
              evidence: [observed, row.state === 'passed' && evidence].filter(Boolean).join(' · '),
              ...details,
            }
          : {
              criterion,
              state: 'unverified',
              evidence: reason + ' 여부를 현재 검토 요약에서 확인할 수 없습니다.',
              ...details,
            }
      )
    } else if (row.state === 'passed' && evidence) rows.push({ criterion, state: 'passed', evidence })
    else
      rows.push({
        criterion,
        state: 'unverified',
        evidence:
          (row.state === 'unverified' && evidence) || '요청한 결과의 완료 여부를 확인하지 못했습니다.',
      })
  }
  return rows
}
