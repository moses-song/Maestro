import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  opendirSync,
  readSync,
  realpathSync,
  type Stats,
} from 'node:fs'
import { basename, isAbsolute, join, parse, relative, resolve, sep, win32 } from 'node:path'
import { homedir } from 'node:os'
import type { Payload } from './codex.ts'
import { displayedScript, displayOnly, grepTarget, listSource, readStatements } from './inspection.ts'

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
  if (
    !stat.isFile() ||
    stat.nlink !== 1 ||
    stat.size > 512 * 1024 ||
    (!dataFile.test(path) && basename(path) !== '.gitignore')
  )
    return false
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
    // Keep checking literal values. A TS type, a same-name property reference,
    // and words in a regular expression's alternatives carry no value themselves.
    // Only normalize code reads, never new documents or change requests.
    const inspected = /\.tsx?$/i.test(path)
      ? text
          .replace(/(?<=[/|])[가-힣]+(?=[|/])/g, '')
          .replace(
            /\b(token|password|api_?key|secret)\s*:\s*(?:string|[a-zA-Z_]\w*\.\1)(?=\s*[,;}])|\btoken\s*===?\s*(?=[a-zA-Z_]\w*\.token\b)|\bconst\s+token\s*=\s*randomUUID\(\)(?=[;\r\n]|$)/gi,
            ''
          )
      : text
    return ordinaryContent(inspected)
  } finally {
    closeSync(fd)
  }
}

// A lexical prefix alone accepts siblings, reparse points and aliases. Never probe
// an outside path or a UNC share to decide whether it is safe.
export function inProject(
  root: string,
  value: unknown,
  kind:
    'read' | 'list' | 'listing' | 'new' | 'newSource' | 'either' | 'metadata' | 'folder' | 'exists' | 'edit'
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
  const rootIgnore = kind === 'read' && rel === '.gitignore'
  // These exceptions cover names/existence only. They never authorize opening
  // the files, changing cwd, requesting directory grants or writing to them.
  const namesOnly =
    (kind === 'listing' && ['.local', 'node_modules'].includes(rel)) ||
    (kind === 'exists' && parts[0] === 'node_modules' && parts.length <= 2)
  if (kind === 'edit' && instructions.test(basename(target))) return false
  if (
    parts.length > 48 ||
    (!rootIgnore &&
      parts.some((part, i) => (reserved.test(part) && !(i === 0 && namesOnly)) || /[. ]$/.test(part)))
  )
    return false
  try {
    if (realpathSync.native(root) !== root) return false
    let path = root
    const fresh = kind === 'new' || kind === 'newSource'
    for (const part of fresh ? parts.slice(0, -1) : parts) {
      path = join(path, part)
      const entry = lstatSync(path, { throwIfNoEntry: false })
      // A missing subtree is normal for Test-Path and recursive directory creation.
      // All existing ancestors must still be real directories in this workspace.
      if (!entry) return kind === 'folder' || kind === 'exists'
      if (entry.isSymbolicLink() || realpathSync.native(path) !== path) return false
      if (path !== target && !entry.isDirectory()) return false
    }
    if (fresh) {
      return (
        (kind === 'newSource'
          ? /^(?:src|server|tests?|lib|app|components)$/i.test(parts[0]) &&
            parts.length > 1 &&
            /\.(?:[jt]sx?|[cm]js|css|vue|svelte|py|rs|go|java|cs|cpp|h)$/i.test(target) &&
            !/(?:^|[.\/\\])(?:config|setup|conftest|sitecustomize|usercustomize|__init__|build)\./i.test(
              rel
            ) &&
            !/(?:^|[.\/\\_-])(?:secrets?|credentials?|password|tokens?|api[_-]?key|비밀번호)(?:[.\/\\_-]|$)/i.test(
              rel
            )
          : /\.(?:md|txt)$/i.test(target)) &&
        !instructions.test(basename(target)) &&
        !lstatSync(target, { throwIfNoEntry: false }) &&
        lstatSync(path).isDirectory()
      )
    }
    const stat = lstatSync(target)
    if (stat.isDirectory()) return kind !== 'read' && kind !== 'edit'
    if (kind === 'folder') return false
    if (kind === 'exists') return stat.isFile()
    if (kind === 'metadata') return stat.isFile() && stat.nlink === 1
    return kind !== 'list' && kind !== 'listing' && ordinaryText(target, stat)
  } catch {
    return false
  }
}

// Parse only a small grammar of complete, literal commands. Codex commandActions
// and the assistant's stated reason are display hints, never evidence of safety.
export function literalBody(raw: string, inspection = false) {
  if (
    raw.length > 4096 ||
    /[\x00-\x09\x0b\x0c\x0e-\x1f\x7f!^#?~\x60\u2028\u2029]|\r(?!\n)/.test(raw) ||
    (!inspection && /[$<>{}*\[\]]/.test(raw))
  )
    return
  let text = raw.trim()
  const ps =
    /^(?:"([^"\r\n]+)"|([^ '"\s]+)) +(?:-NoLogo +)?-NoProfile +(?:-NonInteractive +)?-Command +([\s\S]+)$/i.exec(
      text
    )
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
    if (inspection) return displayedScript(ps[3])?.trim()
    text = /^'(?:[^']|'"'"')+'$/.test(ps[3])
      ? ps[3].slice(1, -1).replaceAll(`'"'"'`, "'")
      : ps[3].replace(/^"((?:[^"]|\\")*)"$/, (_, body: string) => body.replaceAll('\\"', '"'))
  } else if (!windows) {
    text = text.replace(/^\/(?:usr\/)?bin\/(?:ba|z)?sh -c '([^']+)'$/, '$1')
    if (text.includes('\\')) return
  }
  return text
}

function literalCommand(raw: string) {
  if (/[\r\n;&]/.test(raw)) return
  const body = literalBody(raw)
  return body && literalArgs(body)
}

function literalArgs(text: string, pathList = false) {
  const args: string[] = []
  const word = /(?:"([\p{L}\p{N} ._:/\\-]+)"|'([\p{L}\p{N} ._:/\\-]+)'|([\p{L}\p{N}._:/\\-]+))( *, *| +|$)/uy
  while (word.lastIndex < text.length) {
    const hit = word.exec(text)
    if (!hit || args.length >= 30) return
    const arg = hit[1] || hit[2] || hit[3]
    if (!hit[3] && arg.startsWith('-')) return
    if (
      hit[4].includes(',') &&
      (!pathList ||
        !args.length ||
        arg.startsWith('-') ||
        word.lastIndex === text.length ||
        text[word.lastIndex] === '-')
    )
      return
    args.push(arg)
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

function statements(command: string) {
  const body = literalBody(command)
  if (!body) return
  const lines = body
    .split(/\r?\n|;|&&/)
    .map((s) => s.trim())
    .filter(Boolean)
  if (lines.length && lines.length <= 32) return lines
}

function projectTarget(root: string, cwd: string, path: string, kind: ReadTarget['kind'] | 'folder') {
  if (
    path.split(/[\\/]/).includes('..') ||
    path !== path.trim() ||
    path.startsWith('\\') ||
    path.startsWith('//') ||
    /^[a-z]:[^\\/]/i.test(path)
  )
    return false
  return inProject(root, isAbsolute(path) ? path : join(cwd, path), kind)
}

export function newFolder(root: string, cwd: string, command: string) {
  const lines = statements(command)
  if (!lines) return false
  return lines.every((line) => {
    const args = literalArgs(line.replace(/ +\| *Out-Null$/i, ''), true)
    const verb = args?.shift()?.toLowerCase()
    if (!args || (verb !== 'mkdir' && verb !== 'new-item')) return false
    let directory = verb === 'mkdir'
    const paths: string[] = []
    for (let i = 0; i < args.length; i++) {
      const arg = args[i].toLowerCase()
      if (
        (arg === '-itemtype' || arg === '-type') &&
        !directory &&
        args[i + 1]?.toLowerCase() === 'directory'
      ) {
        directory = true
        i++
      } else if (arg === '-force' || arg === '-path' || (verb === 'mkdir' && arg === '-p')) {
        continue
      } else if (arg.startsWith('-')) return false
      else paths.push(args[i])
    }
    return directory && paths.length > 0 && paths.every((path) => projectTarget(root, cwd, path, 'folder'))
  })
}

// Only permit fixed output projections. Expressions, redirects and arbitrary
// pipeline stages must not acquire the permissions of the source read.
function projection(text: string) {
  const range = /^Select-Object +-Index +\((\d{1,6})\.\.(\d{1,6})\)$/i.exec(text)
  if (range) return Math.abs(Number(range[2]) - Number(range[1])) < 1000
  return /^Select-Object +(?:(?:-Skip +\d{1,6} +)?-(?:First|Last) +\d{1,4}|(?:-Property +)?(?:Name|Length|LastWriteTime|FullName)(?:, *(?:Name|Length|LastWriteTime|FullName))*)$/i.test(
    text
  )
}

function localGit(args: string[]) {
  const [op, ...rest] = args
  switch (op) {
    case 'status':
      return rest.every((flag) =>
        ['--short', '--branch', '-s', '-b', '-sb', '-bs', '--porcelain'].includes(flag)
      )
    case 'diff': {
      const summaries = ['--stat', '--shortstat', '--name-only', '--name-status', '--numstat']
      return (
        rest.some((flag) => summaries.includes(flag)) &&
        rest.every(
          (flag) =>
            summaries.includes(flag) ||
            ['--staged', '--cached', '--no-ext-diff', '--no-textconv'].includes(flag)
        )
      )
    }
    case 'rev-parse':
      return (
        ['--show-toplevel', '--abbrev-ref HEAD', '--is-inside-work-tree'].includes(rest.join(' ')) ||
        (rest.length > 0 && rest.every((ref) => ['HEAD', 'main', 'origin/main', 'FETCH_HEAD'].includes(ref)))
      )
    case 'branch':
      return rest.join(' ') === '--show-current'
    case 'ls-files':
      return rest.every((flag) => ['--cached', '--modified', '--deleted'].includes(flag))
    case 'rev-list':
      return rest.length === 2 && rest[0] === '--count' && /^[a-f0-9]{7,40}\.\.HEAD$/i.test(rest[1])
    default:
      return false
  }
}

type ReadTarget = { path: string; kind: 'read' | 'list' | 'listing' | 'metadata' | 'exists' }
function fileTargets(args: string[]) {
  if (!args.length || args.some((arg) => arg.startsWith('-'))) return
  return args.map((path) => ({ path, kind: 'read' as const }))
}

function query(text: string): ReadTarget[] | 'git' | undefined {
  if (displayOnly(text)) return []
  if (
    /^(?:node|npm(?:\.cmd)?) +(?:-v|--version)$/.test(text) &&
    !process.env.NODE_OPTIONS &&
    !process.env.NODE_PATH &&
    !process.env.npm_config_node_options
  )
    return []
  const [source, ...pipes] = (listSource(text) ?? text).split('|').map((part) => part.trim())
  if (pipes.length > 1 || pipes.some((pipe) => !projection(pipe))) return
  if (
    /^git +log +(?:-[1-9]\d? +)?(?:--format=(?:"%[Hh] %[Pps]"|'%[Hh] %[Pps]')|--oneline)(?: +HEAD)?$/.test(
      source
    )
  )
    return 'git'
  const tokens = literalArgs(
    source,
    /^(?:Get-Content|Select-String|Get-ChildItem|Get-Item|Test-Path|Resolve-Path) +/i.test(source)
  )
  if (!tokens?.length) return
  const [name, ...args] = tokens
  const tool = name.toLowerCase()
  if (tool === 'git') return localGit(args) ? 'git' : undefined
  if (tool === 'pwd' || tool === 'get-location') return args.length ? undefined : []
  const list = ['ls', 'dir', 'get-childitem'].includes(tool)
  const info = ['get-item', 'test-path', 'resolve-path'].includes(tool)
  const read = ['get-content', 'cat', 'head', 'tail'].includes(tool)
  const search = tool === 'select-string'
  if (tool === 'rg' || tool === 'grep') {
    if (tool === 'rg' && process.env.RIPGREP_CONFIG_PATH) return
    while (args.length && ['-n', '-F', '-i', '-l', '--fixed-strings', '--line-number'].includes(args[0]))
      args.shift()
    if (args[0] === '--') args.shift()
    if (!args.length || args.shift()!.startsWith('-')) return
    return fileTargets(args)
  }
  if (!list && !info && !read && !search) return
  let pattern = false
  const paths: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i].toLowerCase()
    if (tool === 'ls' && /^-[alh1]{1,4}$/.test(arg)) continue
    if (tool === 'get-childitem' && ['-file', '-directory', '-name', '-force'].includes(arg)) continue
    if (tool === 'get-content' || search) {
      if (tool === 'get-content' && arg === '-raw') continue
      if (arg === '-encoding' && args[i + 1]?.toLowerCase() === 'utf8') {
        i++
        continue
      }
      if (
        tool === 'get-content' &&
        ['-totalcount', '-first', '-tail'].includes(arg) &&
        /^\d{1,4}$/.test(args[i + 1])
      ) {
        i++
        continue
      }
    }
    if (search) {
      if (['-simplematch', '-casesensitive', '-list'].includes(arg)) continue
      if (arg === '-pattern' && !pattern && args[i + 1] && !args[i + 1].startsWith('-')) {
        pattern = true
        i++
        continue
      }
    }
    if ((tool === 'head' || tool === 'tail') && arg === '-n' && /^\d{1,4}$/.test(args[i + 1])) {
      i++
      continue
    }
    if (tool === 'test-path' && arg === '-pathtype' && /^(?:leaf|container|any)$/i.test(args[i + 1])) {
      i++
      continue
    }
    if ((tool.startsWith('get-') || info || search) && ['-literalpath', '-path'].includes(arg) && args[i + 1])
      continue
    if (arg.startsWith('-')) return
    paths.push(args[i])
  }
  if (search && !pattern) return
  if (read || search) return fileTargets(paths)
  if (!paths.length) return list ? [] : undefined
  const kind = list
    ? tool === 'get-childitem'
      ? 'listing'
      : 'list'
    : tool === 'test-path'
      ? 'exists'
      : 'metadata'
  return paths.map((path) => ({ path, kind }))
}

function queryShape(command: string) {
  const body = literalBody(command, true)
  const batch = body && readStatements(body)
  if (!batch) return
  const { dashboard, work, commands } = batch
  let git = false
  let search: string | undefined
  const targets: ReadTarget[] = []
  if (work) targets.push({ path: work, kind: 'exists' })
  for (const line of commands) {
    if (work && /^Test-Path +(?:-LiteralPath +)?\$work(?: +-PathType +Container)?$/i.test(line)) continue
    const path = grepTarget(line)
    if (path) {
      if (search) return
      git = true
      search = path
      continue
    }
    const request = query(line)
    if (!request) return
    if (request === 'git') git = true
    else targets.push(...request)
  }
  if (targets.length > 32) return
  return { git, targets, search, dashboard }
}

// A label describes the command grammar only. It never grants permission
// or records file names, search terms or the contents returned by the read.
export function queryLabel(command: string) {
  const shape = queryShape(command)
  if (shape)
    return shape.dashboard ? 'Maestro 업무 상태 조회' : shape.git ? '로컬 Git 조회' : '파일·폴더 조회'
}

function skillRead(path: string) {
  const skill = resolve(
    process.env.CODEX_HOME || join(homedir(), '.codex'),
    'skills/maestro-orchestrator/SKILL.md'
  )
  if (
    !isAbsolute(path) ||
    path.split(/[\\/]/).includes('..') ||
    resolve(path) !== skill ||
    /^[\\/]{2}/.test(path)
  )
    return false
  try {
    return realpathSync.native(skill) === skill && ordinaryText(skill, lstatSync(skill))
  } catch {
    return false
  }
}

// A directory search must not turn a listing exception into a content grant.
// Check even untracked children and keep the synchronous inspection bounded.
function searchable(root: string, path: string) {
  let remaining = 128
  let bytes = 4 * 1024 * 1024
  function visit(target: string): boolean {
    if (--remaining < 0 || !projectTarget(root, root, target, 'metadata')) return false
    const absolute = resolve(root, target)
    const stat = lstatSync(absolute)
    if (stat.isDirectory()) {
      const dir = opendirSync(absolute)
      try {
        for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
          if (!visit(join(target, entry.name))) return false
        }
        return true
      } finally {
        dir.closeSync()
      }
    }
    bytes -= stat.size
    return bytes >= 0 && ordinaryText(absolute, stat)
  }
  try {
    return visit(path)
  } catch {
    return false
  }
}

export function projectQuery(root: string, cwd: string, command: string) {
  const shape = queryShape(command)
  if (!shape) return
  const { git, targets, search, dashboard } = shape
  if (git && cwd !== root) return
  for (const { path, kind } of targets) {
    if (kind === 'read' && skillRead(path)) continue
    if (!projectTarget(root, cwd, path, kind)) return 'restricted'
  }
  if (search && !searchable(root, search)) return 'restricted'
  return git ? 'localGit' : dashboard ? 'dashboard' : 'local'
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
  if (!onlyKeys(permissions, ['fileSystem', 'network'])) return false
  const { fileSystem: fs, network } = permissions
  if (network != null && (!onlyKeys(network, ['enabled']) || network.enabled !== false)) return false
  if (!onlyKeys(fs, ['read', 'write', 'entries', 'globScanMaxDepth']) || fs.globScanMaxDepth != null)
    return false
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
