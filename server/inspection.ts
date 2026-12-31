import { dashboardOrigin } from './desktop.ts'

// Decode the displayed -Command argument only for a recognized PowerShell
// executable. Codex can alternate adjacent single and double quoted segments.
export function displayedScript(arg: string) {
  if (!/^["']/.test(arg)) return arg
  const segment = /'([^']*)'|"((?:[^"\\]|\\[\s\S])*)"/y
  let script = ''
  while (segment.lastIndex < arg.length) {
    const match = segment.exec(arg)
    if (!match) return
    script += match[1] ?? match[2].replace(/\\"/g, '"')
  }
  return script
}

// Only the Maestro loopback GET and fixed projections qualify. Parse each
// statement in order. Never run the script or rely on its approval description.
function dashboardLines(lines: string[]) {
  const origin = /^\$origin *= *'(http:\/\/127\.0\.0\.1:\d{1,5})'$/i.exec(lines[0])
  if (!origin) return 0
  if (
    origin[1] !== dashboardOrigin() ||
    !/^\$s *= *Invoke-RestMethod +(?:-Method +Get +)?-Uri +"\$origin\/api\/state" +-Headers +@\{ *'X-Maestro' *= *'1' *; *'Origin' *= *\$origin *\} +-TimeoutSec +[1-9]\d?$/i.test(
      lines[1]
    )
  )
    return -1
  let i = 2
  const filter =
    /^\$tasks *= *@\(\$s\.tasks *\| *Where-Object *\{ *\$_\.cwd +-eq +\(Get-Location\)\.Path(?: +-and +\(\$_\.title +-like +'[\p{L}\p{N} _.*-]{1,100}' +-or +\$_\.status +-eq +'running'\))? *\}\)$/iu
  const scoped = filter.test(lines[i])
  if (scoped) i++
  const status = /^Write-Output +\((.+)\)$/i.exec(lines[i])
  if (status) {
    const fields = status[1].split('+').map((s) => s.trim())
    if (
      !fields.every(
        (field) =>
          /^'[a-z0-9 ._-]+'$/i.test(field) ||
          /^\(\$s\.home +-eq +\(Get-Location\)\.Path\)$/i.test(field) ||
          /^\[bool\]\$s\.[a-z]+Available$/i.test(field) ||
          /^@\(\$s\.tasks *\| *Where-Object *\{ *\$_\.status +-eq +'running' *\}\)\.Count$/i.test(field)
      )
    )
      return -1
    i++
  }
  if (scoped && /^foreach *\(\$t +in +\$tasks\) *\{$/i.test(lines[i])) {
    i++
    while (i < lines.length && lines[i] !== '}') {
      const output = /^Write-Output +\((.+)\)$/i.exec(lines[i])
      if (output) {
        if (
          !output[1]
            .split('+')
            .every((s) => /^(?:\$t\.(?:status|work\.(?:stage|folder))|'[ -]+')$/i.test(s.trim()))
        )
          return -1
      } else if (
        !/^\$t\.(?:work\.verification|findings) *\| *Where-Object *\{ *\$_\.(?:state|code) +-eq +'unverified' *\} *\| *Select-Object +(?:criterion, *evidence, *state|code, *detail) *\| *ConvertTo-Json$/i.test(
          lines[i]
        )
      )
        return -1
      i++
    }
    if (lines[i++] !== '}') return -1
  }
  return i
}

const workPath = /^\$work *= *\[IO\.Path\]::GetFullPath\('(Maestro[\\/]+[\p{L}\p{N}_ -]+[\\/]+work)'\)$/iu
const workSettings = [
  /^\$env:(?:TEMP|TMP) *= *\$work$/i,
  /^\$env:NODE_DISABLE_COMPILE_CACHE *= *'1'$/i,
  /^\$OutputEncoding *= *\[Text\.UTF8Encoding\]::new\(\$false\)$/i,
]

export function readStatements(body: string) {
  const lines = body
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
  if (!lines.length || lines.length > 32) return
  let start = process.platform === 'win32' ? dashboardLines(lines) : 0
  if (start < 0) return
  const dashboard = start > 0
  const work = process.platform === 'win32' && workPath.exec(lines[start])
  if (work) {
    start++
    while (start < lines.length && workSettings.some((pattern) => pattern.test(lines[start]))) start++
  }
  const commands = lines
    .slice(start)
    .flatMap((line) => line.split(/;|&&/))
    .map((s) => s.trim())
    .filter(Boolean)
  if ((!start && !commands.length) || start + commands.length > 32) return
  return { dashboard, work: work ? work[1] : undefined, commands }
}

// Single-quoted literal alternatives only. No options, pathspec magic, shell
// expressions or regular-expression programs in the user-supplied pattern.
const grep =
  /^git +grep +(?:-n +)?-E +'(?!-)[\p{L}\p{N}_ .<>/-]+(?:\|[\p{L}\p{N}_ .<>/-]+)*' +-- +([\p{L}\p{N}_][\p{L}\p{N}_./-]*)$/u
export function grepTarget(line: string) {
  return grep.exec(line)?.[1]
}

export function displayOnly(line: string) {
  return (
    /^Write-Output +(?:'[\p{L}\p{N} ._:/\\<>-]+'|"[\p{L}\p{N} ._:/\\<>-]+")$/iu.test(line) ||
    /^Get-Command +[a-z][\w.-]*(?:, *[a-z][\w.-]*)*(?: +-ErrorAction +SilentlyContinue)?(?: *\| *Select-Object +Name, *Source)?$/i.test(
      line
    )
  )
}

// A pipe inside this restricted quoted pattern is data, not another stage.
export function listSource(line: string) {
  const list = /^(Get-ChildItem +[^|]+?) *\| *(.+)$/i.exec(line)
  if (!list) return
  if (
    /^Sort-Object +(?:Name|LastWriteTime|Length)(?: +-Descending)? *\| *Select-Object +-(?:First|Last) +\d{1,4}(?: +-ExpandProperty +Name)?$/i.test(
      list[2]
    ) ||
    (/ -Name(?: |$)/i.test(list[1]) &&
      /^Where-Object *\{ *\$_ +-match +(?:"[\w.|-]+"|'[\w.|-]+') *\}$/i.test(list[2]))
  )
    return list[1]
}
