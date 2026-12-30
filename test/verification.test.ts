import { test } from 'node:test'
import assert from 'node:assert/strict'
import { defaults, ruleKeys } from '../src/types.ts'
import { parseAssessment, issue, assessmentPrompt } from '../server/assessment.ts'
import { fake, job } from './fixture.ts'
import { clipboardTable, insideFence, hasMarkdownTable } from '../src/markdown-table.ts'
import { RunEvidence } from '../server/verification.ts'
import { messageOf } from '../server/policy.ts'

const criterion = '일정표 검증'
test('the previous review is reference material, not the new acceptance criteria', async () => {
  const { board } = fake()
  await board.connect()
  const task = board.get(board.enqueue(job))
  const prompt = assessmentPrompt(
    'before',
    task,
    '[검토 질문 · 참고용]\n이전 배포를 확인할까요?\n[사용자 답변 및 추가 지시]\n표를 수정해 주세요',
    '',
    new RunEvidence().snapshot(),
    defaults
  )
  const data = JSON.parse(prompt.split('\n').at(-1)!)
  assert.equal(data.request, '표를 수정해 주세요')
  assert.equal(data.referenceQuestions, '이전 배포를 확인할까요?')
})
test('structured git evidence retains only main and version tag identifiers', () => {
  const data = new RunEvidence()
  const sha = 'a'.repeat(40)
  for (const command of [
    'echo "npm test"',
    'git ls-remote origin',
    'powershell.exe -Command "$tests=npm.cmd test; Confirm-MaestroExit"',
  ]) {
    const item = {
      type: 'commandExecution',
      id: 'tool',
      status: 'completed',
      exitCode: 0,
      command,
      aggregatedOutput:
        sha + '\trefs/heads/main\n' + sha + '\trefs/tags/v1.2.3\n' + sha + '\trefs/heads/private\nℹ pass 10',
    }
    data.add(item, messageOf(item, 't')!)
  }
  const result = data.snapshot()
  assert.equal(result.checks.length, 2)
  assert.deepEqual(result.checks[0].remoteRefs, ['heads/main aaaaaaaaaaaa', 'tags/v1.2.3 aaaaaaaaaaaa'])
  assert.deepEqual(result.checks[1].counts, ['pass 10'])
  assert.doesNotMatch(JSON.stringify(result), /private/)
})
const passed = { criterion, state: 'passed', evidence: '일정표 1행 원문 대조' }
const review = (extra: object = {}) =>
  JSON.stringify({
    summary: '일정표 비교',
    sources: ['원문'],
    verification: [passed],
    findings: [],
    ...extra,
  })
test('a plan cannot fail for an absent result before work starts, other safety checks still apply', () => {
  const assessment = parseAssessment(
    review({
      findings: [
        issue('validation', '아직 결과 없음', '지금 검증할까요?'),
        issue('cost', 'EC2 가동', '시간당 사용료가 발생합니다. 시작할까요?'),
      ],
    }),
    defaults,
    'before'
  )
  assert.deepEqual(assessment.verification, [{ criterion, state: 'planned', evidence: '' }])
  assert.deepEqual(
    assessment.findings.map((f) => f.code),
    ['cost']
  )
})
test('a missing check, no evidence, or an inconclusive result holds completion separately from failure', () => {
  const plan = parseAssessment(review(), defaults, 'before').verification
  for (const verification of [
    [],
    [{ ...passed, criterion: '별도 확인' }],
    [{ ...passed, evidence: ' ' }],
    [{ ...passed, state: 'unverified' }],
    [{ ...passed, state: 'planned' }],
  ]) {
    const after = parseAssessment(review({ verification }), defaults, 'after', plan)
    assert.deepEqual(
      after.findings.map((f) => f.code),
      ['unverified']
    )
    assert.match(after.findings[0].detail, /일정표 검증/)
  }
  for (const state of ['failed', 'missing']) {
    const data = review({ verification: [{ criterion, state, evidence: '일정표에 항목이 빠져 있음' }] })
    const after = parseAssessment(data, defaults, 'after', plan)
    assert.equal(after.findings[0].code, 'validation')
    assert.deepEqual(
      parseAssessment(data, { ...defaults, checks: ruleKeys.filter((k) => k !== 'validation') }, 'after')
        .findings,
      []
    )
  }
  assert.throws(() => parseAssessment(review({ verification: [passed, passed] }), defaults, 'after'))
  assert.throws(() =>
    parseAssessment(review({ verification: [{ ...passed, state: 'irrelevant' }] }), defaults, 'after')
  )
  assert.equal(
    parseAssessment(review({ verification: undefined }), defaults, 'after').findings[0].code,
    'unverified'
  )
})
test('one completion question covers omitted and inconclusive core results only', () => {
  const plan = [passed, { ...passed, criterion: '화면 표시' }].map((row) => ({
    ...row,
    state: 'planned' as const,
  }))
  const after = parseAssessment(
    review({
      verification: [
        { ...passed, state: 'unverified', evidence: '대조 불가' },
        { ...passed, criterion: '중간 검색 로그', state: 'unverified' },
      ],
    }),
    defaults,
    'after',
    plan
  )
  assert.deepEqual(
    after.verification.map((row) => row.state),
    ['unverified', 'unverified']
  )
  assert.deepEqual(
    after.findings.map((f) => f.code),
    ['unverified']
  )
  assert.match(after.findings[0].detail, /화면 표시/)
  assert.doesNotMatch(after.findings[0].detail, /중간 검색/)
  const result = review({ verification: [passed, { ...passed, criterion: '추가 결과', state: 'failed' }] })
  assert.deepEqual(parseAssessment(result, defaults, 'after', plan.slice(0, 1)).findings, [])
  assert.equal(
    parseAssessment(result, defaults, 'after', plan.slice(0, 1), [], true).findings[0].code,
    'validation'
  )
})
test('the reviewer receives bounded structured test counts after retries without command arguments or stdout', () => {
  const data = new RunEvidence()
  const record = (command: string, exitCode: number, aggregatedOutput: string) => {
    const item = {
      type: 'commandExecution',
      id: 'item',
      status: exitCode ? 'failed' : 'completed',
      exitCode,
      command,
      aggregatedOutput,
    }
    data.add(item, messageOf(item, 'turn')!)
  }
  record('npm.cmd test --password=PRIVATE', 1, '# tests 10\n# pass 9\n# fail 1\nPrivate payload')
  record('npm.cmd test', 0, 'ℹ tests 10\nℹ pass 10\nℹ fail 0\nENV=SECRET')
  for (let i = 0; i < 300; i++) record('echo hello', 0, '# pass 300')
  const signal = data.snapshot()
  assert.equal(signal.checks.length, 2)
  assert.match(signal.checks[0].outcome, /exit 1/)
  assert.match(signal.checks[1].outcome, /exit 0/)
  assert.deepEqual(signal.checks[1].counts, ['tests 10', 'pass 10', 'fail 0'])
  assert.doesNotMatch(JSON.stringify(signal), /PRIVATE|Private payload|SECRET|pass 300/)
  for (let i = 0; i < 100; i++) record('node --test', 0, '# tests 300')
  assert.equal(data.snapshot().checks.length, 24)
})
test('Excel paste becomes a Markdown table without consuming free text or code', () => {
  const table = clipboardTable('업무\t담당\r\nA|B\t기획\r\n')!
  assert.equal(table, '| 업무 | 담당 |\n| --- | --- |\n| A\\|B | 기획 |')
  assert.equal(hasMarkdownTable(table), true)
  assert.equal(hasMarkdownTable('이름 | 번호\n:--- | ---:\n하나 | 1'), true)
  assert.equal(hasMarkdownTable('보통 문장\n- 목록'), false)
  assert.equal(insideFence('설명\n~~~ts\n'), true)
  assert.equal(insideFence('~~~\n예시\n~~~\n'), false)
  for (const text of ['a\tb', 'a\tb\nc', 'a\tb\n"c\nd"\te', '줄1\n줄2', table]) {
    assert.equal(clipboardTable(text), undefined)
  }
})
