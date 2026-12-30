import { stripVTControlCharacters } from 'node:util'
import { gitDetails, type CommandEvidence } from '../src/review-evidence.ts'
import type { Verification } from '../src/types.ts'

// The command field is reconstructed from a narrow Git grammar. No URLs,
// arbitrary remote names, paths, commit messages, stderr or shell text.
const updateCommand =
  /^git (?:pull|merge)(?: --(?:ff-only|ff|no-ff|no-rebase|rebase|no-tags|no-edit|autostash|no-autostash|prune))*(?: (?:origin(?: (?:main|refs\/heads\/main(?::refs\/heads\/main)?))?|origin\/main|main|release\/\d+\.\d+\.\d+))?$/
const statusCommand =
  /^git status(?: (?:--short|--branch|-s|-b|-sb|-bs|--porcelain(?:=v1)?|--untracked-files=all))*$/
const refsCommand = /^git rev-parse((?: (?:HEAD|main|origin\/main|FETCH_HEAD|release\/\d+\.\d+\.\d+)){1,6})$/
const countCommand =
  /^git rev-list --count ((?:[0-9a-f]{7,40}|HEAD|main|origin\/main)\.\.(?:HEAD|main|origin\/main|[0-9a-f]{7,40}))$/
const hash = /^[0-9a-f]{40}$/
const conflict =
  /^(?:CONFLICT\b|Automatic merge failed\b|Applying autostash resulted in conflicts\b|error: (?:could not apply\b|[^\n]*unmerged files))/m
const safeBranch = /^(?:main|master|release\/\d{1,5}\.\d{1,5}\.\d{1,5})$/

function updateResult(text: string, ok: boolean, exitCode?: number): NonNullable<CommandEvidence['update']> {
  if (conflict.test(text)) return { result: 'conflict' }
  if (!ok) return { result: exitCode != null && exitCode !== 0 ? 'failed' : 'unknown' }
  const range = /^Updating ([0-9a-f]{7,40})\.\.([0-9a-f]{7,40})$/m.exec(text)
  const files = /^\s*(\d{1,8}) files? changed(?:,|$)/m.exec(text)
  const summary = files ? { filesChanged: Number(files[1]) } : {}
  if (/^Fast-forward$/m.test(text) && range)
    return { result: 'fast-forward', from: range[1], to: range[2], ...summary }
  if (/^Already up[- ]to[- ]date\.?$/im.test(text)) return { result: 'up-to-date' }
  if (/^Merge made by the '[\w-]+' strategy\.$/m.test(text)) return { result: 'merged', ...summary }
  if (/^Successfully rebased and updated refs\/heads\//m.test(text)) return { result: 'rebased' }
  return { result: 'unknown' }
}

// Keep the XY codes from porcelain v1, never filenames. An empty/missing
// stdout without a branch header is not sufficient to assert a clean tree.
function statusResult(lines: string[], short: boolean): NonNullable<CommandEvidence['status']> {
  const branchName = /^(?:## |On branch )([^\s]+?)(?:\.\.\.|\s|$)/.exec(lines[0] || '')?.[1]
  const branch = branchName && safeBranch.test(branchName) ? branchName : undefined
  if (!short) {
    if (lines.some((l) => /^(?:Unmerged paths:|You have unmerged paths\.)/.test(l)))
      return { branch, state: 'conflict' }
    if (lines.includes('nothing to commit, working tree clean'))
      return { branch, state: 'clean', conflicts: 0 }
    if (
      lines.some((l) =>
        /^(?:Changes to be committed|Changes not staged for commit|Untracked files):$/.test(l)
      )
    )
      return { branch, state: 'changes', conflicts: 0 }
    return { branch, state: 'unknown' }
  }
  const codes: Record<string, number> = {}
  let conflicts = 0
  const header = lines[0]?.startsWith('## ')
  if (header) lines.shift()
  if (!header && !lines.length) return { state: 'unknown' }
  for (const line of lines) {
    if (!/^(?:\?\?|[ MADRCUT][ MADRCUT]) .+/.test(line) || line.startsWith('  ')) return { state: 'unknown' }
    const xy = line.slice(0, 2)
    codes[xy] = (codes[xy] || 0) + 1
    if (xy.includes('U') || xy === 'DD' || xy === 'AA') conflicts++
  }
  return { branch, codes, conflicts, state: conflicts ? 'conflict' : lines.length ? 'changes' : 'clean' }
}

// Older clients often emitted status + rev-parse + other Git reads in
// one PowerShell invocation. Only consume the unambiguous prefix ending
// at the fixed number of SHA lines. Never export arbitrary trailing text.
function isRead(cmd: string) {
  return (
    countCommand.test(cmd) ||
    cmd === 'git ls-files --unmerged' ||
    /^git hash-object --(?: [\w./-]+)+$/.test(cmd) ||
    /^git diff(?: (?:--stat|--shortstat|--exit-code|--cached|HEAD|[0-9a-f]{7,40}))*$/.test(cmd)
  )
}
export function worktreeObservation(
  input: string,
  output: string,
  ok: boolean,
  exitCode?: number,
  truncated = false
): Partial<CommandEvidence> | undefined {
  const parts = input.split(/\r?\n/).map((s) =>
    s
      .trim()
      .replace(/^git\.exe /, 'git ')
      .replace(/[ \t]+/g, ' ')
  )
  const command = parts[0]
  if (!command.startsWith('git ') || command.length > 240) return
  const complete = !truncated && output.length <= 128000
  const text = complete ? stripVTControlCharacters(output).replace(/\r\n/g, '\n').trimEnd() : ''
  if (parts.length === 1 && updateCommand.test(command)) {
    return { command, update: complete ? updateResult(text, ok, exitCode) : { result: 'unknown' } }
  }
  const status = statusCommand.test(command)
  const combined = parts.length > 1
  const refCmd = parts[status ? 1 : 0] || ''
  const refs = refsCommand.exec(refCmd)?.[1].trim().split(' ')
  if (combined && (!status || !refs || !parts.slice(2).every(isRead))) return
  const countCmd = parts[status ? 2 : 0] || ''
  const range = countCommand.exec(countCmd)?.[1]
  if (!status && !refs && !range) return
  const result: Partial<CommandEvidence> = { command }
  if (status) result.status = { state: 'unknown' }
  if (combined) result.combined = true
  if (!ok || !complete || !text) return result
  const lines = text.split('\n')
  if (refs) {
    const start = combined ? lines.findIndex((l) => hash.test(l)) : 0
    if (start < 0 || (!combined && refs.length !== lines.length)) return result
    const values = lines.splice(start, refs.length)
    if (values.length !== refs.length || !values.every((v) => hash.test(v))) return result
    result.localRefs = Object.fromEntries(refs.map((name, i) => [name, values[i]]))
    if (combined) result.command += ' + ' + refCmd
    const tail = lines.splice(start)
    if (range && /^\d{1,9}$/.test(tail[0])) {
      result.range = { revisions: range, commits: Number(tail[0]) }
      result.command += ' + ' + countCmd
    }
  } else if (range && /^\d{1,9}$/.test(text)) result.range = { revisions: range, commits: Number(text) }
  if (status) result.status = statusResult(lines, /(?:--short|--porcelain|-s|-bs)/.test(command))
  return result
}

// Only attest to the pull and the subsequent conflict check. A fast-forward
// is not a new merge commit or proof of the current remote branch's SHA.
export function pullVerdict(
  checks: CommandEvidence[],
  target = ''
): Pick<Verification, 'state' | 'evidence'> {
  const missing = (evidence: string) => ({ state: 'unverified' as const, evidence })
  const pull = checks.findLast((c) => /^git(?:\.exe)? pull\b/.test(c.command))
  if (!pull?.update) return missing('검토 요약에서 단독 git pull의 결과를 확인할 수 없습니다.')
  const prefix = '#' + pull.step + ' ' + pull.command + ' · ' + gitDetails(pull)
  if (
    target &&
    (target !== 'main' || !/ origin (?:main|refs\/heads\/main(?::refs\/heads\/main)?)$/.test(pull.command))
  )
    return missing(prefix + ' · 요청한 원격 브랜치를 특정할 수 없습니다.')
  if (pull.update.result === 'conflict' || pull.update.result === 'failed')
    return { state: 'failed', evidence: prefix }
  if (pull.update.result === 'unknown') return missing(prefix + ' · Git의 갱신 결과가 필요합니다.')
  const status = checks.findLast((c) => /^git(?:\.exe)? status\b/.test(c.command))
  if (!status?.status || status.step <= pull.step || status.status.state === 'unknown')
    return missing(prefix + ' · pull 이후 git status --short --branch 결과가 필요합니다.')
  const evidence = prefix + ' · #' + status.step + ' ' + status.command + ' · ' + gitDetails(status)
  if (status.status.state === 'conflict') return { state: 'failed', evidence }
  return { state: 'passed', evidence }
}
