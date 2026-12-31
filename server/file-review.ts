import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { extname, join, resolve } from 'node:path'
import type { ChangeEvidence, FileTrace } from '../src/review-evidence.ts'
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
  trace?: FileTrace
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
  // Keep physical line numbers stable for locating patch ranges after redaction.
  const redact = (s: string) => masked + '\n'.repeat(s.split('\n').length - 1)
  const safe = text
    .replace(/-----BEGIN [\w ]*PRIVATE KEY-----[\s\S]*?(?:-----END [\w ]*PRIVATE KEY-----|$)/gi, redact)
    .replace(
      /(?:password|secret|token|api[_-]?key|authorization|private[_-]?key)["']?\s*[:=][ \t]*\r?\n[^\n]*/gi,
      redact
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

function location(root: string, change: ChangeEvidence, baseline: FileTrace['baseline']): FileTrace {
  return {
    beforePath:
      baseline === 'new' ? null : change.from && eligible(root, change.from) ? change.from : change.path,
    afterPath: change.path,
    baseline,
    firstStep: change.firstStep,
    step: change.step,
    lines: change.lines,
  }
}

// Disabling a model review must not erase the local history of file writes.
// A result link alone is not evidence that a file was written.
export function writeLocations(root: string, changes: ChangeEvidence[]): FileTrace[] {
  return changes.flatMap((c) => {
    if (c.file !== 'present' || c.kind === 'linked' || c.kind === 'delete' || !eligible(root, c.path))
      return []
    return [location(root, c, c.kind === 'add' ? 'new' : 'unknown')]
  })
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

// Small edits should not spend the same share of the review as a new test suite.
// Reserve a minimum for each path (including rechecks), then weight both sides by
// the amount actually edited. The combined body limit does not grow with file count.
function budgets(
  paths: Set<string>,
  patches: ReadonlyMap<string, string>,
  additions: ReadonlyMap<string, number>
) {
  const sizes = new Map<string, { before: number; after: number }>()
  let total = 0
  for (const path of paths) {
    let before = 0,
      after = 0
    for (const line of (patches.get(path) ?? '').split('\n')) {
      if (line.startsWith('-') && !line.startsWith('--- ')) before += line.length
      if (line.startsWith('+') && !line.startsWith('+++ ')) after += line.length
    }
    after = Math.max(after, additions.get(path) ?? 0)
    const scale = Math.min(1, 10000 / Math.max(1, before + after))
    sizes.set(path, { before: before * scale, after: after * scale })
    total += (before + after) * scale
  }
  const count = Math.max(1, paths.size)
  const reserve = Math.min(900, tableLimit / count / 2)
  const share = Math.min(1, (tableLimit - count * reserve) / Math.max(total, 1))
  const base = (tableLimit - share * total) / count
  return (path: string) => {
    const { before, after } = sizes.get(path)!
    const size = base + share * (before + after)
    const budget = Math.floor(Math.min(Math.max(6000, before + after + 1500), 12000, size))
    return { budget, beforeBudget: Math.floor((budget * (base / 2 + share * before)) / size) }
  }
}

type Range = [number, number]
function groups(indices: number[]) {
  const ranges: Range[] = []
  for (const line of [...new Set(indices)].sort((a, b) => a - b)) {
    const last = ranges.at(-1)
    if (last && line <= last[1] + 4) last[1] = line
    else ranges.push([line, line])
  }
  return ranges
}

// Read contiguous edits from the verified file body, never from untrusted patch text.
// Retain assertions, expected values and punctuation together when the hunk fits.
function excerpt(text: string, budget: number, centres: number[], ranges: Range[] = []) {
  const safe = safeExcerpt(text)
  if (safe.length <= budget) return { text: safe, partial: safe.includes(masked) }
  const lines = safe.split('\n')
  if (ranges.length && ranges.length <= 80) {
    for (const margin of [2, 1, 0]) {
      const chunks: string[] = []
      let length = 0
      for (const [first, last] of ranges) {
        const start = Math.max(0, first - margin)
        const block = start + 1 + ' | ' + lines.slice(start, last + 1 + margin).join('\n')
        length += block.length + 1
        if (length > budget) break
        chunks.push(block)
      }
      if (chunks.length === ranges.length) return { text: chunks.join('\n'), partial: true }
    }
  }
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
  return { before, after, removed: groups(removed), inserted: groups(inserted) }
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
  // A permission response is not a write. Recover a missing completion event
  // only when a captured baseline and a fresh, eligible file prove a change.
  recover(changes: ChangeEvidence[], raw: unknown) {
    if (typeof raw !== 'string' || changes.length >= 48) return
    const path = projectPath(this.root, raw)
    if (!path || changes.some((c) => c.path === path && c.kind !== 'linked')) return
    const original = this.originals.get(path)
    if (original === undefined || original?.text === null) return
    const current = version(this.root, path)
    if (current?.text == null || current.text === original?.text) return
    const kind = original === null ? 'add' : 'update'
    const linked = changes.find((c) => c.path === path)
    if (linked) linked.kind = kind
    else changes.push({ path, kind, file: 'present' })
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
    // Codex may report an add as a raw body without unified-diff '+' lines.
    // Budget those rows by the actual final file, not the proposed patch.
    const additions = new Map<string, number>()
    for (const c of changes) {
      if (c.kind !== 'add' || c.file !== 'present' || !eligible(this.root, c.path)) continue
      if (projectFileState(this.root, c.path) !== 'present') continue
      try {
        const size = lstatSync(join(this.root, c.path)).size
        if (size && size <= limit) additions.set(c.path, size)
      } catch {
        // Optional weighting only. version() revalidates before reading.
      }
    }
    const allocation = budgets(paths, patches, additions)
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
      if (added && current.text && !centres.after.length) {
        const count = current.text.split('\n').length
        for (let i = 0; i < count; i += Math.ceil(count / 24)) centres.after.push(i)
        centres.after.push(count - 1)
      }
      const { budget, beforeBudget } = allocation(path)
      const before =
        old === null
          ? null
          : excerpt(old, beforeBudget, previous === null ? [] : centres.before, centres.removed)
      const after =
        current.text === null
          ? null
          : readable(
              excerpt(current.text, budget - (before?.text.length ?? 0), centres.after, centres.inserted)
            )
      comparison.push({
        path,
        trace: {
          ...location(
            this.root,
            change,
            added ? 'new' : previous !== null ? 'captured' : minus ? 'removed' : 'unknown'
          ),
          ranges: centres.inserted.slice(0, 32).map(([a, b]) => [a + 1, b + 1]),
        },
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
    const trace = work.fileLog?.find((f) => f.afterPath === path)
    targets.push({
      path,
      kind: row.criterion.startsWith('생성 · ') ? 'add' : 'update',
      reason: row.evidence,
      ...(trace ? { trace } : {}),
    })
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
  for (const { path, kind, trace } of pending) {
    const current = version(root, path)
    const previous = prior.find((row) => row.path === path)
    const old = previous?.before ?? null
    const before = old && old.length > budget / 2 ? excerpt(old, Math.floor(budget / 2), []).text : old
    const record: FileTrace = trace ??
      previous?.trace ?? {
        beforePath: kind === 'add' ? null : path,
        afterPath: path,
        baseline: kind === 'add' ? 'new' : 'unknown',
      }
    const spans: Range[] = (record?.ranges ?? []).map(([a, b]) => [a - 1, b - 1])
    const indices = [
      ...spans.flatMap(([a, b]) => [a, b]),
      ...Array.from(previous?.after?.matchAll(/^(\d+) \| /gm) ?? [], (m) => Number(m[1]) - 1),
    ]
    const available = budget - (before?.length ?? 0)
    const lineCount = current?.text?.split('\n').length ?? 0
    const fresh =
      current?.text == null || available < 128
        ? null
        : readable(
            excerpt(
              current.text,
              available,
              indices,
              spans.filter(([, b]) => b < lineCount)
            )
          )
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
      trace: record,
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
