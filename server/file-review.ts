import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { extname, join, resolve } from 'node:path'
import type { ChangeEvidence } from '../src/review-evidence.ts'
import { recheckOption, type Prompt, type RecheckFile, type Task } from '../src/types.ts'
import { ordinaryContent } from './approval-scope.ts'
import { sensitive } from './change-log.ts'
import { answerRefs, projectFileState, projectPath, textTypes } from './result-files.ts'

export type Comparison = {
  path: string
  kind: 'add' | 'update'
  before: string | null
  after: string | null
  partial: boolean
  note?: string
}
export type FileReview = { projectContext?: string; comparison: Comparison[]; recheck?: RecheckFile[] }

const tableLimit = 48000
const limit = 512 * 1024
const excluded = /^(?:Maestro|dist|build|coverage|target|release|checkpoints|__pycache__)\//i
const protectedName =
  /(?:^|\/)(?:service-account[^/]*|.*\.env|.*\.log|.*\.min\.(?:js|css)|.*\.(?:pem|key|ckpt|pt|pth|safetensors))$/i
const masked = '[보호 내용 제외]'

// Project source is untrusted data. Suppress sensitive lines before shortening
// anything so that the tail of a private value cannot become a new excerpt.
export function safeExcerpt(text: string) {
  const safe = text
    .replace(/-----BEGIN [\w ]*PRIVATE KEY-----[\s\S]*?(?:-----END [\w ]*PRIVATE KEY-----|$)/gi, masked)
    .replace(
      /(?:password|secret|token|api[_-]?key|authorization|private[_-]?key)["']?\s*[:=][ \t]*\r?\n[^\n]*/gi,
      masked
    )
  return safe
    .split(/\r?\n/)
    .map((line) => {
      if (
        line.length > 4000 ||
        !ordinaryContent(line) ||
        /(?:authorization|passwd|access[_-]?key|client[_-]?secret|credential|private[_-]?key)["']?\s*[:=]|:\/\/[^\s/]+:[^\s/]+@|(?:AKIA|ASIA)[A-Z0-9]{16}|\beyJ[\w-]+\.[\w-]+\.[\w-]+|[a-f0-9]{40,}/i.test(
          line
        )
      )
        return masked
      return line
    })
    .join('\n')
}

function eligible(root: string, path: string) {
  return (
    path.length <= 180 &&
    (projectPath(root, path) === path || path === '.gitignore') &&
    !sensitive.test(path) &&
    !protectedName.test(path) &&
    !excluded.test(path) &&
    !/[\x7f\u202a-\u202e\u2066-\u2069]/.test(path)
  )
}

type Version = { text: string | null; stamp: number; born: number; reason?: string }
function version(root: string, path: string): Version | undefined {
  if (!eligible(root, path)) return
  try {
    if (
      path === '.gitignore' ? realpathSync.native(root) !== root : projectFileState(root, path) !== 'present'
    )
      return
    const file = join(root, path)
    const stat = lstatSync(file)
    if (!stat.isFile() || stat.nlink !== 1 || realpathSync.native(file) !== file) return
    const meta = { stamp: stat.mtimeMs, born: stat.birthtimeMs, text: null }
    if (stat.size > limit) return { ...meta, reason: '512 KiB를 넘는 파일이라 본문을 읽지 않았습니다.' }
    if (path !== '.gitignore' && !textTypes.has(extname(path).slice(1).toLowerCase()))
      return { ...meta, reason: '텍스트 비교를 지원하지 않는 파일 형식입니다.' }
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const current = fstatSync(fd)
      if (
        !current.isFile() ||
        current.nlink !== 1 ||
        stat.ino !== current.ino ||
        stat.dev !== current.dev ||
        stat.size !== current.size
      )
        return
      const bytes = Buffer.alloc(stat.size + 1)
      if (readSync(fd, bytes) !== stat.size || fstatSync(fd).mtimeMs !== stat.mtimeMs) return
      if (bytes.subarray(0, stat.size).includes(0))
        return { ...meta, reason: '이진 데이터가 포함되어 텍스트로 비교할 수 없습니다.' }
      return { ...meta, text: new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, stat.size)) }
    } catch {
      return { ...meta, reason: '파일을 UTF-8 텍스트로 읽지 못했습니다.' }
    } finally {
      closeSync(fd)
    }
  } catch {
    return
  }
}

// Keep nearby unchanged lines as project context. Prioritize actual edits over
// the beginning of a long file, including edits in several distant hunks.
function excerpt(text: string, budget: number, centres: number[]) {
  const safe = safeExcerpt(text)
  if (safe.length <= budget) return { text: safe, partial: safe.includes(masked) }
  const lines = safe.split('\n')
  const selected = new Set<number>()
  let used = 0
  const include = (i: number) => {
    if (i < 0 || i >= lines.length || selected.has(i)) return
    if (used + lines[i].length + 12 > budget) return
    selected.add(i)
    used += lines[i].length + 12
  }
  const anchors = centres.length ? centres : [0, lines.length - 1]
  for (let d = 0; d < 40 && used < budget; d++)
    for (const i of anchors) {
      include(i + d)
      include(i - d)
    }
  const value = [...selected]
    .sort((a, b) => a - b)
    .map((i) => i + 1 + ' | ' + lines[i])
    .join('\n')
  return { text: value || safe.slice(0, budget), partial: true }
}

function readable(part: ReturnType<typeof excerpt> | null) {
  if (
    part &&
    part.text.includes(masked) &&
    !part.text
      .replaceAll(masked, '')
      .replace(/^\d+ \| /gm, '')
      .trim()
  )
    return null
  return part
}

function anchors(old: string | null, final: string, patch: string) {
  const before: number[] = [],
    after: number[] = []
  const previous = old?.split(/\r?\n/) || []
  const lines = final.split(/\r?\n/)
  if (old !== null) {
    const a = previous,
      b = lines
    let first = 0,
      endA = a.length - 1,
      endB = b.length - 1
    while (first < a.length && a[first] === b[first]) first++
    while (endA >= first && endB >= first && a[endA] === b[endB]) {
      endA--
      endB--
    }
    before.unshift(first, endA)
    after.unshift(first, endB)
  }
  // Use the coordinates of actual +/- lines, not the first occurrences of
  // repeated strings such as "}" or "return". Check against the final files
  // because incremental edit events can refer to an intermediate revision.
  const removed: number[] = [],
    inserted: number[] = []
  let left = -1,
    right = -1
  for (const s of patch.split(/\r?\n/)) {
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(s)
    if (header) {
      left = Number(header[1]) - 1
      right = Number(header[2]) - 1
      if (after.length < 32) {
        before.push(left)
        after.push(right)
      }
      continue
    }
    if (s.startsWith(' ')) {
      left++
      right++
    }
    if (s.startsWith('-') && left >= 0) {
      if (previous[left] === s.slice(1) && s.slice(1).trim()) removed.push(left)
      left++
    }
    if (s.startsWith('+') && right >= 0) {
      if (lines[right] === s.slice(1) && s.slice(1).trim()) inserted.push(right)
      right++
    }
  }
  // Give new lines not present in the original a chance even with a stale patch.
  if (old !== null) {
    const known = new Set(previous.map((s) => s.trim()))
    lines.forEach((s, i) => {
      if (s.trim() && !known.has(s.trim())) inserted.push(i)
    })
  } else if (!inserted.length) {
    // Some providers send only +/- lines, with neither hunk offsets nor a baseline.
    const additions = new Set(
      patch
        .split(/\r?\n/)
        .filter((s) => s.startsWith('+'))
        .map((s) => s.slice(1).trim())
    )
    lines.forEach((s, i) => {
      if (s.trim() && additions.has(s.trim())) inserted.push(i)
    })
  }
  const priority = (indices: number[], source: string[]) => {
    const unique = [...new Set(indices)].sort((a, b) => a - b)
    const meaningful = unique.filter((i) => /[\p{L}\p{N}]/u.test(source[i]))
    const changes = meaningful.length ? meaningful : unique
    // Interleave distant hunks before filling in nearby lines.
    const result: number[] = []
    const stride = Math.max(1, Math.ceil(changes.length / 24))
    for (let offset = 0; offset < stride && result.length < 512; offset++)
      for (let i = offset; i < changes.length; i += stride) result.push(changes[i])
    return result
  }
  before.unshift(...priority(removed, previous))
  after.unshift(...priority(inserted, lines))
  return { before, after }
}

// No directory crawl. Keep bounded, per-run originals only for named targets
// and file-edit start events. Never put these buffers in a task or report.
export class FileReviewSession {
  private root: string
  private started = Date.now()
  // null records an initially absent target so a later edit cannot replace it with a draft.
  private originals = new Map<string, Version | null>()
  private size = 0
  private context?: string
  constructor(root: string, request: string) {
    this.root = resolve(root)
    const readme = version(this.root, 'README.md')
    if (readme?.text) {
      this.context = safeExcerpt(readme.text).slice(0, 1600)
      this.originals.set('README.md', readme)
      this.size += readme.text.length
    }
    for (const ref of answerRefs(request).slice(0, 48)) this.capture(ref)
  }
  capture(raw: unknown) {
    if (typeof raw !== 'string' || this.originals.size >= 48 || this.size >= 3 * 1024 * 1024) return
    const path =
      raw === '.gitignore' || raw === join(this.root, '.gitignore')
        ? '.gitignore'
        : projectPath(this.root, raw)
    if (!path || this.originals.has(path) || !eligible(this.root, path)) return
    const v = version(this.root, path)
    if (v) {
      this.size += v.text?.length || 0
      this.originals.set(path, v)
    } else if (projectFileState(this.root, path) === 'absent') this.originals.set(path, null)
  }
  compare(
    changes: ChangeEvidence[],
    patches: ReadonlyMap<string, string>,
    ranCommand = false,
    recheck: RecheckFile[] = []
  ): FileReview {
    const comparison: Comparison[] = []
    // Reserve a share for prior unresolved paths even when the follow-up changes many files.
    const paths = new Set(
      changes.filter((c) => c.file === 'present' && c.kind !== 'delete').map((c) => c.path)
    )
    for (const file of recheck) paths.add(file.path)
    const budget = Math.min(6000, Math.floor(tableLimit / Math.max(1, paths.size)))
    for (const change of changes) {
      const { path, kind, from } = change
      if (change.file !== 'present' || kind === 'delete' || !eligible(this.root, path)) continue
      const current = version(this.root, path)
      if (!current) continue
      const original = this.originals.get(from || path)
      const patch = patches.get(path) || ''
      const minus = patch
        .split(/\r?\n/)
        .filter((s) => s.startsWith('-') && !s.startsWith('--- '))
        .map((s) => s.slice(1))
        .join('\n')
      const created =
        original === null ||
        kind === 'add' ||
        (kind !== 'update' && !original && current.born >= this.started && current.stamp >= this.started)
      // For command outputs only consider a linked target with evidence of
      // a write in this run. An old or unmodified reference is not an edit.
      if (kind === 'linked' && original === undefined && (current.stamp < this.started || !ranCommand))
        continue
      if (kind === 'move' && !original && !minus && !/^\+(?!\+\+ )/m.test(patch)) continue
      if (original?.text != null && current.text === original.text) continue
      if (current.text == null && original?.stamp === current.stamp) continue
      const added = original === null || (created && !original && !minus)
      const previous = original?.text ?? null
      const old = added ? null : (previous ?? (minus || null))
      const centres = anchors(previous, current.text || '', patch)
      const beforeBudget = Math.floor(
        budget * (centres.after.length > centres.before.length * 2 ? 0.25 : 0.5)
      )
      const before = old === null ? null : excerpt(old, beforeBudget, previous === null ? [] : centres.before)
      const after =
        current.text === null
          ? null
          : readable(excerpt(current.text, budget - (before?.text.length ?? 0), centres.after))
      comparison.push({
        path,
        kind: added ? 'add' : 'update',
        before: before?.text ?? null,
        after: after?.text ?? null,
        partial: !!(before?.partial || after?.partial || (!added && previous === null) || !after),
        note: !after
          ? current.reason || '보호 처리 후 비교할 수 있는 본문이 남지 않았습니다.'
          : added || previous !== null
            ? undefined
            : minus
              ? '변경 전은 삭제된 줄 발췌'
              : '변경 전 본문 미수집',
      })
    }
    return {
      comparison,
      projectContext:
        comparison.length && !comparison.some((c) => c.path === 'README.md') ? this.context : undefined,
    }
  }
}

// Only Maestro's original comparison paths can be retried. The reply selects
// an existing finding; filenames in the reply are never used for file access.
export function requestedRecheck(task: Task | null, text: string): Prompt['recheck'] {
  const work = task?.work
  if (!task || task.status !== 'review' || work?.stage !== 'after') return
  const choice = task.findings?.find(
    (f) => f.code === 'unverified' && !f.skipped && f.options?.includes(recheckOption)
  )
  if (!choice) return
  const selection = choice.question + ' → ' + recheckOption
  const only = text === selection || text === recheckOption
  if (
    !only &&
    !text.split(/\r?\n/).some((line) => line.trim() === selection || line.startsWith(selection + ' '))
  )
    return
  const targets: RecheckFile[] = []
  for (const row of work.verification || []) {
    if (row.state !== 'unverified') continue
    const path = work.sources?.find((p) => row.criterion === '생성 · ' + p || row.criterion === '수정 · ' + p)
    if (!path || !eligible(task.cwd, path)) continue
    targets.push({ path, kind: row.criterion.startsWith('생성 · ') ? 'add' : 'update', reason: row.evidence })
  }
  if (targets.length) return { only, targets }
}

// Re-read the selected final files using the same path and content checks.
// Previous sanitized excerpts live only in memory while a decision is pending.
export function appendRecheck(
  root: string,
  files: FileReview,
  targets: RecheckFile[],
  prior: Comparison[] = []
) {
  files.recheck = targets
  const pending = targets.filter((t) => !files.comparison.some((c) => c.path === t.path))
  if (!pending.length) return
  const used = files.comparison.reduce((sum, c) => sum + (c.before?.length ?? 0) + (c.after?.length ?? 0), 0)
  const budget = Math.min(12000, Math.floor((tableLimit - used) / pending.length))
  for (const { path, kind } of pending) {
    const current = version(root, path)
    const previous = prior.find((row) => row.path === path)
    const old = previous?.before ?? null
    const before = old && old.length > budget / 2 ? excerpt(old, Math.floor(budget / 2), []).text : old
    const indices = Array.from(previous?.after?.matchAll(/^(\d+) \| /gm) ?? [], (m) => Number(m[1]) - 1)
    const available = budget - (before?.length ?? 0)
    const fresh =
      current?.text == null || available < 128 ? null : readable(excerpt(current.text, available, indices))
    const after = fresh?.text ?? null
    const note =
      after === null
        ? !current
          ? '파일이 없거나 안전한 일반 파일로 다시 읽을 수 없습니다.'
          : current.reason ||
            (available < 128 ? '비교표 용량이 부족합니다.' : '보호 처리 후 비교할 본문이 없습니다.')
        : kind === 'update' && before === null
          ? '변경 전 본문이 없어 현재 내용만 다시 비교합니다.'
          : undefined
    files.comparison.push({
      path,
      kind,
      before,
      after,
      note,
      partial: !!(note || fresh?.partial || (before !== null && (before !== old || previous?.partial))),
    })
  }
  if (!files.projectContext && !files.comparison.some((c) => c.path === 'README.md')) {
    const readme = version(root, 'README.md')
    if (readme?.text) files.projectContext = safeExcerpt(readme.text).slice(0, 1600)
  }
}
