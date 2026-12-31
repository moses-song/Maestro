import { stripVTControlCharacters } from 'node:util'
import { resolve } from 'node:path'
import type { Payload } from './codex.ts'
import type { Message, RecheckFile, Verification } from '../src/types.ts'
import type { CommandEvidence, ReviewEvidence } from '../src/review-evidence.ts'
import { ChangeLog } from './change-log.ts'
import { gitObservation } from './git-observations.ts'
import { FileReviewSession, safeExcerpt, type Comparison, type FileReview } from './file-review.ts'
import { queryLabel } from './approval-scope.ts'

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
  private ranCommand = false
  private files?: FileReviewSession
  beginFiles(request: string) {
    this.files = new FileReviewSession(this.root, request)
  }
  captureFile(path: unknown) {
    this.files?.capture(path)
  }
  compareFiles(changes: ReviewEvidence['changes'], recheck?: RecheckFile[]): FileReview {
    const result = this.files?.compare(changes, this.log.patches, this.ranCommand, recheck) ?? {
      comparison: [],
    }
    this.files = undefined
    this.log.patches.clear()
    return result
  }
  private root: string
  private step = 0
  private partial = false
  private approvalItems = new WeakMap<ReviewEvidence['approvals'][number], string>()
  // Tie recovery to the exact pending object, independent of the bounded UI history.
  private approvedFiles = new WeakSet<Payload>()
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
  approval(entry: ReviewEvidence['approvals'][number], itemId?: string, item?: Payload) {
    if (itemId) this.approvalItems.set(entry, itemId)
    if (entry.kind === 'file' && item?.type === 'fileChange') {
      if (entry.result === 'accepted' || entry.result === 'delegated') this.approvedFiles.add(item)
      else this.approvedFiles.delete(item)
    }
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
      const query = inScope ? queryLabel(raw) : undefined
      if (ok && inScope && !query) this.ranCommand = true
      const truncated = !!(fallback?.truncated || item.outputTruncated || output.length > 128000)
      const observation = inScope
        ? gitObservation(raw, output, ok && !truncated, item.exitCode, truncated)
        : undefined
      const incomplete = !inScope || truncated || raw.length > 16000
      if (incomplete) this.partial = true
      const recognized = observation?.command || commandLabel(raw.slice(0, 16000))
      const command = recognized || query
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
  snapshot(
    diff = '',
    answer = '',
    pending?: ReadonlyMap<string, Payload>
  ): ReviewEvidence & { recent: string } {
    const changes = this.log.finish(diff, answer)
    if (pending && this.files) {
      for (const item of pending.values()) {
        if (!this.approvedFiles.has(item) || !Array.isArray(item.changes)) continue
        for (const change of item.changes) {
          if (
            ['add', 'update'].includes(change?.kind?.type) &&
            !change.kind.movePath &&
            !change.kind.move_path
          )
            this.files.recover(changes, change.path)
        }
      }
    }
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

export function verificationFor(raw: unknown, comparison: Comparison[]): Verification[] {
  if (!comparison.length) return []
  const rows = Array.isArray(raw) ? raw : []
  // Only Maestro can select verification targets. Unrelated or old proof rows
  // from a model must never add a new condition to this task.
  return comparison.map(({ path, after, note, kind, partial }): Verification => {
    const matches = rows.filter((row) => row?.path === path)
    const row = matches.length === 1 ? matches[0] : undefined
    const criterion = (kind === 'add' ? '생성' : '수정') + ' · ' + path
    const evidence = typeof row?.evidence === 'string' ? safeExcerpt(row.evidence.trim()).slice(0, 800) : ''
    const unknown = (reason: string): Verification => ({ criterion, state: 'unverified', evidence: reason })
    if (after === null) return unknown(note || '현재 파일 본문을 읽을 수 없습니다.')
    if (!matches.length) return unknown('검토 응답에 이 파일 경로와 일치하는 판정이 없습니다.')
    if (matches.length > 1) return unknown('검토 응답에 같은 파일의 판정이 여러 건 있습니다.')
    if (!['passed', 'failed', 'missing', 'unverified'].includes(row?.state))
      return unknown('검토 응답에 유효한 판정 상태가 없습니다.')
    if (!evidence) return unknown('검토 응답에서 이 파일의 판정 사유가 비어 있습니다.')
    if (row.state === 'unverified' && partial)
      return unknown(evidence + ' · ' + (note || '일부 내용만 전달됨'))
    return { criterion, state: row.state, evidence }
  })
}
