import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  type Stats,
} from 'node:fs'
import { basename, isAbsolute, join, parse, relative, resolve, sep, win32 } from 'node:path'
import { homedir } from 'node:os'
import type { Payload } from './codex.ts'

const windows = process.platform === 'win32'
const dataFile =
  /\.(?:md|txt|tsx?|jsx?|mjs|cjs|css|html|rs|py|go|java|cs|cpp|h|json|toml|ya?ml|xml|vue|svelte)$/i
const reserved =
  /^(?:\.|node_modules$|AppData$|Windows$|System32$|ProgramData$|con$|nul$|prn$|aux$|(?:lpt|com)\d$)/i
const instructions = /^(?:agents?|claude|copilot-instructions|skill|gemini|instructions)(?:\.|$)/i

export function ordinaryContent(text: string) {
  return !/[\0]|-----BEGIN [\w ]*PRIVATE KEY|(?:password|api[_-]?key|secret|token|비밀번호)["']?\s*[:=]|bearer\s+\S+|(?:sk-|ghp_|github_pat_)[a-z\d_-]{15,}|\b[\w.+-]{1,80}@[\w.-]{1,120}\.\w+|\d{6}[- ][1-8]\d{6}|01[016789][ -]?\d{3,4}[ -]?\d{4}|주민등록번호|여권번호|신용카드번호/i.test(
    text
  )
}

// Only inspect the requested regular file. Never add its contents to a prompt,
// a decision record or an exception. Treat unreadable and binary data as unknown.
function ordinaryText(path: string, stat: Stats) {
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 512 * 1024 || !dataFile.test(path)) return false
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const current = fstatSync(fd)
    if (
      !current.isFile() ||
      current.ino !== stat.ino ||
      current.dev !== stat.dev ||
      current.size !== stat.size
    )
      return false
    const bytes = Buffer.alloc(stat.size + 1)
    if (readSync(fd, bytes) !== stat.size) return false
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, stat.size))
    return ordinaryContent(text)
  } finally {
    closeSync(fd)
  }
}

// A lexical prefix alone accepts siblings, reparse points and aliases. Never probe
// an outside path or a UNC share to decide whether it is safe.
export function inProject(
  root: string,
  value: unknown,
  kind: 'read' | 'list' | 'new' | 'either' | 'metadata' | 'folder'
) {
  if (typeof value !== 'string' || !value || value.length > 2048 || value !== value.trim()) return false
  if (root === parse(root).root || root === homedir() || !isAbsolute(root)) return false
  if (
    root
      .split(/[\\/]/)
      .some((part) =>
        /^(?:\.git|\.codex|\.aws|\.agents|\.ssh|Windows|System32|Program Files(?: \(x86\))?)$/i.test(part)
      )
  )
    return false
  if ([root, value].some((p) => /^(?:[\\/]{2}|[a-z]:[^\\/])/i.test(p) || /[\x00-\x1f*?~\[\]]/.test(p)))
    return false
  if (!windows && (value.includes('\\') || (win32.isAbsolute(value) && !isAbsolute(value)))) return false
  if (value.split(/[\\/]/).includes('..') || value.slice(parse(value).root.length).includes(':')) return false
  const target = resolve(root, value)
  const rel = relative(root, target)
  if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) return false
  const parts = rel ? rel.split(sep) : []
  if (parts.length > 48 || parts.some((part) => reserved.test(part) || /[. ]$/.test(part))) return false
  try {
    if (realpathSync.native(root) !== root) return false
    let path = root
    const fresh = kind === 'new' || kind === 'folder'
    for (const part of fresh ? parts.slice(0, -1) : parts) {
      path = join(path, part)
      if (lstatSync(path).isSymbolicLink() || realpathSync.native(path) !== path) return false
    }
    if (fresh) {
      return (
        (kind === 'folder' || /\.(?:md|txt)$/i.test(target)) &&
        !instructions.test(basename(target)) &&
        !lstatSync(target, { throwIfNoEntry: false }) &&
        lstatSync(path).isDirectory()
      )
    }
    const stat = lstatSync(target)
    if (stat.isDirectory()) return kind !== 'read'
    if (kind === 'metadata') return stat.isFile() && stat.nlink === 1
    return kind !== 'list' && ordinaryText(target, stat)
  } catch {
    return false
  }
}

// Parse only a small grammar of complete, literal commands. Codex commandActions
// and the assistant's stated reason are display hints, never evidence of safety.
function literalCommand(raw: string) {
  if (raw.length > 4096 || /[\x00-\x1f\x7f$%&;|<>!^{}()#*?~\[\]\x60\u2028\u2029]/.test(raw)) return
  let text = raw.trim()
  const ps =
    /^(?:"([^"]+)"|([^ '"\t]+)) +(?:-NoLogo +)?-NoProfile +(?:-NonInteractive +)?-Command +(.+)$/i.exec(text)
  if (ps && windows) {
    // Codex can escape the backslashes in its Windows command display.
    const exe = (ps[1] || ps[2]).toLowerCase().replaceAll('\\\\', '\\')
    const apps = join(process.env.ProgramFiles || 'C:\\Program Files', 'WindowsApps').toLowerCase() + '\\'
    const codex =
      exe.startsWith(apps) &&
      /^openai\.codexprimaryruntime\.v\d+(?:-\d+)+_\d+(?:\.\d+){3}_(?:x64|arm64)__3k8sg7r9htsxt\\dependencies\\native\\powershell\\pwsh\.exe$/.test(
        exe.slice(apps.length)
      )
    if (
      !codex &&
      ![
        join(
          process.env.SystemRoot || 'C:\\Windows',
          'System32',
          'WindowsPowerShell',
          'v1.0',
          'powershell.exe'
        ),
        join(process.env.ProgramFiles || 'C:\\Program Files', 'PowerShell', '7', 'pwsh.exe'),
      ].some((p) => p.toLowerCase() === exe)
    )
      return
    text = ps[3].replace(/^(?:"([^"]+)"|'([^']+)')$/, '$1$2')
  } else if (!windows) {
    text = text.replace(/^\/(?:usr\/)?bin\/(?:ba|z)?sh -c '([^']+)'$/, '$1')
    if (text.includes('\\')) return
  }
  const args: string[] = []
  const token = /(?:"([\p{L}\p{N} ._:/\\-]+)"|'([\p{L}\p{N} ._:/\\-]+)'|([\p{L}\p{N}._:/\\-]+))(?: +|$)/uy
  while (token.lastIndex < text.length) {
    const hit = token.exec(text)
    if (!hit || args.length >= 30) return
    args.push(hit[1] || hit[2] || hit[3])
  }
  return args
}

export function gitOperation(command: string) {
  const args = literalCommand(command)
  if (!args || args[0] !== 'git' || args.some((arg) => arg.includes(' '))) return
  if (args.join(' ') === 'git ls-remote origin refs/heads/main') return 'lookup'
  if (args[1] !== 'pull' || args.at(-2) !== 'origin') return
  if (!['main', 'refs/heads/main:refs/heads/main'].includes(args.at(-1)!)) return
  const flags = args.slice(2, -2)
  if (
    flags.includes('--ff-only') &&
    new Set(flags).size === flags.length &&
    flags.every((flag) => ['--ff-only', '--no-rebase', '--autostash', '--no-tags'].includes(flag))
  )
    return 'pull'
}

export function newFolder(root: string, cwd: string, command: string) {
  const args = literalCommand(command)
  if (!args || args.length < 2) return false
  const path = args.pop()!
  const verb = args.join(' ').toLowerCase()
  if (!['mkdir', 'new-item -itemtype directory -path'].includes(verb)) return false
  return /^[\p{L}\p{N}_][\p{L}\p{N}_ -]{0,79}$/u.test(path) && inProject(root, join(cwd, path), 'folder')
}

export function localRead(root: string, cwd: string, command: string) {
  if (!isAbsolute(cwd) || !inProject(root, cwd, 'list')) return false
  const tokens = literalCommand(command)
  if (!tokens?.length) return false
  const [name, ...args] = tokens
  const tool = name.toLowerCase()
  if (tool === 'pwd' || tool === 'get-location') return !args.length
  const list = ['ls', 'dir', 'get-childitem'].includes(tool)
  const info = ['get-item', 'test-path'].includes(tool)
  const read = ['get-content', 'cat', 'head', 'tail'].includes(tool)
  if (!list && !info && !read) return false
  let target = ''
  for (let i = 0; i < args.length; i++) {
    const arg = args[i].toLowerCase()
    if (tool === 'ls' && /^-[alh1]{1,4}$/.test(arg)) continue
    if (tool === 'get-childitem' && ['-file', '-directory', '-name', '-force'].includes(arg)) continue
    if (tool === 'get-content') {
      if (arg === '-raw') continue
      if (arg === '-encoding' && args[i + 1]?.toLowerCase() === 'utf8') {
        i++
        continue
      }
      if (['-totalcount', '-first', '-tail'].includes(arg) && /^\d{1,4}$/.test(args[i + 1])) {
        i++
        continue
      }
    }
    if ((tool === 'head' || tool === 'tail') && arg === '-n' && /^\d{1,4}$/.test(args[i + 1])) {
      i++
      continue
    }
    if ((tool.startsWith('get-') || info) && ['-literalpath', '-path'].includes(arg) && args[i + 1]) continue
    if (arg.startsWith('-') || target) return false
    target = args[i]
  }
  if (!target) return list
  if (target.split(/[\\/]/).includes('..') || target !== target.trim() || target.startsWith('\\'))
    return false
  return inProject(
    root,
    isAbsolute(target) ? target : join(cwd, target),
    list ? 'list' : info ? 'metadata' : 'read'
  )
}

export function onlyKeys(value: unknown, names: string[]): value is Payload {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).every((k) => names.includes(k))
  )
}

export function projectReads(root: string, permissions: Payload) {
  if (!onlyKeys(permissions, ['fileSystem', 'network']) || permissions.network != null) return false
  const fs = permissions.fileSystem
  if (!onlyKeys(fs, ['read', 'write', 'entries'])) return false
  const { read, write, entries } = fs
  if (write != null && (!Array.isArray(write) || write.length)) return false
  const safe = (path: unknown) =>
    typeof path === 'string' && isAbsolute(path) && inProject(root, path, 'either')
  if (read != null && (!Array.isArray(read) || read.length > 20 || !read.every(safe))) return false
  if (
    entries != null &&
    (!Array.isArray(entries) ||
      entries.length > 20 ||
      !entries.every(
        (e) =>
          onlyKeys(e, ['path', 'access']) &&
          e.access === 'read' &&
          onlyKeys(e.path, ['type', 'path']) &&
          e.path.type === 'path' &&
          safe(e.path.path)
      ))
  )
    return false
  return !!(read?.length || entries?.length)
}
