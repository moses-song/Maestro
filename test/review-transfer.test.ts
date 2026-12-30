import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { RunEvidence } from '../server/verification.ts'
import { verifyOperation } from '../server/git-observations.ts'
import { messageOf } from '../server/policy.ts'
import { evidenceLines } from '../src/review-evidence.ts'

const sha = 'a'.repeat(40),
  first = 'b'.repeat(40),
  second = 'c'.repeat(40)
const log = 'git log -1 --format="%H %P" HEAD'
const refs = 'git ls-remote origin refs/heads/main'
const release = 'gh release view v1.2.3 --json tagName,isDraft,isPrerelease,publishedAt,assets'
const published = {
  tagName: 'v1.2.3',
  isDraft: false,
  isPrerelease: false,
  publishedAt: '2025-02-01T02:03:04Z',
  assets: [{ state: 'uploaded', name: 'PRIVATE' }, { state: 'new' }],
  body: 'PRIVATE',
}
const ci = 'gh run view 123 --json databaseId,headSha,status,conclusion'
const run = { databaseId: 123, headSha: sha, status: 'completed', conclusion: 'success', title: 'PRIVATE' }
function execute(data: RunEvidence, command: string, output: string | object, exitCode = 0) {
  const item = {
    type: 'commandExecution',
    command,
    exitCode,
    status: exitCode ? 'failed' : 'completed',
    aggregatedOutput: typeof output === 'string' ? output : JSON.stringify(output),
  }
  data.add(item, messageOf(item, 't')!)
}

test('a long execution retains independent merge, remote, CI, release and test observations without raw output', () => {
  const data = new RunEvidence()
  execute(data, log, sha + ' ' + first + ' ' + second)
  execute(data, refs, sha + '\trefs/heads/main\n' + first + '\trefs/heads/PRIVATE')
  execute(data, ci, run)
  execute(data, release, published)
  execute(data, 'npm test', 'ℹ tests 8\nℹ pass 8\nℹ fail 0\nPRIVATE')
  for (let i = 0; i < 160; i++) execute(data, 'git status', 'PRIVATE')
  const record = data.snapshot()
  assert.equal(record.partial, true)
  assert.equal(record.checks.length, 24)
  assert.equal(record.checks[3].release?.uploaded, 1)
  assert.ok(record.checks.some((c) => c.counts.includes('pass 8')))
  assert.doesNotMatch(JSON.stringify(record), /PRIVATE|gh release view|--json/)
  assert.match(evidenceLines(record).join('\n'), /v1\.2\.3 게시/)
  for (const result of [
    verifyOperation('merge', sha, record.checks),
    verifyOperation('ci', '123', record.checks),
    verifyOperation('release', 'v1.2.3', record.checks),
  ]) {
    assert.match(result!, /실행 #/)
  }
})
test('a matching tag alone proves neither a merge nor publication; renewed, contradictory results take precedence', () => {
  const data = new RunEvidence()
  execute(data, 'git ls-remote origin', sha + '\trefs/heads/main\n' + sha + '\trefs/tags/v1.2.3')
  execute(data, log, sha + ' ' + first)
  execute(data, ci, run)
  for (const proof of ['merge', 'release'] as const)
    assert.equal(
      verifyOperation(proof, proof === 'merge' ? sha : 'v1.2.3', data.snapshot().checks),
      undefined
    )
  execute(data, log, sha + ' ' + first + ' ' + second)
  execute(data, refs, second + '\trefs/heads/main')
  execute(data, release, published)
  execute(data, release, { ...published, isDraft: true })
  execute(data, ci, { ...run, conclusion: 'failure' })
  const { checks } = data.snapshot()
  assert.equal(verifyOperation('merge', sha, checks), undefined)
  assert.equal(verifyOperation('ci', '123', checks), undefined)
  assert.equal(verifyOperation('release', 'v1.2.3', checks), undefined)
  execute(data, release, published)
  assert.equal(verifyOperation('release', 'v1.2.4', data.snapshot().checks), undefined)
})
test('only successful standalone reads can corroborate a GitHub release, and JSON, tags and status must agree', () => {
  for (const [command, result, code] of [
    ['echo "' + release + '"', published, 0],
    ['echo ok; ' + release, published, 0],
    [release + ' | echo other', published, 0],
    [release, published, 1],
    [release, 'NOTE\n' + JSON.stringify(published), 0],
    [release, { ...published, tagName: 'v1.2.7' }, 0],
    [release, { ...published, publishedAt: null }, 0],
    [release, { ...published, isPrerelease: true }, 0],
    [release, { ...published, isDraft: undefined }, 0],
    [
      'gh api repos/org/app/releases/tags/v1.2.3',
      { ...published, html_url: 'https://github.com/org/other/releases/tag/v1.2.3' },
      0,
    ],
  ] as const) {
    const data = new RunEvidence()
    execute(data, command, result, code)
    assert.equal(verifyOperation('release', 'v1.2.3', data.snapshot().checks), undefined, command)
  }
})
test('newer main needs ancestry proof for the exact two commits', () => {
  const data = new RunEvidence()
  execute(data, "/bin/bash -lc '" + log + "'", sha + ' ' + first + ' ' + second)
  execute(data, refs, first + '\trefs/heads/main')
  const state = () => (verifyOperation('merge', sha, data.snapshot().checks) ? 'passed' : 'unverified')
  assert.equal(state(), 'unverified')
  execute(data, 'git merge-base --is-ancestor ' + sha + ' ' + second, '')
  assert.equal(state(), 'unverified')
  execute(data, 'git merge-base --is-ancestor ' + sha + ' ' + first, '', 1)
  assert.equal(state(), 'unverified')
  execute(data, 'git merge-base --is-ancestor ' + sha + ' ' + first, '')
  assert.equal(state(), 'passed')
  execute(data, refs, 'd'.repeat(40) + '\trefs/heads/main')
  assert.equal(state(), 'unverified')
})
test('a later failed read cannot reuse an older success or borrow from another workspace', () => {
  const data = new RunEvidence()
  execute(data, release, published)
  execute(data, release, 'failed', 1)
  execute(data, ci, run)
  execute(data, ci, '{}')
  const item = {
    type: 'commandExecution',
    cwd: join(process.cwd(), 'elsewhere'),
    command: release,
    exitCode: 0,
    status: 'completed',
    aggregatedOutput: JSON.stringify(published),
  }
  data.add(item, messageOf(item, 't')!)
  assert.equal(verifyOperation('ci', '123', data.snapshot().checks), undefined)
  assert.equal(verifyOperation('release', 'v1.2.3', data.snapshot().checks), undefined)
})

test('tag lookups do not replace remote main and final command output wins over streaming', () => {
  const data = new RunEvidence()
  execute(data, log, sha + ' ' + first + ' ' + second)
  execute(data, refs, sha + '\trefs/heads/main')
  execute(data, 'git ls-remote origin refs/tags/v1.2.3', first + '\trefs/tags/v1.2.3')
  assert.ok(verifyOperation('merge', sha, data.snapshot().checks))
  const item = {
    type: 'commandExecution',
    id: 's',
    command: release,
    exitCode: 0,
    status: 'completed',
    aggregatedOutput: JSON.stringify({ ...published, isDraft: true }),
  }
  data.appendOutput(item, JSON.stringify(published))
  data.add(item, messageOf(item, 't')!)
  assert.equal(verifyOperation('release', 'v1.2.3', data.snapshot().checks), undefined)
})

test('PowerShell and GitHub API responses are projected to bounded allowlisted fields', () => {
  const data = new RunEvidence()
  const base = 'https://github.com/org/app/'
  execute(
    data,
    'powershell.exe -NoProfile -Command "git ls-remote origin refs/heads/main"',
    sha + '\trefs/heads/main'
  )
  execute(data, 'gh api repos/org/app/commits/' + sha, {
    html_url: base + 'commit/' + sha,
    sha,
    parents: [{ sha: first }, { sha: second }],
    author: 'PRIVATE',
  })
  execute(
    data,
    "Invoke-RestMethod -Uri 'https://api.github.com/repos/org/app/releases/tags/v1.2.3' | ConvertTo-Json -Depth 5 -Compress",
    {
      html_url: base + 'releases/tag/v1.2.3',
      tag_name: 'v1.2.3',
      published_at: published.publishedAt,
      draft: false,
      prerelease: false,
      assets: published.assets,
    }
  )
  execute(data, 'curl -fsSL https://api.github.com/repos/org/app/actions/runs/123', {
    html_url: base + 'actions/runs/123',
    id: 123,
    head_sha: sha,
    status: 'completed',
    conclusion: 'success',
    env: 'PRIVATE',
  })
  const { checks } = data.snapshot()
  assert.ok(verifyOperation('merge', sha, checks))
  assert.ok(verifyOperation('ci', '123', checks))
  assert.ok(verifyOperation('release', 'v1.2.3', checks))
  assert.doesNotMatch(JSON.stringify(data.snapshot()), /PRIVATE|org\/app|api\.github/)
})
test('file observations have a hard limit, ignore failed edits and hide sensitive, external and scratch paths', () => {
  const data = new RunEvidence()
  const add = (path: string, status = 'completed') => {
    const item = {
      type: 'fileChange',
      status,
      changes: [{ path, kind: { type: 'update' }, diff: '-PRIVATE\n+SECRET' }],
    }
    data.add(item, messageOf(item, 't')!)
  }
  for (const path of [
    '.env',
    'keys.pem',
    'secrets.json',
    'config/password.txt',
    'other@private.com',
    'Maestro/test/work/source.txt',
    '../outside.txt',
    join(process.cwd(), '..', 'neighbor', 'outside.txt'),
  ])
    add(path)
  add('failed.txt', 'failed')
  add('src/types.ts')
  for (let i = 0; i < 70; i++) add('src/missing' + i + '.ts')
  const packet = data.snapshot()
  assert.equal(packet.changes.length, 48)
  assert.equal(packet.partial, true)
  assert.equal(packet.changes[0].file, 'present')
  assert.equal(packet.changes[0].lines, '+1 −1')
  assert.doesNotMatch(
    JSON.stringify(packet),
    /PRIVATE|SECRET|\.env|keys\.pem|secrets|password|@private|source.txt|outside|failed.txt/
  )
})
