import { closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fromMarkdown } from 'mdast-util-from-markdown'
import type { Message, Task, ResultLink, FilePreview } from '../src/types.ts'
import { localReference } from '../src/file-path.ts'
import { check } from './policy.ts'

type Request = { kind?: unknown; path?: unknown; folder?: unknown }
type Target = { path: string; directory: boolean }
const maxFiles = 4096
export const textTypes = new Set(
  'txt md mdx csv tsv json jsonl yaml yml xml log toml ini sql ts tsx js mjs cjs jsx css scss html htm svg py ipynb r rs go java kt c cpp h hpp cs vue svelte sh ps1 bat cmd diff patch'.split(
    ' '
  )
)
const images: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp',
}

function isLocal(path: string) {
  return process.platform === 'win32'
    ? /^[A-Za-z]:[\\/]/.test(path)
    : path.startsWith('/') && !path.startsWith('//')
}
export function projectPath(cwd: string, raw: string) {
  if (!raw || raw.length > 2048 || !isLocal(cwd) || /^[\\/]{2}/.test(raw) || /[\x00-\x1f"<>|?*]/.test(raw))
    return
  const value = raw.replaceAll('\\', '/')
  if (value.startsWith('/') && process.platform === 'win32') return
  if (value.replace(/^[A-Za-z]:\//, '').includes(':') || value.split('/').includes('..')) return
  const rel = relative(cwd, resolve(cwd, value))
  if (!rel || isAbsolute(rel)) return
  const parts = rel.split(sep)
  if (
    parts.some(
      (s) => s.startsWith('.') || /[. ]$/.test(s) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(s)
    )
  )
    return
  return parts.join('/')
}

export function answerRefs(text: string) {
  const sources = new Set<string>()
  function add(raw: string, inline = false) {
    const ref = localReference(raw, !inline)
    if (ref && (!inline || /\.[a-zA-Z][a-zA-Z0-9]{0,11}$/.test(ref)) && sources.size < 100) sources.add(ref)
  }
  // The Markdown tree preserves escaped spaces and balanced parentheses. Never turn an example code block into a file.
  const input = text.slice(0, 160000)
  function visit(
    node: ReturnType<typeof fromMarkdown> | ReturnType<typeof fromMarkdown>['children'][number]
  ) {
    if (node.type === 'link' || node.type === 'image' || node.type === 'definition') add(node.url)
    else if (node.type === 'inlineCode') add(node.value, true)
    else if (node.type === 'text') {
      for (const match of node.value.matchAll(
        /(?:[A-Za-z]:[\\/]|\.\/)[^\n\r<>"|?*`]+?\.[a-zA-Z0-9]{1,12}(?=\s|[)\]〉,;!]|[.](?:\s|$)|$)/g
      ))
        add(match[0], true)
    } else if ('children' in node) for (const child of node.children) visit(child)
  }
  try {
    visit(fromMarkdown(input))
  } catch {
    /* A partial streaming message can be incomplete. */
  }
  return [...sources]
}

function locate(cwd: string, path?: string): Target {
  check(isLocal(cwd), '로컬 프로젝트 폴더에서만 열 수 있습니다.')
  try {
    const root = resolve(cwd)
    check(
      realpathSync.native(root) === root && lstatSync(root).isDirectory(),
      '프로젝트 경로가 변경됐습니다.'
    )
    if (path === undefined) return { path: root, directory: true }
    check(projectPath(root, path) === path, '프로젝트 안의 파일만 확인할 수 있습니다.')
    let actual = root
    for (const component of path.split('/')) {
      actual = join(actual, component)
      const stat = lstatSync(actual)
      check(
        !stat.isSymbolicLink() &&
          (stat.isFile() || stat.isDirectory()) &&
          realpathSync.native(actual) === actual,
        '연결된 경로나 특수 파일은 열 수 없습니다.'
      )
    }
    return { path: actual, directory: lstatSync(actual).isDirectory() }
  } catch (error) {
    if (error instanceof Error && !('code' in error)) throw error
    throw new Error('파일을 찾을 수 없습니다. 이동·삭제 여부와 접근 권한을 확인하세요.')
  }
}

// Check metadata only. A broken link, a permissions error and a missing
// path must not all count as evidence that a deletion succeeded.
export function projectFileState(cwd: string, path: string): 'present' | 'absent' | 'unknown' {
  try {
    if (projectPath(cwd, path) !== path) return 'unknown'
    const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : undefined
    if (!locate(cwd, parent).directory) return 'unknown'
    const stat = lstatSync(join(cwd, path), { throwIfNoEntry: false })
    if (!stat) return 'absent'
    return stat.isFile() && stat.nlink === 1 && !locate(cwd, path).directory ? 'present' : 'unknown'
  } catch {
    return 'unknown'
  }
}

// This index belongs to one account's Board. The browser can select a reference returned for this task only.
export class ResultFiles {
  private seen = new Set<string>()
  private key(task: Task, path: string) {
    return JSON.stringify([task.id, task.cwd, path])
  }
  describe(task: Task, messages: Message[]): Message[] {
    return messages.map((m) => {
      const refs = m.role === 'agent' ? answerRefs(m.text) : m.paths || []
      const files: ResultLink[] = []
      for (const source of refs) {
        const path = projectPath(task.cwd, source)
        if (!path) continue
        const key = this.key(task, path)
        this.seen.delete(key)
        this.seen.add(key)
        if (this.seen.size > maxFiles) this.seen.delete(this.seen.values().next().value!)
        files.push({ source, path })
      }
      return files.length ? { ...m, files } : m
    })
  }
  target(task: Task, input: Request): Target {
    if (input.kind === 'project') return locate(task.cwd)
    if (input.kind === 'report') {
      const report = task.reports?.find((r) => r.folder === input.folder)
      check(report, '이 업무에서 저장한 보고서를 선택하세요.')
      return locate(task.cwd, 'Maestro/' + report.folder + '/결과요약.md')
    }
    check(
      input.kind === 'file' && typeof input.path === 'string' && this.seen.has(this.key(task, input.path)),
      '업무를 다시 열어 결과 파일을 선택하세요.'
    )
    return locate(task.cwd, input.path)
  }
  preview(task: Task, input: Request): FilePreview {
    check(input.kind === 'file' || input.kind === 'report', '결과 파일을 선택하세요.')
    const { path, directory } = this.target(task, input)
    if (directory) return { path, reason: '폴더는 탐색기에서 열 수 있습니다.' }
    const ext = extname(path).slice(1).toLowerCase()
    const mime = Object.hasOwn(images, ext) ? images[ext] : undefined
    if (!mime && !textTypes.has(ext))
      return { path, reason: '이 형식은 탐색기에서 파일을 선택해 확인하세요.' }
    const before = lstatSync(path)
    check(before.isFile() && before.nlink === 1, '연결된 파일은 미리 볼 수 없습니다.')
    const fd = openSync(path, 'r')
    try {
      const info = fstatSync(fd)
      check(
        info.isFile() && info.nlink === 1 && info.ino === before.ino && info.dev === before.dev,
        '파일이 변경되었습니다. 다시 시도하세요.'
      )
      if (info.size > (mime ? 5 * 1024 * 1024 : 512 * 1024))
        return { path, reason: '미리보기 크기를 초과했습니다. 탐색기에서 확인하세요.' }
      const buffer = Buffer.alloc(info.size)
      for (let start = 0; start < buffer.length;) {
        const count = readSync(fd, buffer, start, buffer.length - start, null)
        check(count > 0, '파일이 변경되었습니다. 다시 시도하세요.')
        start += count
      }
      if (mime) return { path, image: 'data:' + mime + ';base64,' + buffer.toString('base64') }
      try {
        if (!buffer.includes(0))
          return { path, text: new TextDecoder('utf-8', { fatal: true }).decode(buffer) }
      } catch {
        /* Keep binary or non-UTF-8 files out of the text viewer. */
      }
      return { path, reason: '텍스트를 읽을 수 없습니다. 탐색기에서 확인하세요.' }
    } finally {
      closeSync(fd)
    }
  }
}
