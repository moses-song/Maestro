import { lstatSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { ChangeEvidence } from '../src/review-evidence.ts'
import { answerRefs, projectFileState, projectPath } from './result-files.ts'
import type { Payload } from './codex.ts'

type Change = Omit<ChangeEvidence, 'file'>
const maxFiles = 48
export const sensitive =
  /(?:^|\/)(?:node_modules|appdata|maestro\/[^/]+\/work)(?:\/|$)|(?:^|[\/_. -])(?:password|credentials?|secrets?|tokens?|api[_.-]?key|id_rsa|id_ed25519|비밀번호|개인정보)(?:[\/_. -]|$)|\.(?:pem|pfx|key|p12|kdbx)$|@|(?:ghp_|github_pat_|sk-)[\w-]{12,}|\d{6}[- ][1-8]\d{6}|01[016789][- ]?\d{3,4}[- ]?\d{4}/i

function lineCounts(diff: unknown) {
  if (typeof diff !== 'string' || !diff || diff.length > 160000) return
  let plus = 0,
    minus = 0
  for (const line of diff.split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++ ')) plus++
    if (line.startsWith('-') && !line.startsWith('--- ')) minus++
  }
  return plus || minus ? '+' + plus + ' −' + minus : undefined
}

// Retain the latest observed operation for each path, independently of chat
// truncation. Only the final aggregate diff contributes additional paths.
export class ChangeLog {
  private files = new Map<string, Change>()
  // Diffs live only for the current request. They are not part of saved review evidence.
  readonly patches = new Map<string, string>()
  private patchSize = 0
  private patch(path: string, diff: unknown) {
    if (!this.files.has(path) || typeof diff !== 'string' || !/^[-+]/m.test(diff)) return
    this.patchSize -= this.patches.get(path)?.length || 0
    const part = diff.slice(0, Math.min(160000, 512000 - this.patchSize))
    this.patches.set(path, part)
    this.patchSize += part.length
  }
  partial = false
  private root: string
  constructor(root: string) {
    this.root = root
  }
  private path(raw: unknown) {
    // Root ignore metadata only. Do not open hidden paths in the file browser.
    if (raw === '.gitignore' || raw === join(this.root, '.gitignore')) return '.gitignore'
    const path = typeof raw === 'string' && projectPath(this.root, raw)
    if (!path || path.length > 180 || sensitive.test(path) || /[\x7f\u202a-\u202e\u2066-\u2069]/.test(path)) {
      this.partial = true
      return
    }
    return path
  }
  private state(path: string): ChangeEvidence['file'] {
    if (path !== '.gitignore') return projectFileState(this.root, path)
    try {
      const root = resolve(this.root)
      if (realpathSync.native(root) !== root) return 'unknown'
      const stat = lstatSync(join(root, path), { throwIfNoEntry: false })
      if (!stat) return 'absent'
      return stat.isFile() && stat.nlink === 1 ? 'present' : 'unknown'
    } catch {
      return 'unknown'
    }
  }
  private put(row: Change) {
    if (!this.files.has(row.path) && this.files.size >= maxFiles) {
      this.partial = true
      return
    }
    this.files.set(row.path, row)
  }
  observe(item: Payload, step: number) {
    if (item.status && item.status !== 'completed') return
    if (!Array.isArray(item.changes)) return
    for (const c of item.changes) {
      const dest = c?.kind?.movePath ?? c?.kind?.move_path
      const path = this.path(dest || c?.path)
      if (!path) continue
      const from = dest ? this.path(c.path) : undefined
      const op = c.kind?.type
      const kind = dest ? 'move' : op === 'add' || op === 'delete' || op === 'update' ? op : 'write'
      const previous = this.files.get(path)
      this.put({
        path,
        from: from ?? previous?.from,
        kind: previous?.kind === 'add' && kind === 'update' ? 'add' : kind,
        step,
        firstStep: previous?.firstStep ?? previous?.step,
        lines: lineCounts(c.diff),
      })
      if (!this.patches.has(path)) this.patch(path, c.diff)
    }
  }
  private aggregate(diff: string) {
    if (!diff) return
    if (diff.length >= 160000) this.partial = true
    for (const section of diff.slice(0, 160000).split(/^diff --git /m)) {
      const paths = /^--- ([^\r\n]+)\r?\n\+\+\+ ([^\r\n]+)\r?$/m.exec(section)
      if (!paths) continue
      const [, before, after] = paths
      if (
        !(before === '/dev/null' || before.startsWith('a/')) ||
        !(after === '/dev/null' || after.startsWith('b/'))
      )
        continue
      const path = this.path((after === '/dev/null' ? before : after).slice(2))
      if (!path) continue
      const known = this.files.get(path)
      const lines = lineCounts(section)
      if (known) {
        if (lines) known.lines = lines
      } else
        this.put({
          path,
          kind: after === '/dev/null' ? 'delete' : before === '/dev/null' ? 'add' : 'diff',
          lines,
        })
      this.patch(path, section)
    }
  }
  finish(diff: string, answer: string) {
    this.aggregate(diff)
    for (const ref of answerRefs(answer.slice(0, 24000))) {
      const path = this.path(ref)
      if (path && !this.files.has(path)) this.put({ path, kind: 'linked' })
    }
    return Array.from(this.files.values(), (row) => ({ ...row, file: this.state(row.path) }))
  }
}
