import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdirSync, mkdtempDisposableSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { approvalLookup, decideApproval } from '../server/approvals.ts'
import { queryLabel } from '../server/approval-scope.ts'
import { typecheckPlan } from '../server/typecheck-approval.ts'
import { ready } from '../server/desktop.ts'
import type { Task } from '../src/types.ts'
import { fake } from './fixture.ts'

const powershell =
  '"' +
  join(
    process.env.ProgramFiles || 'C:\\Program Files',
    'WindowsApps',
    'OpenAI.CodexPrimaryRuntime.v26-1209-891-0_26.1209.891.0_x64__3k8sg7r9htsxt',
    'dependencies',
    'native',
    'powershell',
    'pwsh.exe'
  ).replaceAll('\\', '\\\\') +
  '" -NoProfile -Command '
const windows = process.platform === 'win32'
const wrapped = (cmd: string) => (windows ? powershell + '"' + cmd.replaceAll('"', '\\"') + '"' : cmd)
const sources = [
  'src/PromptEditor.tsx',
  'src/Detail.tsx',
  'src/Results.tsx',
  'src/panels.css',
  'src/types.ts',
  'package.json',
  'server/board.ts',
  'server/assessment.ts',
  'server/verification.ts',
  'server/file-review.ts',
  'scripts/service.ts',
]
const files = sources
  .map((path) => "Write-Output '<<<" + path + ">>>'\nGet-Content -LiteralPath '" + path + "' -Encoding UTF8")
  .join('\n')
const tools = [
  'Get-ChildItem src -Name',
  'Get-ChildItem test -Name',
  'Get-ChildItem -LiteralPath .local -File | Select-Object Name,Length',
  'Get-ChildItem -LiteralPath Maestro -Directory | Sort-Object LastWriteTime -Descending | Select-Object -First 5 -ExpandProperty Name',
  "git grep -n -E 'PromptEditor|<textarea|<Markdown|prompt-editor|prompt-preview' -- src",
  'Get-Command node,msedge,chrome -ErrorAction SilentlyContinue | Select-Object Name,Source',
  "Test-Path 'node_modules/playwright'",
].join('\n')

function workspace(ctx: TestContext) {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'maestro-reads-'))
  ctx.after(() => temp.remove())
  const cwd = realpathSync.native(temp.path)
  for (const dir of ['src', 'test', 'server', 'scripts', '.local', 'node_modules', 'Maestro'])
    mkdirSync(join(cwd, dir))
  for (const path of sources) writeFileSync(join(cwd, path), 'example')
  const t = { cwd, access: 'read-only', approvalMode: 'delegate' } as Task
  const { rpc } = fake()
  const decide = async (command: string, extra = {}) => {
    const method = 'item/commandExecution/requestApproval'
    const params = { command, cwd, itemId: 'request', ...extra }
    const plan = decideApproval(t, method, params)!
    const lookup = await approvalLookup(rpc, t, params, plan)
    return lookup
      ? decideApproval(t, method, params, undefined, undefined, lookup.git, lookup.typecheck)!
      : plan
  }
  return { cwd, decide, t }
}
test('quoted file banners do not turn content reads into redirects or authorize other operations', async (ctx) => {
  const { decide, t } = workspace(ctx)
  assert.equal((await decide(wrapped(files))).action, 'allow')
  assert.equal(queryLabel(wrapped(files)), '파일·폴더 조회')
  for (const command of [
    files + '\nRemove-Item src',
    files.replace('<<<', '<<<$(Get-Content .env)'),
    files.replace(">>>'", ">>>' > output.txt"),
    files + '\nGet-Content .local/private.json',
    files + '\nGet-Content node_modules/example/package.json',
    files + '\nWrite-Output "$env:USERPROFILE"',
  ])
    assert.equal((await decide(wrapped(command))).action, 'ask')
  assert.equal(
    (await decide(wrapped(files), { additionalPermissions: { network: { enabled: true } } })).action,
    'ask'
  )
  t.approvalMode = 'manual'
  assert.equal((await decide(wrapped(files))).action, 'ask')
})
test('directory metadata, command discovery and git grep require safe files and repository settings', async (ctx) => {
  const { decide, cwd } = workspace(ctx)
  const git = (...args: string[]) => execFileSync('git', args, { cwd, windowsHide: true })
  ctx.mock.property(process, 'env', {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(cwd, 'no-global'),
  })
  git('init', '-q')
  assert.equal((await decide(wrapped(tools))).action, 'allow')
  for (const command of [
    tools.replace('-- src', '-- ../src'),
    tools.replace('-- src', '-- .local'),
    tools.replace('-E', '-E --open-files-in-pager'),
    tools.replace('Select-Object -First 5', 'Set-Content other'),
    tools.replace('|<textarea', "|<textarea' | Out-File log #"),
    tools.replace('Name,Source', 'Name,Source | Invoke-Expression'),
    tools.replace('.local -File', '.local/private -File'),
  ])
    assert.equal((await decide(wrapped(command))).action, 'ask', command)
  git('config', 'pager.grep', 'custom')
  assert.equal((await decide(wrapped(tools))).action, 'ask')
  git('config', '--unset', 'pager.grep')
  writeFileSync(join(cwd, 'src', '.env'), '')
  assert.equal((await decide(wrapped(tools))).action, 'ask')
})

const stateBody = (skill: string) =>
  [
    "$origin='http://127.0.0.1:4317'",
    "$s=Invoke-RestMethod -Uri \"$origin/api/state\" -Headers @{'X-Maestro'='1';'Origin'=$origin} -TimeoutSec 6",
    "$tasks=@($s.tasks | Where-Object { $_.cwd -eq (Get-Location).Path -and ($_.title -like '*예시 업무*' -or $_.status -eq 'running')})",
    "Write-Output ('workspace '+($s.home -eq (Get-Location).Path)+' repairs '+[bool]$s.scopedRepairsAvailable+' running '+@($s.tasks | Where-Object {$_.status -eq 'running'}).Count)",
    'foreach($t in $tasks){',
    "Write-Output ($t.status+' '+$t.work.folder+' '+$t.work.stage)",
    "$t.work.verification | Where-Object {$_.state -eq 'unverified'} | Select-Object criterion,evidence,state | ConvertTo-Json",
    "$t.findings | Where-Object {$_.code -eq 'unverified'} | Select-Object code,detail | ConvertTo-Json",
    '}',
    "Get-Content -LiteralPath '" + skill + "' -Encoding utf8",
    "Test-Path -LiteralPath 'Maestro\\2026-01-01_120000_예시_업무_0123456789ab\\work' -PathType Container",
  ].join('\n')

test(
  'only scoped loopback state, projected findings and the exact installed skill qualify',
  { skip: !windows },
  async (ctx) => {
    const { decide, cwd } = workspace(ctx)
    const home = join(cwd, '.codex')
    ctx.mock.property(process, 'env', { ...process.env, CODEX_HOME: home, PORT: '4317' })
    const folder = join(home, 'skills', 'maestro-orchestrator')
    mkdirSync(folder, { recursive: true })
    const skill = join(folder, 'SKILL.md')
    writeFileSync(skill, 'instructions')
    const state = stateBody(skill)
    const alternate = "'" + state.replace(/'([^']*)'/g, "'\"'$1'\"'") + "'"
    assert.equal((await decide(powershell + alternate)).action, 'allow')
    assert.equal((await decide(wrapped(state))).action, 'allow')
    assert.equal(queryLabel(wrapped(state)), 'Maestro 업무 상태 조회')
    for (const cmd of [
      state.replace('127.0.0.1', 'example.org'),
      state.replace('4317', '4318'),
      state.replace('api/state', 'api/stop'),
      state.replace('-Uri', '-Method POST -Uri'),
      state.replace('-TimeoutSec', '-OutFile output.txt -TimeoutSec'),
      state.replace('criterion,evidence,state', '*'),
      state.replace('$t.work.folder', '$t.queue'),
      state.replace('$_.cwd', '$_.id'),
      state.replace('foreach', 'Write-Output $s\nforeach'),
      state.replace('SKILL.md', 'other.md'),
      state.replace('SKILL.md', '..\\SKILL.md'),
      state.replace('ConvertTo-Json', 'ConvertTo-Json | Set-Content out.txt'),
      state.replace('Get-Location', 'Get-Content .env'),
      state + '\nInvoke-RestMethod https://example.org',
    ])
      assert.equal((await decide(wrapped(cmd))).action, 'ask', cmd)
    writeFileSync(skill, '-----BEGIN PRIVATE KEY-----')
    assert.equal((await decide(wrapped(state))).action, 'ask')
    const server = createServer()
    ctx.after(() => {
      server.close()
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const origin = new URL(
      ready(
        server,
        () => false,
        () => {}
      )
    ).origin
    const read = state.split('\n').slice(0, 2).join('\n')
    assert.equal((await decide(wrapped(read.replace('http://127.0.0.1:4317', origin)))).action, 'allow')
    const other = origin.endsWith(':4317') ? read.replace('4317', '4318') : read
    assert.equal((await decide(wrapped(other))).action, 'ask')
  }
)

test(
  'a type check needs the exact guarded invocation and a successful local binary lookup',
  { skip: !windows },
  async (ctx) => {
    const { cwd, t, decide } = workspace(ctx)
    const script = [
      "$work=[IO.Path]::GetFullPath('Maestro\\지금_업무\\work')",
      '$env:TEMP=$work',
      '$env:TMP=$work',
      "$env:NODE_DISABLE_COMPILE_CACHE='1'",
      '$OutputEncoding=[Text.UTF8Encoding]::new($false)',
      "$prev=[IO.Path]::GetFullPath('Maestro\\이전_업무\\work')",
      "$runtime=Join-Path $prev 'inline-node\\node.exe'",
      "if((Get-AuthenticodeSignature -FilePath $runtime).Status -ne 'Valid'){throw 'runtime signature'}",
      '& $runtime node_modules/typescript/bin/tsc --noEmit',
    ].join('\n')
    const command = powershell + "'" + script.replace(/'([^']*)'/g, "'\"'$1'\"'") + "'"
    const params = { itemId: 'a', command, cwd }
    const method = 'item/commandExecution/requestApproval'
    const proven = (command: string) =>
      decideApproval(t, method, { ...params, command }, undefined, undefined, undefined, command)!
    assert.equal(proven(command).action, 'ask')
    t.access = 'workspace-write'
    assert.equal(decideApproval(t, method, params)?.verifyTypecheck, true)
    assert.equal(proven(command).action, 'allow')
    assert.equal((await decide(command)).action, 'ask')
    mkdirSync(join(cwd, 'Maestro', '지금_업무', 'work'), { recursive: true })
    const folder = join(cwd, 'Maestro', '이전_업무', 'work', 'inline-node')
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'node.exe'), 'invalid')
    writeFileSync(
      join(cwd, 'tsconfig.json'),
      JSON.stringify({ include: ['src'], compilerOptions: { noEmit: true } })
    )
    assert.equal((await decide(command, { reason: 'runtime signature valid' })).action, 'ask')
    assert.equal((await decide(command, { verifiedTypecheck: command })).action, 'ask')
    assert.equal(
      decideApproval(t, method, params, undefined, undefined, undefined, command + ' ')?.action,
      'ask'
    )
    for (const line of [
      script.replace('TEMP', 'PATH'),
      script.replace('이전_업무', '..'),
      script.replace('inline-node', '..'),
      script.replace('node.exe', 'other.exe'),
      script.replace('-ne', '-eq'),
      script.replace('--noEmit', '--noEmit false'),
      script.replace('bin/tsc', 'bin/other'),
      script + '; Get-Content .env',
      script + ' --generateTrace out',
      script.replace('throw', 'Write-Output'),
    ]) {
      assert.equal(typecheckPlan(wrapped(line)), undefined)
      assert.equal(proven(wrapped(line)).action, 'ask')
    }
  }
)

const versions = [
  "'$work=[IO.Path]::GetFullPath('\"'Maestro\\\\2026-01-01_120000_예시_업무_0123456789ab\\\\work')",
  '"\'$env:TEMP=$work',
  '$env:TMP=$work',
  "$env:NODE_DISABLE_COMPILE_CACHE='\"'1'",
  '"\'$OutputEncoding=[Text.UTF8Encoding]::new($false)',
  'Test-Path -LiteralPath $work',
  'Get-Location',
  'Get-ChildItem -Name',
  'node -v',
  'npm.cmd -v',
  'Get-ChildItem node_modules -Name | Where-Object {$_ -match "tiptap|prosemirror|lexical|slate|codemirror|milkdown|markdown|mdast|quill|playwright"}',
  "Get-ChildItem Maestro -Directory | Sort-Object Name -Descending |Select-Object -First 3 -ExpandProperty Name'",
].join('\n')
test(
  'temporary work setup, version output and module name filtering with Codex quoting',
  { skip: !windows },
  async (ctx) => {
    const { decide } = workspace(ctx)
    assert.equal((await decide(powershell + versions)).action, 'allow')
    for (const cmd of [
      versions.replace('Maestro', '..'),
      versions.replace('TEMP', 'PATH'),
      versions.replace('$work\n', '$env:USERPROFILE\n'),
      versions.replace('node -v', 'node -e test'),
      versions.replace('npm.cmd -v', 'npm.cmd install'),
      versions.replace('tiptap', '$(Get-Content .env)'),
      versions.replace('$_ -match', 'Remove-Item $_; $_ -match'),
      versions.replace('node_modules -Name', 'node_modules -Recurse -Name'),
      versions + '; Remove-Item test',
    ])
      assert.equal((await decide(powershell + cmd)).action, 'ask', cmd)
  }
)
