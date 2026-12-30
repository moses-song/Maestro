import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { extname, join, resolve } from 'node:path'
import type { ChangeEvidence } from '../src/review-evidence.ts'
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
export type FileReview = { projectContext?: string; comparison: Comparison[] }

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

type Version = { text: string | null; stamp: number; born: number }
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
    if (stat.size > limit || (path !== '.gitignore' && !textTypes.has(extname(path).slice(1).toLowerCase())))
      return meta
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
      if (bytes.subarray(0, stat.size).includes(0)) return meta
      return { ...meta, text: new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, stat.size)) }
    } catch {
      return meta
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

function anchors(old: string | null, final: string, patch: string) {
  const before: number[] = [],
    after: number[] = []
  for (const m of patch.matchAll(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/gm)) {
    before.push(Number(m[1]) - 1)
    after.push(Number(m[2]) - 1)
    if (after.length === 30) break
  }
  if (old !== null) {
    const a = old.split('\n'),
      b = final.split('\n')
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
  const lines = final.split('\n')
  const touched = new Set(
    patch
      .split('\n')
      .filter((s) => s.startsWith('+') && !s.startsWith('+++ '))
      .map((s) => s.slice(1).trim())
      .filter(Boolean)
  )
  for (let i = 0; i < lines.length && after.length < 60; i++) if (touched.has(lines[i].trim())) after.push(i)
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
  compare(changes: ChangeEvidence[], patches: ReadonlyMap<string, string>, ranCommand = false): FileReview {
    const comparison: Comparison[] = []
    const budget = Math.min(
      6000,
      Math.floor(
        48000 / Math.max(1, changes.filter((c) => c.file === 'present' && c.kind !== 'delete').length)
      )
    )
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
      const before =
        old === null ? null : excerpt(old, Math.floor(budget / 2), previous === null ? [] : centres.before)
      const after =
        current.text === null
          ? null
          : excerpt(current.text, budget - (before ? Math.floor(budget / 2) : 0), centres.after)
      const unavailable =
        after === null || (after.text.includes(masked) && !after.text.replaceAll(masked, '').trim())
      comparison.push({
        path,
        kind: added ? 'add' : 'update',
        before: before?.text ?? null,
        after: unavailable ? null : after.text,
        partial: !!(before?.partial || after?.partial || (!added && previous === null) || unavailable),
        note: unavailable
          ? '보호된 내용, 파일 형식 또는 크기 때문에 본문 대조 불가'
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
