import { stripVTControlCharacters } from 'node:util'
import type { CommandEvidence } from '../src/review-evidence.ts'
import { unwrapCommand } from './git-observations.ts'

// Store fixed labels and bounded outputs only. In particular, URLs, arbitrary
// arguments, scripts, filenames, test titles and skip messages stay local.
const tools = [
  /^(?:npm|pnpm|yarn)(?:\.cmd)?\s+(?:run\s+)?(?:test|check|build|lint|typecheck)\b/i,
  /^node(?:\.exe)?\s+--test\b/i,
  /^(?:tsc|pytest|vitest|jest|playwright|vite build|dotnet test|cargo test|go test)\b/i,
  /^git(?:\.exe)?\s+(?:diff --check|status|ls-remote|rev-parse|rev-list|pull|push|merge|commit|tag|fetch|diff|check-ignore)\b/i,
  /^gh(?:\.exe)?\s+(?:release (?:view|create)|run view|pr merge)\b/i,
  /^(?:build|verify)\.ps1\b/i,
]
const setTls =
  /^git(?:\.exe)? config --local http\.(?:https:\/\/github\.com\/[\w.-]+\/[\w.-]+\.)?sslverify (true|false)$/i
const readTls =
  /^git(?:\.exe)? config --show-scope --get-urlmatch http\.sslverify https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/i
const typecheck = /^(?:tsc(?:\.cmd)?|node node_modules[\\/]typescript[\\/]bin[\\/]tsc) --noEmit$/
const test = /\b(?:test|pytest|vitest|jest|playwright)\b/i
const viteScript =
  /^[ \t]*import\s*\{\s*build\s*\}\s*from\s*['"]vite['"];?\s+await build\((?:\{build:\{emptyOutDir:false\}\})?\);?\s*['"]@\s*\|\s*node --input-type=module\s*$/m
// Codex can display one PowerShell argument as adjacent single- and
// double-quoted chunks. Reassemble only a complete literal, never evaluate it.
function scriptOf(raw: string) {
  const arg =
    /\b(?:pwsh|powershell)(?:\.exe)?"?\s+(?:(?:-NoProfile|-NonInteractive)\s+)*-Command\s+([\s\S]+)$/i.exec(
      raw
    )?.[1]
  if (arg && (arg.startsWith("'") || arg.startsWith('"'))) {
    const token = /'([^']*)'|"((?:[^"\\]|\\[\s\S])*)"/y
    let script = ''
    while (token.lastIndex < arg.length) {
      const part = token.exec(arg)
      if (!part) return unwrapCommand(raw) || raw
      script += part[1] ?? part[2].replace(/\\(["\\$\x60])/g, '$1')
    }
    return script
  }
  return unwrapCommand(raw) || raw
}

function linesOf(script: string) {
  // Examples inside a PowerShell here-string (e.g. testing git pull) are data.
  return script
    .replace(/@(['"])[ \t]*\r?\n[\s\S]*?(?:^\1@.*$|(?![\s\S]))/gm, '')
    .split(/\r?\n|;|&&|\|\|/)
    .map((line) => line.trim().replace(/^\$\w+\s*=\s*(?:@\()?/, ''))
    .filter(Boolean)
}

export function commandLabel(command: string) {
  const labels = new Set<string>()
  const script = scriptOf(command)
  for (const line of linesOf(script)) {
    const invocation = line
      .replace(
        /^(?:&\s+)?(?:node\s+|\.?[\\/])[\w.\\/-]*[\\/](?=(?:tsc|pytest|vitest|jest|playwright|build\.ps1|verify\.ps1)\b)/i,
        ''
      )
      .replace(/^git (?:-c user\.(?:name|email)=\S+ ){1,2}(?=merge |commit )/, 'git ')
    if (setTls.test(line) || readTls.test(line)) labels.add('git config http.sslVerify')
    else if (/^Start-Process .*['"]scripts\/service\.ts['"],\s*['"]apply-[a-z-]+['"]/.test(line))
      labels.add('Maestro restart request')
    else if (/^Write-Output \('scheduled PID \d+ active '.+\$monitor\b/.test(line))
      labels.add('Maestro restart monitor')
    else
      for (const tool of tools) {
        const match = tool.exec(invocation)
        if (match) labels.add(match[0].replace(/\s+/g, ' '))
      }
    if (labels.size >= 6) break
  }
  if (viteScript.test(script)) labels.add('Vite build')
  return [...labels].join(', ').slice(0, 150)
}

export function commandSignals(raw: string, label: string, output: string, ok: boolean) {
  const result: Partial<CommandEvidence> = {}
  const lines = linesOf(scriptOf(raw))
  const text = stripVTControlCharacters(output).replaceAll('\r\n', '\n').trim()
  const standalone = lines.length === 1
  const tsc = lines.findIndex((l) => typecheck.test(l))
  if (tsc >= 0) {
    const guarded = /^if\s*\(\$LASTEXITCODE(?: -ne 0)?\)\s*\{\s*throw\b/i.test(lines[tsc + 1] || '')
    result.noEmit = ok && (standalone || guarded) ? 'passed' : 'invoked'
  }
  if (test.test(label)) {
    const skips = text.split('\n').filter((line) => /# (?:SKIP\b|platform=win32)/i.test(line))
    const total = /^(?:ℹ|#)?\s*skipped (\d+)$/im.exec(text)
    if (
      total &&
      skips.length === Number(total[1]) &&
      skips.length &&
      skips.every((line) => /# (?:SKIP )?platform=win32$/i.test(line.trim()))
    )
      result.skipPlatform = 'win32'
  }
  if (
    ok &&
    /build/i.test(label) &&
    /^vite v[\d.]+ building .+production/m.test(text) &&
    /^✓ built in [\d.]+(?:ms|s)$/m.test(text)
  ) {
    const outputs = new Set<string>()
    for (const row of text.split('\n')) {
      const match = /^dist\/(?:index\.(html)|assets\/[\w.-]+\.(js|css|woff2))\s+[\d,.]+ kB/.exec(row)
      if (match) outputs.add(match[1] ? 'dist/index.html' : 'dist/assets/*.' + match[2])
    }
    result.vite = { outputs: [...outputs] }
  }
  if (standalone && setTls.test(lines[0])) {
    result.sslVerify = {
      action: 'set',
      scope: 'local',
      urlScoped: lines[0].includes('https://'),
      enabled: / true$/i.test(lines[0]),
    }
  }
  // A composite read may carry a single scoped row among other Git results.
  // Report its provenance separately from a standalone read-back.
  const reads = lines.filter((l) => readTls.test(l))
  if (reads.length === 1) {
    const values = [...text.matchAll(/^(local|global|system|command|worktree)[ \t]+(true|false)$/gm)]
    const exact =
      values.length === 1 &&
      (standalone
        ? values[0][0] === text
        : !lines.some((l) =>
            /^(?:echo|printf|cat\b)|(?:write-|out-).*(?:local|global|system|worktree|command)\s+(?:true|false)/i.test(
              l
            )
          ))
    result.sslVerify = {
      action: 'read',
      urlScoped: true,
      ...(ok && exact ? { scope: values[0][1], enabled: values[0][2] === 'true' } : {}),
    }
    if (!standalone) result.combined = true
  }
  if (ok && /\bgit check-ignore\b/i.test(label)) {
    const counts = /^git check-ignore: excluded (\d{1,6}) allowed (\d{1,6})$/m.exec(text)
    if (counts && lines.some((l) => /^if\s*\(Compare-Object \$excluded \$matched\)\s*\{\s*throw/.test(l)))
      result.ignored = { excluded: Number(counts[1]), allowed: Number(counts[2]) }
  }
  if (standalone && /^git(?:\.exe)? push origin main$/.test(lines[0])) {
    const ref = /^\s*[a-f0-9]{7,40}\.\.([a-f0-9]{7,40})\s+main -> main\s*$/m.exec(text)
    result.pushMain =
      ok && ref ? ref[1].slice(0, 12) : ok && /Everything up-to-date/.test(text) ? 'unchanged' : 'requested'
  }
  if (
    ok &&
    label.includes('Maestro restart monitor') &&
    /^scheduled PID \d+ active True$/m.test(text) &&
    /^Waiting for this dashboard to finish its work\.$/m.test(text)
  )
    result.restartWaiting = true
  return result
}
