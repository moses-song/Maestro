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
    basis: 'grounded',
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
        issue('ungrounded', '근거가 없음', '출처는?'),
        issue('privacy', '실명 포함', '가릴까요?'),
      ],
    }),
    defaults,
    'before'
  )
  assert.deepEqual(assessment.verification, [{ criterion, state: 'planned', evidence: '' }])
  assert.deepEqual(
    assessment.findings.map((f) => f.code),
    ['privacy']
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
    const after = parseAssessment(review({ verification }), defaults, 'after', '답변', plan)
    assert.deepEqual(
      after.findings.map((f) => f.code),
      ['unverified']
    )
    assert.match(after.findings[0].detail, /일정표 검증/)
  }
  for (const state of ['failed', 'missing']) {
    const data = review({ verification: [{ criterion, state, evidence: '일정표에 항목이 빠져 있음' }] })
    const after = parseAssessment(data, defaults, 'after', '답변', plan)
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
  assert.throws(() => parseAssessment(review({ verification: undefined }), defaults, 'after'))
})
test('only a unique verbatim finding in the reviewed answer receives a line and quote', () => {
  const excerpt = '**완료율 92%**'
  const answer = '## 검토\n\n일정표의 ' + excerpt + '로 추정합니다.'
  const finding = issue('ungrounded', '원본에 없는 수치', '근거를 대조할까요?')
  const parse = (quote: string, text = answer) =>
    parseAssessment(review({ findings: [{ ...finding, excerpt: quote }] }), defaults, 'after', text)
      .findings[0]
  assert.deepEqual(parse(excerpt), { ...finding, excerpt, line: 3 })
  for (const unmatched of [
    parse('완료율 94%'),
    parse(excerpt, answer + answer),
    parse(excerpt, 'x'.repeat(24000) + answer),
    parse(''),
  ]) {
    assert.equal(unmatched.excerpt, undefined)
    assert.equal(unmatched.line, undefined)
  }
  const fallback = parseAssessment(review({ basis: 'uncertain' }), defaults, 'after', answer).findings[0]
  assert.equal(fallback.excerpt, undefined)
  assert.match(fallback.detail, /출처/)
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
