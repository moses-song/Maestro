import { test } from 'node:test'
import assert from 'node:assert/strict'
import { defaults, ruleKeys } from '../src/types.ts'
import { parseAssessment, issue, assessmentPrompt } from '../server/assessment.ts'
import { fake, job } from './fixture.ts'
import { clipboardTable, insideFence, hasMarkdown, hasMarkdownTable } from '../src/markdown-table.ts'
import { RunEvidence } from '../server/verification.ts'
import { messageOf } from '../server/policy.ts'

const file = {
  path: '일정표.md',
  kind: 'update' as const,
  before: '기한 5월',
  after: '기한 6월',
  partial: false,
}
test('the previous review is reference material, not the new acceptance criteria', async () => {
  const { board } = fake()
  await board.connect()
  const task = board.get(board.enqueue(job))
  const prompt = assessmentPrompt(
    'before',
    task,
    '[검토 질문 · 참고용]\n이전 배포를 확인할까요?\n[사용자 답변 및 추가 지시]\n표를 수정해 주세요',
    { comparison: [] },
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
const passed = { path: file.path, state: 'passed', evidence: '지시한 6월로 변경' }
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
  assert.deepEqual(assessment.verification, [])
  assert.deepEqual(
    assessment.findings.map((f) => f.code),
    ['cost']
  )
})
test('a missing check, no evidence, or an inconclusive result holds completion separately from failure', () => {
  const plan = [file]
  for (const verification of [
    [],
    [{ ...passed, path: '별도 확인' }],
    [{ ...passed, evidence: ' ' }],
    [{ ...passed, state: 'unverified' }],
    [{ ...passed, state: 'planned' }],
  ]) {
    const after = parseAssessment(review({ verification }), defaults, 'after', plan)
    assert.deepEqual(
      after.findings.map((f) => f.code),
      ['unverified']
    )
    assert.match(after.findings[0].detail, /일정표\.md/)
  }
  for (const state of ['failed', 'missing']) {
    const data = review({ verification: [{ path: file.path, state, evidence: '파일에 기한이 빠져 있음' }] })
    const after = parseAssessment(data, defaults, 'after', plan)
    assert.equal(after.findings[0].code, 'validation')
    assert.deepEqual(
      parseAssessment(data, { ...defaults, checks: ruleKeys.filter((k) => k !== 'validation') }, 'after')
        .findings,
      []
    )
  }
  assert.equal(
    parseAssessment(review({ verification: [passed, passed] }), defaults, 'after', plan).findings[0].code,
    'unverified'
  )
  assert.deepEqual(parseAssessment(review({ verification: undefined }), defaults, 'after').findings, [])
})
test('unresolved rows distinguish missing paths, duplicates, malformed responses and unavailable content', () => {
  const reason = (verification: unknown[], row: import('../server/file-review.ts').Comparison = file) =>
    parseAssessment(review({ verification }), defaults, 'after', [row]).verification[0].evidence
  assert.match(reason([]), /일치하는 판정이 없/)
  assert.match(reason([passed, passed]), /여러 건/)
  assert.match(reason([{ ...passed, state: 'unknown' }]), /판정 상태/)
  assert.match(reason([{ ...passed, evidence: '' }]), /사유가 비어/)
  assert.match(
    reason([{ ...passed, state: 'unverified', evidence: '문맥 부족' }], { ...file, partial: true }),
    /문맥 부족.*일부 내용/
  )
  assert.match(reason([passed], { ...file, after: null, note: '512 KiB 초과' }), /512 KiB/)
})

test('only paths on the comparison table can produce a finding, missing decisions are grouped', () => {
  const plan = [file, { ...file, path: '시간표.csv' }]
  const unrelated = { path: '배포 여부', state: 'failed', evidence: '없음' }
  const after = parseAssessment(
    review({ verification: [{ ...passed, state: 'unverified' }, unrelated] }),
    defaults,
    'after',
    plan
  )
  assert.deepEqual(
    after.verification.map((r) => r.state),
    ['unverified', 'unverified']
  )
  assert.deepEqual(
    after.findings.map((f) => f.code),
    ['unverified']
  )
  assert.match(after.findings[0].detail, /시간표\.csv/)
  assert.doesNotMatch(after.findings[0].detail, /배포/)
  const data = review({ verification: [passed, unrelated], findings: [issue('goal', '이전 요청', '다시?')] })
  assert.deepEqual(parseAssessment(data, defaults, 'after', [file]).findings, [])
  assert.deepEqual(parseAssessment(data, defaults, 'after').verification, [])
  assert.equal(
    parseAssessment(data, defaults, 'after', [{ ...file, after: null }]).verification[0].state,
    'unverified'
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
test('Markdown layouts recognize typed and pasted formatting without converting ordinary text', () => {
  for (const text of [
    '## 업무',
    '설명\n- 항목',
    '1. 다음',
    '> 인용',
    '**중요**',
    '_강조_',
    '~~삭제~~',
    '`code`',
    '```ts\nconst n=1',
    '[링크](https://example.invalid)',
    '이름 | 번호\n--- | ---\n가 | 1',
  ])
    assert.ok(hasMarkdown(text), text)
  for (const text of ['한글 입력 중', 'a_b_c.txt', '2026-12-31', '한 줄\n두 줄', 'a | b', '3 * 4', '#1234'])
    assert.equal(hasMarkdown(text), false, text)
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
