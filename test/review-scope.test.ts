import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { RunEvidence, commandLabel } from '../server/verification.ts'
import { messageOf } from '../server/policy.ts'
import { parseAssessment, schema, workerInstructions } from '../server/assessment.ts'
import { settingsFor } from '../server/policy.ts'
import { fake } from './fixture.ts'
import { defaults, ruleTitle } from '../src/types.ts'
import { evidenceLines } from '../src/review-evidence.ts'

function run(data: RunEvidence, command: string, output = '', extra: Record<string, unknown> = {}) {
  const item = {
    type: 'commandExecution',
    id: 'tool',
    command,
    aggregatedOutput: output,
    status: 'completed',
    exitCode: 0,
    ...extra,
  }
  data.add(item, messageOf(item, 'turn')!)
}
const scope = 'https://github.com/example/PRIVATE.git'
const read = 'git config --show-scope --get-urlmatch http.sslVerify ' + scope
const set = 'git config --local http.' + scope + '.sslVerify true'
const vite = [
  "@'",
  "import { build } from 'vite'",
  'await build({build:{emptyOutDir:false}})',
  "'@ | node --input-type=module",
].join('\n')
const output =
  'vite v7.3.8 building client environment for production...\ndist/index.html  0.53 kB\ndist/assets/PRIVATE.js  252 kB\n✓ built in 5.10s'
const summary = 'ℹ tests 4\nℹ pass 3\nℹ fail 0\nℹ skipped 1'
test('adjacent quoted PowerShell fragments preserve a Vite here-string and hide embedded examples', () => {
  // A single command argument displayed by Codex as consecutive quote groups.
  const prefix = 'pwsh.exe -NoProfile -Command '
  const encode = (s: string) =>
    s
      .split("'")
      .map((v) => "'" + v + "'")
      .join('"\'"')
  const data = new RunEvidence()
  run(data, prefix + encode("$ErrorActionPreference='Stop'\n" + vite), output)
  assert.equal(data.snapshot().checks[0].vite?.outputs[0], 'dist/index.html')
  const sample = prefix + encode("@'\ngit pull origin main\n'@ | node --input-type=module")
  assert.equal(commandLabel(sample), '')
  const merged =
    prefix +
    "'git switch main\nif($LASTEXITCODE){throw '" +
    '"' +
    "'error'}\ngit -c user.name=PRIVATE merge --no-ff local" +
    '"'
  assert.equal(commandLabel(merged), 'git merge')
})

test('test counters, explicit Windows skip, noEmit and Vite outputs have independent evidence', () => {
  const data = new RunEvidence()
  run(data, 'node --test', summary)
  run(
    data,
    'pwsh.exe -NoProfile -Command \'node node_modules/typescript/bin/tsc --noEmit\nif($LASTEXITCODE){throw "typecheck"}\n$tests = node --test test/*.test.ts\'',
    '﹣ PRIVATE # platform=win32\nℹ skipped 1\n' + summary
  )
  run(data, vite, output)
  const packet = data.snapshot()
  const [a, b, c] = packet.checks
  assert.equal(a.skipPlatform, undefined)
  assert.equal(b.skipPlatform, 'win32')
  assert.deepEqual(b.counts, a.counts)
  assert.equal(b.noEmit, 'passed')
  assert.equal(b.vite, undefined)
  assert.deepEqual(c.vite?.outputs, ['dist/index.html', 'dist/assets/*.js'])
  assert.match(evidenceLines(packet).join('\n'), /#3 Vite build.*빌드 완료/)
  assert.doesNotMatch(JSON.stringify(packet), /PRIVATE|LASTEXITCODE/)
})
test('scoped certificate writes and reads are distinct, root ignore metadata is visible, private keys are not', () => {
  const data = new RunEvidence()
  run(data, read, 'global\tfalse')
  run(data, set)
  run(data, 'git status --short --branch\n' + read, '## main\nlocal\ttrue')
  run(data, 'git config --get credential.helper', 'PRIVATE')
  run(
    data,
    'git config --show-scope --get-urlmatch http.sslVerify https://login@github.com/example/PRIVATE',
    'local true'
  )
  const item = {
    type: 'fileChange',
    status: 'completed',
    changes: ['.gitignore', '.env', '.git/config', '.ssh/id_rsa', 'secret.key'].map((path) => ({
      path: join(process.cwd(), path),
      kind: { type: 'update' },
      diff: '+PRIVATE',
    })),
  }
  data.add(item, messageOf(item, 'turn')!)
  const packet = data.snapshot()
  assert.deepEqual(
    packet.checks.map((c) => [c.sslVerify?.action, c.sslVerify?.scope, c.sslVerify?.enabled]),
    [
      ['read', 'global', false],
      ['set', 'local', true],
      ['read', 'local', true],
    ]
  )
  assert.deepEqual(
    packet.changes.map((c) => c.path),
    ['.gitignore']
  )
  assert.equal(packet.changes[0].file, 'present')
  assert.equal(packet.coverage?.filteredCommands, 2)
  assert.equal(packet.coverage?.filteredFiles, true)
  assert.doesNotMatch(JSON.stringify(packet), /login|PRIVATE|https:|credential|\.ssh|\.env|secret\.key/)
})
test('exit status, quoted examples, incomplete and foreign output do not prove specific results', () => {
  const data = new RunEvidence()
  assert.equal(commandLabel("@'\ngit pull origin main\n'@ | node --input-type=module"), '')
  run(data, 'tsc --noEmit\nWrite-Output ok')
  run(data, 'npm run build', 'PRIVATE')
  run(data, vite, output, { exitCode: 1, status: 'failed' })
  run(data, 'node --test', summary, { outputTruncated: true })
  run(data, 'node --test', summary, { cwd: join(process.cwd(), 'other') })
  run(data, read + '\nWrite-Output "local true"', 'local true')
  run(data, read, 'global false\nlocal true')
  const [first, ...rows] = data.snapshot().checks
  assert.equal(first.noEmit, 'invoked')
  for (const c of rows) {
    assert.equal(c.vite, undefined)
    assert.equal(c.sslVerify?.enabled, undefined)
    assert.deepEqual(c.counts, [])
  }
})
test('ignore comparison and restart waiting are projected without paths or process IDs', () => {
  const data = new RunEvidence()
  run(
    data,
    "$matched = @(git check-ignore --no-index -- $excluded $ordinary)\nif(Compare-Object $excluded $matched){throw 'mismatch'}",
    'git check-ignore: excluded 15 allowed 3'
  )
  run(
    data,
    "Write-Output ('scheduled PID 12345 active '+[bool]$monitor)",
    'scheduled PID 12345 active True\nWaiting for this dashboard to finish its work.'
  )
  const packet = data.snapshot()
  assert.deepEqual(packet.checks[0].ignored, { excluded: 15, allowed: 3 })
  assert.equal(packet.checks[1].restartWaiting, true)
  assert.doesNotMatch(JSON.stringify(packet), /12345|matched/)
})
test('a real local merge and matching main can resolve an inconclusive reviewer even without an approval event', () => {
  const data = new RunEvidence(process.cwd(), 'codex')
  const sha = 'a'.repeat(40)
  const check = () =>
    parseAssessment(
      JSON.stringify({
        sources: ['이력'],
        findings: [],
        summary: '검토',
        verification: [
          {
            proof: 'merge',
            target: sha,
            criterion: 'main 병합',
            evidence: '승인 기록 미포함',
            state: 'unverified',
          },
        ],
      }),
      defaults,
      'after',
      [],
      data.snapshot().checks
    )
  run(data, 'git log -1 --format="%H %P" HEAD', sha + ' ' + 'b'.repeat(40) + ' ' + 'c'.repeat(40))
  run(data, 'git push origin main', 'bbbbbbb..aaaaaaa  main -> main')
  assert.equal(check().verification[0].state, 'unverified')
  run(data, 'git ls-remote origin refs/heads/main', sha + '\trefs/heads/main')
  assert.equal(check().verification[0].state, 'passed')
  assert.deepEqual(data.snapshot().approvals, [])
  assert.match(evidenceLines(data.snapshot()).join('\n'), /#2 git push.*origin main.*aaaaaaa/)
  run(data, 'git push origin main', 'aaaaaaa..ddddddd  main -> main')
  assert.equal(check().verification[0].state, 'unverified')
})
test('the reviewer sees query completion but never its arguments, contents or simulated test totals', () => {
  const data = new RunEvidence()
  run(data, 'Get-Content docs/PRIVATE.md | Select-Object -First 3', 'PRIVATE_DATA\nℹ pass 90')
  run(data, 'Get-Content docs/OTHER.md', 'PRIVATE_FAILURE', { exitCode: 1, status: 'failed' })
  run(data, 'Get-Content docs/MIXED.md\nRemove-Item docs/MIXED.md', '')
  const packet = data.snapshot()
  assert.deepEqual(
    packet.checks.map((c) => [c.command, c.outcome, c.counts]),
    [
      ['파일·폴더 조회', 'completed exit 0', []],
      ['파일·폴더 조회', 'failed exit 1', []],
    ]
  )
  assert.equal(packet.coverage?.filteredCommands, 1)
  assert.doesNotMatch(JSON.stringify(packet), /PRIVATE|OTHER|MIXED|pass 90/)
})

test('rule numbers and ordering stay fixed when checks are re-enabled or suggested out of order', () => {
  const settings = settingsFor({ checks: ['validation', 'cost', 'goal', 'cost'] })
  assert.deepEqual(settings.checks?.map(ruleTitle), [
    '1. 목적이 불분명함',
    '4. 추가 비용 발생',
    '5. 핵심 결과 검증',
  ])
  assert.match(
    workerInstructions(settings),
    /1\. 목적이 불분명함[^\n]*\n4\. 추가 비용 발생[^\n]*\n5\. 핵심 결과 검증/
  )
  const findings = ['cost', 'goal'].map((code) => ({
    code,
    detail: '검토',
    question: '확인할까요?',
    options: [],
  }))
  const result = parseAssessment(
    JSON.stringify({ summary: '검토', sources: [], findings, verification: [] }),
    settings,
    'before'
  )
  assert.deepEqual(
    result.findings.map((f) => f.code),
    ['goal', 'cost']
  )
})

test('retired review categories cannot return through old settings or reviewer data', () => {
  assert.deepEqual(defaults.checks, ['goal', 'alternatives', 'conflict', 'cost', 'validation'])
  assert.deepEqual(settingsFor({ checks: ['privacy', 'goal', 'impact', 'ungrounded'] }).checks, [
    'goal',
    'cost',
  ])
  assert.deepEqual(settingsFor({ checks: ['ungrounded'] }).checks, defaults.checks)
  assert.throws(() => settingsFor({ checks: ['unknown'] }))
  const findings = ['ungrounded', 'privacy', 'impact'].map((code) => ({
    code,
    detail: '이전 사유',
    question: '질문',
    options: [],
  }))
  const raw = JSON.stringify({
    summary: '완료',
    sources: [],
    findings,
    verification: [{ criterion: '화면', state: 'passed', evidence: '열림' }],
  })
  assert.deepEqual(parseAssessment(raw, defaults, 'after').findings, [])
  assert.doesNotMatch(JSON.stringify(schema), /subject|excerpt|basis|ungrounded|privacy|impact/)
  assert.doesNotMatch(
    workerInstructions(defaults),
    /근거가 부족한 생성 내용|민감정보 포함|되돌리기 어려운 작업/
  )
})
test('dashboard loads existing settings and drops obsolete questions without starting any work', () => {
  const old = JSON.parse(
    JSON.stringify({
      settings: {
        ...defaults,
        policyVersion: 2,
        checks: ['goal', 'alternatives', 'conflict', 'ungrounded', 'impact', 'privacy', 'validation'],
      },
      projects: [],
      tasks: [
        {
          id: 'saved',
          title: '이전 업무',
          cwd: process.cwd(),
          status: 'review',
          managed: true,
          findings: [
            { code: 'privacy' },
            { code: 'ungrounded' },
            { code: 'impact' },
            { code: 'goal', question: '목표 확인' },
          ],
        },
      ],
    })
  )
  const { board, calls } = fake(old)
  const snapshot = board.snapshot()
  assert.equal(snapshot.focusedReviewAvailable, true)
  assert.deepEqual(snapshot.settings.checks, defaults.checks)
  assert.deepEqual(
    snapshot.tasks[0].findings?.map((f) => f.code),
    ['goal']
  )
  assert.equal(calls.length, 0)
})
