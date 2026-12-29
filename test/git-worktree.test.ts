import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { RunEvidence, verificationFor } from '../server/verification.ts'
import { gitObservation } from '../server/git-observations.ts'
import { pullVerdict } from '../server/git-worktree.ts'
import { messageOf } from '../server/policy.ts'
import { evidenceLines } from '../src/review-evidence.ts'
import { commandResult } from '../server/claude.ts'

const pull = 'git pull --ff-only origin main'
const fast = 'Updating 1234abc..4567def\nFast-forward\n 1 file changed, 2 insertions(+)'
const status = 'git status --short --branch'
const clean = '## main...origin/main'
const add = (data: RunEvidence, command: string, output: string, exitCode = 0, extra: object = {}) => {
  const item = {
    type: 'commandExecution',
    command,
    aggregatedOutput: output,
    exitCode,
    status: exitCode ? 'failed' : 'completed',
    ...extra,
  }
  data.add(item, messageOf(item, 'turn')!)
}
const verdict = (data: RunEvidence) => pullVerdict(data.snapshot().checks, 'main')
test('pull outcomes require an actual later status, not a prior status, raw exit code or another workspace', () => {
  const data = new RunEvidence()
  add(data, status, clean)
  add(data, pull, fast)
  assert.equal(verdict(data).state, 'unverified')
  add(data, status, '')
  assert.equal(verdict(data).state, 'unverified')
  add(data, status, clean, 0, { cwd: join(process.cwd(), 'other') })
  assert.equal(verdict(data).state, 'unverified')
  add(data, status, '## main\n M private.txt\n?? .env')
  assert.equal(verdict(data).state, 'passed')
  assert.match(verdict(data).evidence, /미해결 충돌 0건/)
  assert.doesNotMatch(JSON.stringify(data.snapshot()), /private|\.env/)
  add(data, status, clean, 1)
  assert.equal(verdict(data).state, 'unverified')
  add(data, pull, '')
  add(data, status, clean)
  assert.equal(verdict(data).state, 'unverified')
})
test('long status distinguishes pending changes, unmerged paths and inconclusive output', () => {
  for (const [output, state] of [
    ['nothing to commit, working tree clean', 'clean'],
    ['Changes not staged for commit:\n  modified: PRIVATE', 'changes'],
    ['Changes to be committed:\n  new file: PRIVATE\nUnmerged paths:\n both modified: PRIVATE', 'conflict'],
    ['unrecognized result', 'unknown'],
  ]) {
    const observation = gitObservation('git status', 'On branch main\n' + output, true)
    assert.equal(observation?.status?.state, state)
    assert.doesNotMatch(JSON.stringify(observation), /PRIVATE/)
  }
})
test('merge, rebase and autostash conflicts override both success text and zero exit', () => {
  for (const [result, exit] of [
    ['CONFLICT (content): Merge conflict in PRIVATE', 1],
    ['Automatic merge failed; fix conflicts and then commit the result.', 1],
    [fast + '\nApplying autostash resulted in conflicts.', 0],
    ['error: could not apply 1234567... PRIVATE', 1],
  ] as const) {
    const data = new RunEvidence()
    add(data, pull, result, exit)
    add(data, status, clean)
    assert.equal(verdict(data).state, 'failed')
    assert.match(verdict(data).evidence, /충돌 발생/)
    assert.doesNotMatch(JSON.stringify(data.snapshot()), /PRIVATE/)
  }
  const merge = gitObservation('git merge --no-ff release/0.2.7', "Merge made by the 'ort' strategy.", true)
  assert.equal(merge?.update?.result, 'merged')
  assert.equal(merge?.commit, undefined)
})
test('each unmerged porcelain code fails the planned check even when a reviewer reports success', () => {
  for (const code of ['UU', 'AU', 'UA', 'UD', 'DU', 'AA', 'DD']) {
    const data = new RunEvidence()
    add(data, pull, fast)
    add(data, status, clean + '\n' + code + ' SECRET.txt')
    const criterion = 'pull 결과 확인'
    const results = verificationFor(
      [{ criterion, proof: 'general', state: 'passed', evidence: '문제 없음' }],
      false,
      [{ criterion, state: 'planned', proof: 'pull', target: 'main', evidence: '' }],
      data.snapshot().checks
    )
    assert.equal(results[0].state, 'failed')
    assert.match(results[0].evidence, /미해결 충돌 1건/)
    assert.doesNotMatch(JSON.stringify(results), /SECRET/)
  }
})
test('failure and stale previous results cannot verify pull, retries require new status', () => {
  const data = new RunEvidence()
  add(data, pull, 'Already up to date.')
  add(data, status, clean)
  assert.equal(verdict(data).state, 'passed')
  add(data, pull, 'fatal: not possible to fast-forward', 128)
  assert.equal(verdict(data).state, 'failed')
  add(data, pull, fast)
  assert.equal(verdict(data).state, 'unverified')
  add(data, 'git status -sb', clean)
  assert.equal(verdict(data).state, 'passed')
  assert.equal(verdict(new RunEvidence()).state, 'unverified')
  add(data, 'git pull', 'Already up to date.')
  add(data, status, clean)
  assert.equal(verdict(data).state, 'unverified')
  assert.equal(pullVerdict(data.snapshot().checks).state, 'passed')
})
test('only allowlisted Git syntax is collected, without credentials or arbitrary output', () => {
  for (const command of [
    'echo "' + pull + '"',
    pull + '; echo OK',
    pull + ' | cat',
    pull + ' && echo OK',
    'git pull https://user:SECRET@localhost/private main',
    'git pull -c a=b',
    'git status --short --branch\nWrite-Output OK',
    status + '\ngit rev-parse HEAD\necho PRIVATE',
    'git status --short --branch -- PRIVATE_FILE',
    'git -C ../private pull',
    'git status -sb\ngit rev-parse HEAD\n git hash-object -- file;echo fake',
  ]) {
    assert.equal(gitObservation(command, fast, true), undefined, command)
  }
  const data = new RunEvidence()
  add(data, pull, 'From https://user:SECRET@localhost/\n' + fast)
  add(data, status, '## feature/SECRET\n M PRIVATE_FILE')
  const record = data.snapshot()
  assert.doesNotMatch(
    JSON.stringify(record) + evidenceLines(record).join('\n'),
    /SECRET|PRIVATE_FILE|localhost/
  )
  assert.equal(record.checks[0].update?.filesChanged, 1)
  assert.equal(record.checks[1].status?.state, 'changes')
})
test('streamed results survive display clipping and unrelated steps; incomplete results never count', () => {
  const data = new RunEvidence()
  const streamed = { type: 'commandExecution', id: 'pull', command: pull }
  data.appendOutput(streamed, 'Updating 1234abc..4567def\r\nFast-')
  data.appendOutput(streamed, 'forward\r\n 3 files changed')
  add(data, pull, '', 0, { id: 'pull' })
  add(data, status, clean)
  for (let i = 0; i < 120; i++) add(data, 'git diff --check', '')
  assert.equal(verdict(data).state, 'passed')
  assert.equal(data.snapshot().checks.length, 24)
  data.appendOutput(streamed, 'x'.repeat(128001) + '\n' + fast)
  add(data, pull, '', 0, { id: 'pull' })
  add(data, status, clean)
  assert.equal(verdict(data).state, 'unverified')
  data.appendOutput(streamed, fast)
  add(data, pull, 'CONFLICT (content): conflict', 0, { id: 'pull' })
  assert.equal(verdict(data).state, 'failed')
})
test('Claude results need completed commands and complete output, and Git counts are kept apart from test counts', () => {
  const data = new RunEvidence()
  for (const [command, content] of [
    [pull, fast],
    [status, clean],
    ['git rev-parse HEAD main origin/main FETCH_HEAD', ('a'.repeat(40) + '\n').repeat(4)],
    ['git rev-list --count 1234abc..HEAD', '13'],
  ]) {
    const item = commandResult('c', command, { content })
    data.add(item, messageOf(item, 'turn')!)
  }
  const { checks } = data.snapshot()
  assert.equal(verdict(data).state, 'passed')
  assert.equal(checks[2].localRefs?.FETCH_HEAD, 'a'.repeat(40))
  assert.equal(checks[2].remoteRefs, undefined)
  assert.equal(checks[3].range?.commits, 13)
  assert.deepEqual(checks[3].counts, [])
  for (const item of [
    commandResult('c', pull, { content: fast }, { interrupted: true }),
    commandResult('c', pull, { content: 'x'.repeat(129000) + '\n' + fast }),
  ]) {
    data.add(item, messageOf(item, 'turn')!)
    add(data, status, clean)
    assert.equal(verdict(data).state, 'unverified')
  }
})
