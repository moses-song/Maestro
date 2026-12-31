import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import {
  realpathSync,
  mkdtempDisposableSync,
  writeFileSync,
  readFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  symlinkSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'
import { Board, type Runtime } from '../server/board.ts'
import { defaults, ruleKeys, ruleTitle, minimalChecks } from '../src/types.ts'
import { parseAssessment, issue } from '../server/assessment.ts'
import { requestedRepairs } from '../server/edit-approval.ts'
import { fake, complete, flush, job } from './fixture.ts'
import { SignIn, emptyAccounts, authLink } from '../server/accounts.ts'
import { pressure } from '../server/memory.ts'
import { claudeArgs, commandResult } from '../server/claude.ts'

const clear = JSON.stringify({ summary: '확인', verification: [], sources: [], findings: [] })
function fileVerdict(prompt: string, state = 'passed') {
  const packet = JSON.parse(prompt.split('\n').at(-1)!)
  return JSON.stringify({
    ...JSON.parse(clear),
    verification: packet.comparison.map(({ path }: { path: string }) => ({
      path,
      state,
      evidence: '파일에서 지정한 값 확인',
    })),
  })
}
function changed(board: Board, id: string, cwd: string, path = 'result.md', text = '새 내용') {
  const task = board.get(id)
  writeFileSync(join(cwd, path), text)
  board.event('item/completed', {
    threadId: task.threadId,
    turnId: task.lastTurn,
    item: {
      id: 'edit-' + path,
      type: 'fileChange',
      status: 'completed',
      changes: [{ path, kind: { type: 'add' }, diff: '+' + text }],
    },
  })
}
function workspace(ctx: TestContext) {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'maestro-tests-'))
  const cwd = realpathSync.native(temp.path)
  assert.ok(cwd.startsWith(join(realpathSync.native(tmpdir()), 'maestro-tests-')))
  ctx.after(() => temp.remove())
  return cwd
}
async function fixture(ctx: TestContext, extra?: Partial<Runtime>) {
  const cwd = workspace(ctx)
  const { rpc, calls } = fake()
  const board = new Board(
    rpc,
    { load: () => null, write: () => {} },
    resolve('skills/maestro-orchestrator/SKILL.md'),
    { codex: true, claude: true, inspect: async () => clear, ...extra }
  )
  await board.connect()
  return { cwd, board, calls }
}

test('new tasks default to folder editing while saved and explicitly read-only tasks stay separate', async () => {
  const { board, stored, sessions } = fake()
  sessions.push({ id: 'import', name: 'from Codex', cwd: process.cwd(), createdAt: 2, updatedAt: 3 })
  await board.connect()
  const { access, ...input } = job
  const first = board.enqueue(input)
  await flush()
  assert.equal(board.get(first).access, 'workspace-write')
  board.setOptions({ ...job, id: first, effort: 'high' })
  assert.equal(board.get(first).access, 'workspace-write')
  assert.equal(board.get(first).preferred?.access, 'read-only')
  board.setOptions({ ...job, id: 'import', effort: 'low' })
  assert.equal(board.get('import').managed, false)
  complete(board, first)
  const restarted = fake(stored())
  restarted.sessions.push(...sessions)
  await restarted.board.connect()
  const reopened = restarted.board.get(first)
  assert.equal(reopened.preferred?.effort, 'high')
  assert.equal(restarted.board.get('import').preferred?.effort, 'low')
  restarted.board.enqueue({ ...input, id: first })
  assert.equal(reopened.access, 'read-only')
  assert.equal(restarted.board.get('import').managed, false)
  await flush()
})
test('reviewer compares new content with attachments but raw code stays out of evidence and reports', async (ctx) => {
  const prompts: string[] = []
  const { board, cwd } = await fixture(ctx, {
    inspect: async (_, __, prompt) => {
      prompts.push(prompt)
      return fileVerdict(prompt, 'failed')
    },
  })
  const id = board.enqueue({
    ...job,
    cwd,
    access: 'workspace-write',
    text: '첨부 수치를 그대로 옮겨줘',
    attachments: [{ name: '표.txt', text: '예산: 32만 원\n인원: 1,200명' }],
  })
  await flush()
  const t = board.get(id)
  const text = 'PRIVATE_BODY\n| 예산 | 81만 원 |\n인원: 1200명'
  writeFileSync(join(cwd, 'result.md'), text)
  board.event('item/completed', {
    threadId: t.threadId,
    turnId: t.lastTurn,
    item: {
      type: 'fileChange',
      id: 'localOnlyItem',
      status: 'completed',
      changes: [{ kind: { type: 'add' }, path: 'result.md', diff: '+PRIVATE_BODY' }],
    },
  })
  assert.equal(board.live(id).messages.find((m) => m.id === 'localOnlyItem')?.step, 1)
  complete(board, id, '[결과](<result.md>)')
  await flush()
  assert.equal(t.status, 'review')
  assert.equal(t.findings?.[0].code, 'validation')
  const data = JSON.parse(prompts[1].split('\n').at(-1)!)
  assert.match(data.request, /32만/)
  assert.equal(data.comparison.length, 1)
  assert.equal(data.comparison[0].before, null)
  assert.equal(data.comparison[0].after, text)
  assert.equal(data.comparison[0].trace.beforePath, null)
  assert.equal(data.comparison[0].trace.afterPath, 'result.md')
  assert.equal(data.comparison[0].trace.step, 1)
  assert.deepEqual(JSON.parse(JSON.stringify(t.work?.fileLog))[0], data.comparison[0].trace)
  assert.doesNotMatch(prompts[1], /localOnlyItem/)
  board.review(id, true)
  assert.match(readFileSync(t.reports![0].path, 'utf8'), /작업 전 없음 → 작업 후 result\.md · 신규 · 변경 #1/)
  assert.doesNotMatch(
    JSON.stringify(t.work?.reviewEvidence) + readFileSync(t.reports![0].path, 'utf8'),
    /PRIVATE_BODY|81만/
  )
  assert.equal(board.snapshot().tasks.find((task) => task.id === id)?.stepRefs, undefined)
})

test('manual review keeps the path log without sending files to an evaluator', async (ctx) => {
  const { board, cwd } = await fixture(ctx, {
    inspect: async () => assert.fail('manual review must not call a model'),
  })
  board.configure({ ...defaults, review: 'always' })
  const id = board.enqueue({ ...job, cwd, access: 'workspace-write' })
  await flush()
  changed(board, id, cwd, 'result.md', 'DO_NOT_COPY_FILE')
  complete(board, id, '문서 작성')
  await flush()
  const t = board.get(id)
  assert.equal(t.work?.fileLog?.[0].afterPath, 'result.md')
  assert.equal(t.work?.fileLog?.[0].baseline, 'new')
  assert.equal(t.work?.verification, undefined)
  board.review(id, true)
  const report = readFileSync(t.reports![0].path, 'utf8')
  assert.match(report, /작업 전 없음 → 작업 후 result\.md/)
  assert.doesNotMatch(report, /DO_NOT_COPY_FILE/)
})

type ReviewPacket = {
  request: string
  previousContext: string
  comparison: { path: string; after: string }[]
  recheck: { path: string; reason: string }[]
}

test('recheck reads only unresolved files, retains the original request and does not start another worker', async (ctx) => {
  const packets: ReviewPacket[] = []
  const { board, cwd, calls } = await fixture(ctx, {
    inspect: async (_, __, prompt) => {
      const packet = JSON.parse(prompt.split('\n').at(-1)!)
      packets.push(packet)
      if (packets.length === 1)
        return JSON.stringify({
          ...JSON.parse(clear),
          verification: [
            { path: 'done.md', state: 'passed', evidence: '반영됨' },
            { path: 'draft.md', state: 'unverified', evidence: '표 끝이 보이지 않음' },
          ],
        })
      return fileVerdict(prompt)
    },
  })
  board.configure({ ...defaults, checks: ['validation'] })
  const input = { ...job, cwd, access: 'workspace-write', text: '일정과 금액 표를 작성해 줘' }
  const id = board.enqueue({ ...input, attachments: [{ name: '표.txt', text: '신청 금액 32만 원' }] })
  await flush()
  const task = board.get(id)
  changed(board, id, cwd, 'done.md', '기존 통과 항목')
  changed(board, id, cwd, 'draft.md', '중간 줄\n'.repeat(1700) + '마지막 줄')
  complete(board, id, '두 파일을 작성했습니다.')
  await flush()
  const choice = task.findings![0]
  assert.equal(choice.code, 'unverified')
  assert.match(choice.detail, /표 끝이 보이지 않음/)
  const old = task.work
  writeFileSync(join(cwd, 'draft.md'), '최종 줄\n'.repeat(1700) + '특정 본문')
  board.enqueue({ ...input, id, text: choice.question + ' → ' + choice.options[0] })
  await flush()
  assert.equal(calls.filter((c) => c.method === 'turn/start').length, 1)
  assert.equal(packets.length, 2)
  assert.deepEqual(
    packets[1].comparison.map((r) => r.path),
    ['draft.md']
  )
  assert.match(packets[1].comparison[0].after, /특정 본문/)
  assert.ok(packets[1].comparison[0].after.length > 6000)
  assert.match(packets[1].recheck[0].reason, /표 끝이 보이지 않음/)
  assert.equal(packets[1].request, packets[0].request)
  assert.match(packets[1].request, /32만 원/)
  assert.equal(task.status, 'done')
  assert.equal(task.work, old)
  assert.deepEqual(
    task.work?.verification?.map((v) => v.state),
    ['passed', 'passed']
  )
  assert.equal(task.work?.verification?.[0].evidence, '반영됨')
  assert.doesNotMatch(
    JSON.stringify(board.snapshot()) + readFileSync(task.reports![0].path, 'utf8'),
    /특정 본문|중간 줄|기존 통과 항목/
  )
})

test('recheck retains unrelated failures, even when a reviewer disconnects and retries', async (ctx) => {
  let n = 0
  const { board, cwd, calls } = await fixture(ctx, {
    inspect: async (_, __, prompt) => {
      if (++n === 1)
        return JSON.stringify({
          ...JSON.parse(clear),
          verification: [{ path: 'bad.md', state: 'missing', evidence: '기한 누락' }],
        })
      if (n === 2) throw Error('offline')
      return fileVerdict(prompt)
    },
  })
  board.configure({ ...defaults, checks: ['validation'] })
  const input = { ...job, cwd, access: 'workspace-write' }
  const id = board.enqueue(input)
  await flush()
  changed(board, id, cwd, 'bad.md')
  changed(board, id, cwd, 'unknown.md')
  complete(board, id, '결과')
  await flush()
  const task = board.get(id)
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.equal(task.findings?.find((f) => f.code === 'unverified')?.options[0], '해당 파일만 다시 비교')
    board.enqueue({ ...input, id, text: '해당 파일만 다시 비교' })
    await flush()
  }
  assert.equal(calls.filter((c) => c.method === 'turn/start').length, 1)
  assert.equal(task.status, 'review')
  assert.deepEqual(
    task.findings?.map((f) => f.code),
    ['validation']
  )
  assert.deepEqual(
    task.work?.verification?.map((row) => row.state),
    ['missing', 'passed']
  )
})

test('additional instructions keep the prior recheck reason and compare new changes alongside the requested file', async (ctx) => {
  const packets: ReviewPacket[] = []
  const { board, cwd, calls } = await fixture(ctx, {
    inspect: async (_, __, prompt) => {
      packets.push(JSON.parse(prompt.split('\n').at(-1)!))
      return packets.length === 1 ? clear : fileVerdict(prompt)
    },
  })
  board.configure({ ...defaults, checks: ['validation'] })
  const input = { ...job, cwd, access: 'workspace-write', text: '문서 작성' }
  const id = board.enqueue(input)
  await flush()
  changed(board, id, cwd, 'draft.md', '일정 정리')
  complete(board, id, '작성')
  await flush()
  const choice = board.get(id).findings![0]
  board.enqueue({
    ...input,
    id,
    text: choice.question + ' → ' + choice.options[0] + ' -> 왜 미판정인지 확인하고 입력창도 바꿔줘',
  })
  await flush()
  const worker = calls.findLast((c) => c.method === 'turn/start')!.params.input[0].text
  assert.match(worker, /파일 미판정 사유.*draft.md.*일치하는 판정이 없/)
  assert.match(worker, /입력창도 바꿔줘/)
  changed(board, id, cwd, 'editor.ts', '새 입력창')
  complete(board, id, '변경')
  await flush()
  assert.deepEqual(packets[1].comparison.map((c) => c.path).sort(), ['draft.md', 'editor.ts'])
  assert.equal(packets[1].recheck[0].path, 'draft.md')
  assert.match(packets[1].previousContext, /문서 작성/)
  assert.equal(board.get(id).status, 'done')
})

test('step lookup joins completion order with the correct turn, not the display index', async () => {
  const { board, rpc } = fake()
  await board.connect()
  const id = board.enqueue(job)
  await flush()
  const t = board.get(id)
  const action = {
    type: 'commandExecution',
    command: 'node --test',
    id: 'repeat',
    status: 'completed',
    exitCode: 0,
  }
  board.event('item/completed', {
    threadId: t.threadId,
    turnId: t.lastTurn,
    item: { ...action, id: 'first' },
  })
  board.event('item/completed', { threadId: t.threadId, turnId: t.lastTurn, item: action })
  const call = rpc.call.bind(rpc)
  rpc.call = async (method, p) =>
    method === 'thread/items/list'
      ? {
          data: [
            { item: action, turnId: 'other' },
            { item: action, turnId: t.lastTurn },
          ],
        }
      : call(method, p)
  const history = await board.history(id)
  assert.deepEqual(
    history.data.map((m) => m.step),
    [2, undefined]
  )
})

test('a reserved turn keeps its own model, effort and sandbox and starts only after the first report', async (ctx) => {
  const { board, calls, cwd } = await fixture(ctx)
  const id = board.enqueue({ ...job, cwd })
  await flush()
  const t = board.get(id)
  const ref = t.requestId
  const next = {
    ...job,
    id,
    requestId: ref,
    text: '실행 중 작성한 후속 요청',
    model: 'gpt-6.2-astra',
    effort: 'high',
    access: 'workspace-write',
    attachments: [{ name: 'ref.md', text: '참조 문서' }],
  }
  board.reserve(next)
  assert.throws(() => board.reserve(next))
  assert.equal(t.access, 'read-only')
  assert.equal(t.effort, 'medium')
  assert.equal(calls.filter((c) => c.method === 'turn/start').length, 1)
  assert.equal(calls.filter((c) => c.method === 'turn/steer').length, 0)
  complete(board, id, '원문 확인')
  await flush()
  assert.equal(t.reports?.length, 1)
  assert.ok(existsSync(t.reports![0].path))
  assert.equal(t.next, undefined)
  assert.notEqual(t.requestId, ref)
  assert.equal(t.status, 'running')
  const resume = calls.findLast((c) => c.method === 'thread/resume')!.params
  assert.equal(resume.sandbox, 'workspace-write')
  const turn = calls.findLast((c) => c.method === 'turn/start')!.params
  assert.equal(turn.model, next.model)
  assert.equal(turn.effort, 'high')
  assert.match(turn.input[0].text, /실행 중 작성한 후속 요청/)
  assert.match(turn.input[0].text, /참조 문서/)
  assert.throws(() => board.reserve(next))
  await assert.rejects(board.steer(id, 'late delivery', ref))
  complete(board, id, '둘째 결과')
  await flush()
  assert.equal(t.status, 'done')
  assert.equal(t.reports?.length, 2)
})
test('a follow-up waits for Codex to release the previous subscription before resuming', async () => {
  const { board, rpc, calls } = fake()
  const base = rpc.call.bind(rpc)
  let release!: () => void
  const pending = new Promise<void>((resolve) => {
    release = resolve
  })
  rpc.call = async (method, p) => {
    if (method === 'thread/unsubscribe') await pending
    return base(method, p)
  }
  await board.connect()
  const id = board.enqueue(job)
  await flush()
  board.reserve({
    ...job,
    id,
    requestId: board.get(id).requestId,
    text: '새 권한으로 이어가기',
    access: 'workspace-write',
  })
  complete(board, id)
  await flush()
  assert.equal(board.get(id).status, 'review')
  board.review(id, true)
  await flush()
  assert.equal(calls.filter((c) => c.method === 'thread/resume').length, 0)
  release()
  await flush()
  assert.equal(calls.filter((c) => c.method === 'thread/resume').length, 1)
  assert.equal(calls.filter((c) => c.method === 'turn/start').length, 2)
})
test('manual review blocks follow-up and cancellation is tied to that particular reservation', async (ctx) => {
  const { board, cwd, calls } = await fixture(ctx)
  board.configure({ ...defaults, review: 'always' })
  const id = board.enqueue({ ...job, cwd })
  await flush()
  const task = board.get(id)
  const next = { ...job, id, requestId: task.requestId, text: '후속 지시', effort: 'low' }
  board.reserve(next)
  const key = task.next!.key
  board.unreserve({ id, key })
  board.reserve(next)
  assert.throws(() => board.unreserve({ id, key }))
  complete(board, id, '검토할 내용')
  await flush()
  assert.equal(task.status, 'review')
  assert.ok(task.next)
  assert.equal(calls.filter((c) => c.method === 'turn/start').length, 1)
  await board.review(id, true)
  await flush()
  assert.equal(task.status, 'running')
  assert.equal(calls.filter((c) => c.method === 'turn/start').length, 2)
  assert.equal(task.next, undefined)
})
test('interrupted work or a service restart leaves the follow-up parked for the user', async () => {
  const { board, calls, stored } = fake()
  await board.connect()
  const id = board.enqueue(job)
  await flush()
  board.reserve({ ...job, id, requestId: board.get(id).requestId })
  const restart = fake(stored())
  await restart.board.connect()
  assert.equal(restart.board.get(id).next?.paused, true)
  assert.equal(restart.calls.filter((c) => c.method === 'turn/start').length, 0)
  complete(board, id, '', 'interrupted')
  assert.equal(board.get(id).next?.paused, true)
  assert.equal(calls.filter((c) => c.method === 'turn/start').length, 1)
})

test('minimal review uses cost before work and compares actual retry outputs even with incomplete events', async (ctx) => {
  const packets: ReturnType<typeof JSON.parse>[] = []
  const { board, cwd } = await fixture(ctx, {
    inspect: async (_, __, prompt, ___, schema) => {
      packets.push({
        ...JSON.parse(prompt.split('\n').at(-1)!),
        codes: schema.properties.findings.items.properties.code.enum,
      })
      return fileVerdict(prompt)
    },
  })
  board.configure({ ...defaults, checks: minimalChecks })
  mkdirSync(join(cwd, 'server'))
  writeFileSync(join(cwd, 'server', 'assessment.ts'), 'const old = true')
  const id = board.enqueue({
    ...job,
    cwd,
    access: 'workspace-write',
    approvalMode: 'delegate',
    text: '검토 조건을 수정하여 간단한 작업은 대신 승인되도록 정정하라.',
  })
  await flush()
  const t = board.get(id)
  assert.deepEqual(packets[0].codes, ['cost'])
  const base = { threadId: t.threadId, turnId: t.lastTurn }
  const propose = (n: number, path: string, type: string, diff: string) => {
    const itemId = 'file-' + n
    board.event('item/started', {
      ...base,
      item: { id: itemId, type: 'fileChange', changes: [{ path, kind: { type }, diff }] },
    })
    board.request(n, 'item/fileChange/requestApproval', {
      ...base,
      itemId,
      cwd,
      reason: 'command failed; retry without sandbox?',
    })
    assert.equal(board.live(id).approvals.length, 0)
    return itemId
  }
  const update = propose(10, 'server/assessment.ts', 'update', '-const old = true\n+const draft = true')
  writeFileSync(join(cwd, 'server', 'assessment.ts'), 'const final = true')
  board.event('item/completed', {
    ...base,
    item: { id: update, type: 'fileChange', status: 'completed', changes: [] },
  })
  propose(11, 'server/inspection.ts', 'add', 'initial proposal')
  const source = '// sample\n'.repeat(360) + 'export const inspect = true\n' + '// more\n'.repeat(430)
  writeFileSync(join(cwd, 'server', 'inspection.ts'), source)
  propose(12, 'server/unused.ts', 'add', 'not executed')
  complete(board, id)
  await flush()
  assert.equal(t.status, 'done')
  assert.deepEqual(packets[1].reviewRules, [ruleTitle('validation')])
  assert.deepEqual(
    packets[1].comparison.map((c: { path: string }) => c.path),
    ['server/assessment.ts', 'server/inspection.ts']
  )
  assert.equal(packets[1].comparison[0].before, 'const old = true')
  assert.equal(packets[1].comparison[0].after, 'const final = true')
  assert.equal(packets[1].comparison[1].after, source)
  assert.equal(packets[1].comparison[1].trace.baseline, 'new')
  assert.doesNotMatch(JSON.stringify(packets[1]), /initial proposal|const draft|unused\.ts/)
  assert.doesNotMatch(JSON.stringify(board.snapshot()), /const final = true|export const inspect/)
})

test('enabled questions apply before execution and cost questions are not repeated afterwards', () => {
  for (const code of ruleKeys.filter((code) => code !== 'validation')) {
    const raw = JSON.stringify({
      ...JSON.parse(clear),
      findings: [issue(code, '자료 확인', '무엇을 선택할까요?', ['A', 'B'])],
    })
    const [result] = parseAssessment(raw, defaults, 'before').findings
    if (code === 'cost') assert.deepEqual(parseAssessment(raw, defaults, 'after').findings, [])
    assert.equal(result.code, code)
    if (code === 'alternatives') assert.ok(result.options.includes('모든 방향 검토'))
    assert.equal(
      parseAssessment(raw, { ...defaults, checks: ruleKeys.filter((k) => k !== code) }, 'before').findings
        .length,
      0
    )
  }
  assert.throws(() => parseAssessment('{}', defaults, 'after'))
  assert.throws(() => parseAssessment('완료', defaults, 'before'))
})
test('account settings preserve custom rules, reject invalid rows and allow removing the last custom rule', async () => {
  const account = fake()
  await account.board.connect()
  const rule = { title: '운영 DB', condition: '구조 변경 전에 확인하기', enabled: true }
  for (const customRules of [
    [rule, rule],
    [{ ...rule, condition: ' ' }],
    [{ ...rule, enabled: 'yes' }],
    Array(11).fill(rule),
  ]) {
    assert.throws(() => account.board.configure({ ...defaults, customRules }))
  }
  account.board.configure({ ...defaults, customRules: [rule] })
  const restored = fake(account.stored())
  await restored.board.connect()
  assert.deepEqual(restored.board.snapshot().settings.customRules, [rule])
  assert.deepEqual(fake().board.snapshot().settings.customRules ?? [], [])
  restored.board.configure({ ...defaults, customRules: [] })
  assert.deepEqual(restored.stored()?.settings.customRules, [])
})
test('custom-only review reaches the inbox before execution with the saved name and enabled schema', async (ctx) => {
  const settings = {
    ...defaults,
    checks: [],
    customRules: [
      { title: '미사용', condition: '보고서 배포', enabled: false },
      { title: '운영 DB', condition: '구조 변경 전에 확인하기', enabled: true },
    ],
  }
  const response = JSON.stringify({
    ...JSON.parse(clear),
    findings: [
      {
        code: 'custom_2',
        detail: '운영 테이블 변경',
        question: '지금 변경할까요?',
        options: ['예', '아니요'],
      },
    ],
  })
  const received: string[] = []
  const { board, cwd, calls } = await fixture(ctx, {
    inspect: async (_, __, prompt, ___, schema) => {
      received.push(prompt, JSON.stringify(schema))
      return response
    },
  })
  board.configure(settings)
  const id = board.enqueue({ ...job, cwd, access: 'workspace-write', text: '운영 테이블에 새 열 추가' })
  await flush()
  const t = board.get(id)
  assert.equal(t.status, 'review')
  assert.equal(t.findings?.[0].ruleName, '운영 DB')
  assert.equal(t.findings?.[0].code, 'custom')
  assert.equal(t.info, '사용자 기준 · 운영 DB')
  assert.equal(
    calls.some((c) => c.method === 'thread/start'),
    false
  )
  assert.match(received[0], /구조 변경 전에 확인하기/)
  assert.match(received[1], /custom_2/)
  assert.doesNotMatch(received.join(' '), /미사용|보고서 배포|custom_1/)
  assert.deepEqual(parseAssessment(response, settings, 'after').findings, [])
  assert.deepEqual(parseAssessment(response, defaults, 'before').findings, [])
  board.configure(defaults)
  assert.equal(t.findings?.[0].ruleName, '운영 DB')
})
test('active custom questions reach the worker but do not change post-work file comparison', async (ctx) => {
  const prompts: string[] = []
  const { board, cwd, calls } = await fixture(ctx, {
    inspect: async (_, __, prompt) => {
      prompts.push(prompt)
      return fileVerdict(prompt)
    },
  })
  board.configure({
    ...defaults,
    checks: ['validation'],
    customRules: [
      { title: '운영 환경', condition: '운영 환경 변경 전 확인', enabled: true },
      { title: '비활성', condition: '메모 작성 전 확인', enabled: false },
    ],
  })
  const id = board.enqueue({ ...job, cwd, access: 'workspace-write', text: '메모 작성' })
  await flush()
  const instructions = calls.find((c) => c.method === 'thread/start')!.params.developerInstructions
  assert.match(instructions, /운영 환경 변경 전 확인/)
  assert.doesNotMatch(instructions, /메모 작성 전 확인/)
  changed(board, id, cwd)
  complete(board, id)
  await flush()
  assert.equal(prompts.length, 2)
  assert.doesNotMatch(prompts[1], /custom_1|운영 환경 변경 전 확인/)
  assert.equal(board.get(id).status, 'done')
})
test('review compares files to the initial request and steering, not execution or test statistics', async (ctx) => {
  const prompts: string[] = []
  const { board, cwd, calls } = await fixture(ctx, {
    inspect: async (_, __, prompt) => {
      prompts.push(prompt)
      return fileVerdict(prompt)
    },
  })
  writeFileSync(join(cwd, 'README.md'), '프로젝트 표기 원칙')
  writeFileSync(join(cwd, 'data.ts'), 'const initial=1')
  const id = board.enqueue({ ...job, cwd, access: 'workspace-write' })
  await flush()
  const task = board.get(id)
  assert.equal(task.work?.verification, undefined)
  assert.deepEqual(JSON.parse(prompts[0].split('\n').at(-1)!).comparison, [])
  assert.doesNotMatch(
    calls.find((c) => c.method === 'thread/start')!.params.developerInstructions,
    /이번 요청의 필수 확인 항목/
  )
  await board.steer(id, '값을 2로 바꿔 줘')
  const base = { threadId: task.threadId, turnId: task.lastTurn }
  const item = {
    type: 'fileChange',
    id: 'edit',
    changes: [{ kind: { type: 'update' }, path: 'data.ts', diff: '-const initial=1\n+const initial=2' }],
  }
  board.event('item/started', { ...base, item })
  writeFileSync(join(cwd, 'data.ts'), 'const initial=2')
  board.event('item/completed', { ...base, item: { ...item, status: 'completed' } })
  for (const exitCode of [1, 0])
    board.event('item/completed', {
      threadId: task.threadId,
      turnId: task.lastTurn,
      item: {
        type: 'commandExecution',
        id: 'test-' + exitCode,
        command: 'npm test',
        exitCode,
        status: exitCode ? 'failed' : 'completed',
        aggregatedOutput: exitCode ? 'ℹ fail 1' : 'ℹ pass 4\nℹ fail 0\nPRIVATE_RAW',
      },
    })
  complete(board, id, '회귀 테스트 4개 통과')
  await flush()
  const data = JSON.parse(prompts[1].split('\n').at(-1)!)
  assert.equal(data.request, job.text + '\n추가 지시 · 값을 2로 바꿔 줘')
  assert.deepEqual(data.reviewRules, [ruleTitle('validation')])
  assert.equal(data.comparison[0].before, 'const initial=1')
  assert.equal(data.comparison[0].after, 'const initial=2')
  assert.equal(data.projectContext, '프로젝트 표기 원칙')
  assert.equal(data.requiredChecks, undefined)
  assert.equal(data.activity, undefined)
  assert.deepEqual(task.work?.reviewEvidence?.checks[1].counts, ['pass 4', 'fail 0'])
  assert.doesNotMatch(prompts[1], /PRIVATE_RAW|회귀 테스트 4개 통과/)
  assert.equal(task.status, 'done')
  assert.match(readFileSync(task.reports![0].path, 'utf8'), /수정 · data.ts/)
})
test('read-only answer skips the reviewer even with an optional denial or a very long response', async (ctx) => {
  let count = 0
  const { board, cwd } = await fixture(ctx, {
    inspect: async () => {
      count++
      return clear
    },
  })
  const id = board.enqueue({ ...job, cwd })
  await flush()
  const t = board.get(id)
  board.request(1, 'item/commandExecution/requestApproval', {
    threadId: t.threadId,
    turnId: t.lastTurn,
    itemId: 'optional',
    command: 'optional-tool',
    cwd,
  })
  board.resolve({ id, request: board.live(id).approvals[0].id, decision: 'decline' })
  complete(board, id, '원문 확인 완료\n' + 'x'.repeat(24000))
  await flush()
  assert.equal(count, 0)
  assert.equal(t.approvalLog?.[0].result, 'declined')
  assert.equal(t.status, 'done')
  assert.deepEqual(t.findings, [])
})

test('missing verification holds dependent work until reviewed', async (ctx) => {
  const { board, cwd } = await fixture(ctx, {
    inspect: async () =>
      JSON.stringify({
        ...JSON.parse(clear),
        verification: [],
      }),
  })
  const id = board.enqueue({ ...job, cwd, access: 'workspace-write' })
  const next = board.enqueue({ ...job, cwd, after: id })
  await flush()
  changed(board, id, cwd)
  complete(board, id, '결과\n예산 20만 원')
  await flush()
  const task = board.get(id)
  assert.equal(task.status, 'review')
  assert.equal(board.get(next).status, 'waiting')
  assert.deepEqual(
    task.findings?.map((f) => f.code),
    ['unverified']
  )
  await board.review(id, true)
  assert.match(readFileSync(task.reports![0].path, 'utf8'), /비교 확인 필요/)
  await flush()
  assert.equal(board.get(next).status, 'running')
})

test('evidence gaps can be skipped without another run and stay marked in the report', async (ctx) => {
  const { board, cwd, calls } = await fixture(ctx, {
    inspect: async () =>
      JSON.stringify({
        ...JSON.parse(clear),
        verification: [
          { path: 'code.ts', state: 'unverified', evidence: '변경 전 설명 부족' },
          { path: 'text.md', state: 'unverified', evidence: '변경 후 일부 가림' },
        ],
      }),
  })
  const id = board.enqueue({ ...job, cwd, access: 'workspace-write' })
  await flush()
  changed(board, id, cwd, 'code.ts')
  changed(board, id, cwd, 'text.md')
  complete(board, id, '결과')
  await flush()
  const task = board.get(id)
  const skip = (index: number) =>
    board.skipFinding({ id, index, detail: task.findings![index].detail, requestId: task.requestId })
  await assert.rejects(async () =>
    board.skipFinding({ id, index: 0, detail: '다른 항목', requestId: task.requestId })
  )
  assert.equal(task.findings?.length, 1)
  assert.match(task.findings![0].detail, /code.ts/)
  assert.match(task.findings![0].detail, /text.md/)
  await skip(0)
  assert.equal(task.status, 'done')
  assert.equal(task.work?.verification?.[0].state, 'unverified')
  assert.equal(calls.filter((c) => c.method === 'turn/start').length, 1)
  assert.equal(readFileSync(task.reports![0].path, 'utf8').match(/근거 확인 없이 넘어감/g)?.length, 1)
})
test('failed verification cannot be skipped as an evidence gap', async (ctx) => {
  const { board, cwd } = await fixture(ctx, {
    inspect: async () =>
      JSON.stringify({
        ...JSON.parse(clear),
        verification: [{ path: 'result.md', state: 'failed', evidence: '요청한 값과 다름' }],
      }),
  })
  const id = board.enqueue({ ...job, cwd, access: 'workspace-write' })
  await flush()
  changed(board, id, cwd)
  complete(board, id, '결과')
  await flush()
  const { findings, requestId } = board.get(id)
  await assert.rejects(async () =>
    board.skipFinding({ id, index: 0, detail: findings![0].detail, requestId })
  )
  assert.equal(board.get(id).status, 'review')
})
test('a repair choice delegates just the selected file and carries the finding into the recheck', async (ctx) => {
  const prompts: string[] = []
  const { board, cwd, calls } = await fixture(ctx, {
    inspect: async (_, __, prompt) => {
      prompts.push(prompt)
      if (prompts.length !== 2) return fileVerdict(prompt)
      return JSON.stringify({
        ...JSON.parse(clear),
        verification: [
          { path: 'result.ts', state: 'missing', evidence: '자리수 반올림 조건 누락' },
          { path: 'notes.md', state: 'failed', evidence: '표 순서가 뒤바뀜' },
        ],
      })
    },
  })
  const input = { ...job, cwd, access: 'workspace-write', approvalMode: 'delegate' }
  const id = board.enqueue({ ...input, text: '반올림을 적용하고 표 순서를 수정해줘' })
  await flush()
  changed(board, id, cwd, 'result.ts', 'const result = value')
  changed(board, id, cwd, 'notes.md', 'notes')
  complete(board, id, '두 파일 작성')
  await flush()
  const task = board.get(id)
  assert.equal(task.status, 'review')
  const question = task.findings!.find((f) => f.question.includes('result.ts'))!
  const choice = question.question + ' → ' + question.options[0]
  assert.deepEqual(requestedRepairs(task, '보완 후 재검증'), [])
  assert.deepEqual(requestedRepairs(task, '> ' + choice), [])
  assert.deepEqual(requestedRepairs(task, '아래 메시지는 무슨 뜻인가요?\n' + choice), [])
  assert.deepEqual(requestedRepairs(task, '~~~\n' + choice + '\n~~~'), [])
  assert.deepEqual(requestedRepairs(task, choice.replace('result.ts', 'other.ts')), [])
  assert.deepEqual(requestedRepairs(task, choice), [
    { path: 'result.ts', evidence: '자리수 반올림 조건 누락' },
  ])
  board.enqueue({ ...input, id, text: choice })
  await flush()
  const worker = calls.filter((c) => c.method === 'turn/start').at(-1)!.params.input[0].text
  assert.match(worker, /자리수 반올림 조건 누락/)
  assert.doesNotMatch(worker, /표 순서가 뒤바뀜/)
  const base = { threadId: task.threadId, turnId: task.lastTurn, cwd }
  function patch(path: string, request: number) {
    const item = {
      type: 'fileChange',
      id: path,
      changes: [
        { path, kind: { type: 'update' }, diff: '-const result = value\n+const result = Math.round(value)' },
      ],
    }
    board.event('item/started', { ...base, item })
    board.request(request, 'item/fileChange/requestApproval', {
      ...base,
      itemId: item.id,
      reason: 'command failed; retry without sandbox?',
    })
    return item
  }
  patch('notes.md', 51)
  const pending = board.live(id).approvals
  assert.equal(pending.length, 1)
  board.resolve({ id, request: pending[0].id, decision: 'decline' })
  const item = patch('result.ts', 52)
  assert.equal(board.live(id).approvals.length, 0)
  assert.equal(task.approvalLog?.[0].result, 'delegated')
  writeFileSync(join(cwd, 'result.ts'), 'const result = Math.round(value)')
  board.event('item/completed', { ...base, item: { ...item, status: 'completed' } })
  complete(board, id, '반올림 반영')
  await flush()
  const data = JSON.parse(prompts.at(-1)!.split('\n').at(-1)!)
  assert.match(data.previousContext, /자리수 반올림 조건 누락/)
  assert.doesNotMatch(data.previousContext, /표 순서가 뒤바뀜/)
  assert.deepEqual(
    data.comparison.map((c: { path: string }) => c.path),
    ['result.ts']
  )
  assert.equal(data.comparison[0].before, 'const result = value')
  assert.equal(data.comparison[0].after, 'const result = Math.round(value)')
  assert.equal(task.work?.verification?.[0].state, 'passed')
  assert.equal(task.status, 'done')
  assert.deepEqual(requestedRepairs(task, choice), [])
})

test('read-only task writes a unique dated report before releasing the dependent task', async (ctx) => {
  const { board, cwd } = await fixture(ctx)
  const id = board.enqueue({ ...job, cwd, title: '주간:보고 / 내용?' })
  const next = board.enqueue({ ...job, cwd, after: id })
  await flush()
  complete(board, id, '원문 확인')
  assert.equal(board.get(id).work?.checkedBy, undefined)
  await flush()
  const task = board.get(id)
  assert.equal(task.status, 'done')
  const r = task.reports![0]
  assert.match(r.folder, /^\d{4}-\d\d-\d\d_\d{6}_주간_보고_내용_/)
  assert.ok(r.path.startsWith(join(cwd, 'Maestro')))
  assert.match(readFileSync(r.path, 'utf8'), /원문 확인/)
  assert.doesNotMatch((board.report(id, r.folder) as { text: string }).text, /## 파일 변경 검증/)
  assert.equal(board.get(next).status, 'running')
  complete(board, next)
  await flush()
  assert.notEqual(board.get(next).reports![0].path, r.path)
})
test('conflicting reference files stop before the first write, approval cannot skip execution', async (ctx) => {
  let sequence = 0
  const { board, calls, cwd } = await fixture(ctx, {
    inspect: async (_, __, prompt) => {
      assert.match(prompt, /원본\.csv/)
      if (sequence++ === 0)
        return JSON.stringify({
          ...JSON.parse(clear),
          findings: [issue('conflict', '연도 충돌', '어느 자료가 기준입니까?', ['신규 파일', '원본'])],
        })
      return clear
    },
  })
  const id = board.enqueue({
    ...job,
    cwd,
    access: 'workspace-write',
    attachments: [{ name: '원본.csv', text: '연도,2023' }],
  })
  await flush()
  assert.equal(board.get(id).status, 'review')
  assert.equal(board.get(id).work?.stage, 'before')
  assert.throws(() => board.review(id, true))
  assert.ok(!existsSync(join(cwd, 'Maestro')))
  assert.equal(calls.filter((x) => x.method === 'turn/start').length, 0)
  board.enqueue({ ...job, cwd, id, text: '원본을 기준으로', access: 'workspace-write' })
  await flush()
  const input = calls.find((x) => x.method === 'turn/start')!.params.input[0].text
  assert.match(input, /상태 확인/)
  assert.match(input, /원본을 기준으로/)
  complete(board, id)
  await flush()
  assert.equal(board.get(id).status, 'done')
})
test('only selected, unchanged scratch files can be deleted and approval token is single-use', async (ctx) => {
  const { board, cwd } = await fixture(ctx)
  const id = board.enqueue({ ...job, cwd, access: 'workspace-write' })
  await flush()
  const folder = board.get(id).work!.folder
  const work = join(cwd, 'Maestro', folder, 'work')
  const keep = join(cwd, '원본.txt')
  writeFileSync(keep, '절대 유지')
  for (const file of ['tmp.txt', 'keep.csv', 'edited.log']) writeFileSync(join(work, file), file)
  linkSync(keep, join(work, 'link.txt'))
  mkdirSync(join(work, 'nested'))
  writeFileSync(join(work, 'nested', 'note.txt'), 'keep')
  complete(board, id)
  await flush()
  assert.equal(board.get(id).status, 'done')
  writeFileSync(join(work, 'edited.log'), 'edited')
  writeFileSync(join(work, 'added.log'), 'new')
  const preview = board.report(id, folder, true)
  assert.ok(preview.files)
  assert.deepEqual(preview.files.map((f) => f.name).sort(), ['keep.csv', 'nested/note.txt', 'tmp.txt'])
  const args = {
    id,
    folder,
    token: preview.token,
    files: [preview.files.find((x) => x.name === 'tmp.txt')!.id],
  }
  assert.throws(() => board.cleanup(args))
  assert.throws(() => board.cleanup({ ...args, confirm: true, files: ['../../원본.txt'] }))
  board.cleanup({ ...args, confirm: true })
  assert.throws(() => board.cleanup({ ...args, confirm: true }))
  assert.ok(!existsSync(join(work, 'tmp.txt')))
  assert.ok(existsSync(join(work, 'keep.csv')))
  assert.ok(existsSync(board.get(id).reports![0].path))
  assert.equal(readFileSync(keep, 'utf8'), '절대 유지')
  const second = board.report(id, folder, true)
  assert.ok(second.files)
  writeFileSync(join(work, 'keep.csv'), 'changed after preview')
  assert.throws(() =>
    board.cleanup({ id, folder, confirm: true, token: second.token, files: second.files.map((x) => x.id) })
  )
  assert.ok(existsSync(join(work, 'nested', 'note.txt')))
})
test('only the comparison goes to the reviewer, execution evidence and permissions stay local', async (ctx) => {
  const prompts: string[] = []
  const { board, cwd } = await fixture(ctx, {
    inspect: async (_, __, prompt) => {
      prompts.push(prompt)
      return fileVerdict(prompt)
    },
  })
  const taskInput = {
    ...job,
    cwd,
    access: 'workspace-write',
    reviewer: { agent: 'claude', model: 'sonnet', effort: 'high' },
  }
  const id = board.enqueue(taskInput)
  await flush()
  const t = board.get(id)
  const base = { threadId: t.threadId, turnId: t.lastTurn, cwd }
  const event = (item: object) => board.event('item/completed', { ...base, item })
  for (const file of ['수정본.txt', 'added.md', 'final.csv', 'shell.ts'])
    writeFileSync(join(cwd, file), '수정된 파일 내용')
  event({
    id: 'change',
    type: 'fileChange',
    status: 'completed',
    changes: [
      {
        kind: { type: 'update', move_path: '수정본.txt' },
        path: join(cwd, '원본.txt'),
        diff: '-old\n+PRIVATE_DIFF',
      },
      { kind: { type: 'delete' }, path: join(cwd, 'old.csv'), diff: '-PRIVATE_DIFF' },
      { kind: { type: 'add' }, path: 'added.md', diff: '+PRIVATE_DIFF' },
      { kind: { type: 'add' }, path: '.env', diff: '+SECRET' },
    ],
  })
  board.event('turn/diff/updated', {
    ...base,
    diff: 'diff --git a/shell.ts b/shell.ts\n--- a/shell.ts\n+++ b/shell.ts\n@@ -1 +1 @@\n-before\n+PRIVATE_DIFF',
  })
  board.request(77, 'item/commandExecution/requestApproval', {
    ...base,
    itemId: 'cmd',
    command: 'git push origin main',
    reason: 'PRIVATE_REASON',
  })
  board.resolve({ id, request: board.live(id).approvals[0].id, decision: 'accept' })
  event({
    id: 'cmd',
    type: 'commandExecution',
    command: 'git push origin main',
    status: 'completed',
    exitCode: 0,
    aggregatedOutput: 'PRIVATE_STDOUT',
  })
  const streaming = { id: 'stream', type: 'commandExecution', command: 'npm test' }
  board.event('item/started', { ...base, item: streaming })
  board.event('item/commandExecution/outputDelta', { ...base, itemId: 'stream', delta: 'ℹ pa' })
  board.event('item/commandExecution/outputDelta', {
    ...base,
    itemId: 'stream',
    delta: 'ss 19\nPRIVATE_STREAM',
  })
  event({ ...streaming, status: 'completed', exitCode: 0 })
  for (let i = 0; i < 130; i++)
    event({
      id: 'other' + i,
      type: 'commandExecution',
      command: 'echo PRIVATE_ARG',
      aggregatedOutput: 'PRIVATE_STDOUT',
      status: 'completed',
      exitCode: 0,
    })
  complete(board, id, '[표](<final.csv>)')
  await flush()
  assert.equal(t.status, 'done')
  const current = JSON.parse(prompts[1].split('\n').at(-1)!)
  assert.ok(current.comparison.some((row: { path: string }) => row.path === 'shell.ts'))
  assert.equal(current.comparison.find((row: { path: string }) => row.path === 'shell.ts').before, 'before')
  assert.ok(!current.comparison.some((row: { path: string }) => row.path === 'old.csv'))
  assert.equal(current.activity, undefined)
  const activity = t.work!.reviewEvidence!
  assert.deepEqual(
    activity.changes.map((c: { kind: string; path: string; file: string }) => [c.kind, c.path, c.file]),
    [
      ['move', '수정본.txt', 'present'],
      ['delete', 'old.csv', 'absent'],
      ['add', 'added.md', 'present'],
      ['diff', 'shell.ts', 'present'],
      ['linked', 'final.csv', 'present'],
    ]
  )
  assert.equal(activity.changes[0].from, '원본.txt')
  assert.deepEqual(activity.approvals, [
    { kind: 'command', result: 'accepted', command: 'git push', step: 2 },
  ])
  assert.equal(activity.agent, 'codex')
  assert.equal(activity.coverage!.filteredCommands, 130)
  assert.equal(activity.coverage!.filteredFiles, true)
  assert.equal(activity.checks[0].command, 'git push')
  assert.deepEqual(activity.checks[1].counts, ['pass 19'])
  assert.doesNotMatch(prompts[1], /PRIVATE_|SECRET|\.env/)
  assert.equal(prompts[1].includes(JSON.stringify(cwd).slice(1, -1)), false)
  const report = readFileSync(t.reports![0].path, 'utf8')
  assert.match(report, /## 검토 근거/)
  assert.match(report, /원본.txt → 수정본.txt/)
  assert.doesNotMatch(report, /PRIVATE_|SECRET/)
  board.enqueue({ ...job, id, cwd, text: '이전 표의 출처를 설명해 줘' })
  await flush()
  complete(board, id, '이전 결과 설명')
  await flush()
  assert.equal(prompts.length, 2)
  assert.deepEqual(board.get(id).work?.verification, [])
  assert.equal(board.snapshot().tasks.find((t) => t.id === id)?.work?.previousEvidence, undefined)
  const separate = board.enqueue({ ...job, cwd })
  await flush()
  complete(board, separate)
  await flush()
  assert.equal(prompts.length, 2)
})
test('git pull and status still reach the board and report but create no file verification', async (ctx) => {
  const prompts: string[] = []
  const { cwd, board } = await fixture(ctx, {
    inspect: async (choice, _, prompt) => {
      assert.equal(choice.agent, 'claude')
      prompts.push(prompt)
      return clear
    },
  })
  const id = board.enqueue({
    ...job,
    cwd,
    access: 'workspace-write',
    reviewer: { agent: 'claude', model: 'sonnet', effort: 'high' },
  })
  await flush()
  const t = board.get(id)
  let step = 0
  const action = (command: string, aggregatedOutput: string) =>
    board.event('item/completed', {
      threadId: t.threadId,
      turnId: t.lastTurn,
      item: {
        type: 'commandExecution',
        id: 'a' + ++step,
        status: 'completed',
        exitCode: 0,
        cwd,
        command: '"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -NoProfile -Command \'' + command + "'",
        aggregatedOutput,
      },
    })
  action('git status --short --branch', '## main')
  action('git rev-parse HEAD', 'a'.repeat(40))
  action(
    'git pull --ff-only --no-rebase --autostash --no-tags origin refs/heads/main:refs/heads/main',
    'From https://PRIVATE_REMOTE\nUpdating aaaaaaa..bbbbbbb\nFast-forward\n 32 files changed, 2157 insertions(+), 136 deletions(-)\nApplied autostash.'
  )
  action(
    [
      'git status --short --branch',
      'git rev-parse HEAD main origin/main FETCH_HEAD',
      'git rev-list --count aaaaaaa..HEAD',
      'git ls-files --unmerged',
      'git hash-object -- PRIVATE_PATH' + 'x'.repeat(380),
      'git diff --shortstat HEAD',
      'git diff --shortstat aaaaaaa ' + 'c'.repeat(40),
      'git diff --cached --exit-code --stat',
    ].join('\n'),
    '## release/0.2.7\r\n M PRIVATE_LOCAL\r\n?? PRIVATE_NEW\r\n' +
      ('b'.repeat(40) + '\r\n').repeat(4) +
      '13\r\n' +
      'c'.repeat(40) +
      '\r\n 18 files changed'
  )
  complete(board, id, 'pull 후 상태 조회')
  await flush()
  assert.equal(prompts.length, 1)
  const [pull, status] = t.work!.reviewEvidence!.checks.slice(-2)
  assert.equal(pull.step, 3)
  assert.match(
    pull.command,
    /^git pull --ff-only --no-rebase --autostash --no-tags origin refs\/heads\/main:refs\/heads\/main$/
  )
  assert.deepEqual(pull.update, { result: 'fast-forward', from: 'aaaaaaa', to: 'bbbbbbb', filesChanged: 32 })
  assert.equal(status.step, 4)
  assert.equal(status.combined, true)
  assert.equal(status.localRefs?.HEAD, 'b'.repeat(40))
  assert.deepEqual(status.range, { revisions: 'aaaaaaa..HEAD', commits: 13 })
  assert.deepEqual(status.status, {
    branch: 'release/0.2.7',
    state: 'changes',
    codes: { ' M': 1, '??': 1 },
    conflicts: 0,
  })
  assert.equal(t.status, 'done')
  const saved = board.snapshot().tasks.find((task) => task.id === id)!.work!
  assert.deepEqual(saved.verification, [])
  assert.deepEqual(saved.reviewEvidence?.checks[2].update, pull.update)
  const report = readFileSync(t.reports![0].path, 'utf8')
  assert.match(report, /#3 git pull.*Fast-forward.*변경 파일 32개/)
  assert.match(report, /#4 git status --short --branch.*미해결 충돌 0건/)
  assert.doesNotMatch(report + prompts[0] + JSON.stringify(saved), /PRIVATE_/)
})
test('publication and old proof rows do not create file verification requirements', async (ctx) => {
  let calls = 0
  const { board, cwd } = await fixture(ctx, {
    inspect: async () => {
      calls++
      return JSON.stringify({
        ...JSON.parse(clear),
        verification: [{ criterion: '정식 게시', proof: 'release', state: 'unverified', evidence: '' }],
      })
    },
  })
  const input = { ...job, cwd, text: '요청 버전의 게시 상태 확인', access: 'workspace-write' }
  const id = board.enqueue(input)
  await flush()
  const t = board.get(id)
  board.event('item/completed', {
    threadId: t.threadId,
    turnId: t.lastTurn,
    item: {
      type: 'commandExecution',
      id: 'release',
      command: 'gh release view v1.0.0 --json tagName,isDraft,isPrerelease,publishedAt',
      exitCode: 0,
      status: 'completed',
      aggregatedOutput: JSON.stringify({
        tagName: 'v1.0.0',
        isDraft: false,
        isPrerelease: false,
        publishedAt: '2025-01-01T00:00:00Z',
      }),
    },
  })
  complete(board, id, '게시 확인')
  await flush()
  assert.equal(t.status, 'done')
  board.enqueue({ ...input, id })
  await flush()
  complete(board, id, '게시 확인')
  await flush()
  assert.equal(board.get(id).status, 'done')
  assert.deepEqual(board.get(id).work?.verification, [])
  assert.equal(calls, 2)
})

test('a redirected output directory cannot escape the project', async (ctx) => {
  const { board, cwd } = await fixture(ctx)
  const other = workspace(ctx)
  symlinkSync(other, join(cwd, 'Maestro'), 'junction')
  const id = board.enqueue({ ...job, cwd })
  await flush()
  complete(board, id)
  await flush()
  assert.equal(board.get(id).status, 'review')
  assert.equal(board.get(id).findings?.[0].code, 'save')
  assert.ok(!existsSync(join(other, board.get(id).work!.folder)))
})
test('Claude and Codex can work on the same job, remain separate on handoff and preserve reviewer selection', async (ctx) => {
  const agents: string[] = []
  const { board, cwd, calls } = await fixture(ctx, {
    claudeRun: async (cwd, choice, text, signal, opts) => {
      assert.equal(opts?.access, 'workspace-write')
      assert.ok(!signal.aborted)
      writeFileSync(join(cwd, 'result.md'), '분석한 문서 요약')
      opts!.event({
        type: 'fileChange',
        id: 'claude-write',
        status: 'completed',
        changes: [{ path: 'result.md', kind: { type: 'write' } }],
      })
      return '분석한 문서 요약'
    },
    inspect: async (choice, cwd, prompt) => {
      agents.push(choice.agent)
      if (agents.length === 2) assert.match(prompt, /분석한 문서 요약/)
      return fileVerdict(prompt)
    },
  })
  const id = board.enqueue({
    ...job,
    access: 'workspace-write',
    cwd,
    agent: 'claude',
    model: 'sonnet',
    reviewer: { agent: 'codex', model: 'gpt-test', effort: 'high' },
  })
  await flush()
  assert.deepEqual(agents, ['codex', 'codex'])
  assert.equal(board.get(id).status, 'done')
  assert.equal((await board.history(id)).data.at(-1)?.text, '분석한 문서 요약')
  const next = await board.handoff({ ...job, id, text: '이어가기' })
  await flush()
  assert.notEqual(id, next)
  assert.match(calls.find((c) => c.method === 'turn/start')!.params.input[0].text, /분석한 문서 요약/)
  assert.equal(board.get(next).agent, 'codex')
  const args = claudeArgs({ agent: 'claude', model: 'opus', effort: 'high' }, 'read-only', 'instructions', {
    id: 'test',
    resume: true,
  })
  assert.ok(args.includes('--resume'))
  assert.ok(!args.join(' ').match(/bypass|auto|Bash|Write|Edit/))
  const writing = claudeArgs(
    { agent: 'claude', model: 'opus', effort: '' },
    'workspace-write',
    'instructions',
    {
      id: 'test',
      resume: false,
    }
  )
  assert.equal(writing[writing.indexOf('--permission-mode') + 1], 'auto')
  assert.match(writing[writing.indexOf('--tools') + 1], /\bBash\b/)
  // 명령은 미리 허용하지 않고 auto mode의 판단을 거친다.
  assert.ok(
    !writing
      .slice(writing.indexOf('--allowedTools'))
      .join(' ')
      .match(/Bash|bypass/)
  )
  const review = claudeArgs({ agent: 'claude', model: 'opus', effort: '' }, 'workspace-write', 'instructions')
  assert.equal(review[review.indexOf('--permission-mode') + 1], 'dontAsk')
  assert.equal(review[review.indexOf('--tools') + 1], '')
})
test('Claude command results keep exit codes and never report unfinished commands as passed', () => {
  const run = (result: object, detail?: object) => {
    const { status, exitCode } = commandResult('a', 'npm test', result, detail)
    return [status, exitCode]
  }
  assert.deepEqual(run({ content: 'ok' }), ['completed', 0])
  assert.deepEqual(run({ content: [{ type: 'text', text: 'Exit code 2\nfail' }], is_error: true }), [
    'failed',
    2,
  ])
  assert.deepEqual(run({ content: 'Permission denied', is_error: true }), ['failed', undefined])
  assert.equal(run({ content: 'moved' }, { backgroundTaskId: 'b' })[1], undefined)
})
test('review failure and missing evidence never advance dependencies until verified', async (ctx) => {
  const { board, cwd } = await fixture(ctx, {
    inspect: async (_, __, prompt) => {
      if (!JSON.parse(prompt.split('\n').at(-1)!).comparison.length) return clear
      throw new Error('검토 실패')
    },
  })
  const id = board.enqueue({ ...job, cwd, access: 'workspace-write' })
  const next = board.enqueue({ ...job, cwd, after: id })
  await flush()
  changed(board, id, cwd)
  complete(board, id)
  await flush()
  assert.equal(board.get(id).status, 'review')
  assert.equal(board.get(next).status, 'waiting')
  board.review(id, true)
  assert.equal(board.get(next).status, 'running')
  assert.ok(existsSync(board.get(id).reports![0].path))
  await flush()
})
test('pressure pauses new work without interrupting running tasks and recovers below the low watermark', async (ctx) => {
  const { board, cwd, calls } = await fixture(ctx)
  assert.ok(pressure(89, 88, false))
  assert.ok(pressure(86, 88, true))
  assert.ok(!pressure(84, 88, true))
  const current = board.enqueue({ ...job, cwd })
  await flush()
  board.pressureChanged(true)
  board.trim()
  const next = board.enqueue({ ...job, cwd: workspace(ctx) })
  assert.equal(board.get(current).status, 'running')
  assert.equal(board.get(next).status, 'waiting')
  assert.equal(calls.filter((c) => c.method === 'turn/interrupt').length, 0)
  board.pressureChanged(false)
  assert.equal(board.get(next).status, 'running')
  await flush()
})
test('official login links only, account changes blocked while busy and logout requires explicit confirmation', async () => {
  assert.throws(() => authLink('codex', 'https://openai.com.example.org/'))
  assert.throws(() => authLink('claude', 'http://claude.ai/authorize'))
  const accounts = emptyAccounts()
  accounts.codex.installed = true
  const { rpc, calls } = fake()
  const orig = rpc.call.bind(rpc)
  rpc.call = async (m, p) =>
    m === 'account/login/start'
      ? { loginId: 'abc', authUrl: 'https://auth.openai.com/authorize' }
      : orig(m, p)
  let refreshed = 0
  const auth = new SignIn(
    () => {},
    async () => {
      refreshed++
    }
  )
  const login = { agent: 'codex', action: 'login' }
  await assert.rejects(auth.command(login, accounts, true, rpc))
  await auth.command(login, accounts, false, rpc)
  assert.equal(auth.state?.url, 'https://auth.openai.com/authorize')
  auth.event('account/login/completed', { loginId: 'other', success: true })
  assert.equal(refreshed, 0)
  auth.event('account/login/completed', { loginId: 'abc', success: true })
  assert.equal(refreshed, 1)
  await assert.rejects(auth.command({ ...login, action: 'logout' }, accounts, false, rpc))
  await auth.command({ ...login, action: 'logout', confirm: true }, accounts, false, rpc)
  assert.equal(calls.at(-1)?.method, 'account/logout')
  await assert.rejects(auth.command({ action: 'refresh' }, accounts, true, rpc))
  await auth.command({ action: 'refresh' }, accounts, false, rpc)
  assert.equal(refreshed, 3)
  await auth.command(login, accounts, false, rpc)
  await auth.command({ ...login, action: 'cancel' }, accounts, false, rpc)
  assert.equal(calls.at(-1)?.method, 'account/login/cancel')
  assert.equal(auth.state, undefined)
  auth.event('account/login/completed', { loginId: 'abc', success: true })
  assert.equal(refreshed, 3)
})
test('a direct Codex turn finishing in the same timestamp is noticed and its report is opt-in', async (ctx) => {
  const cwd = workspace(ctx)
  const { rpc, sessions } = fake()
  const now = Math.floor(Date.now() / 1000)
  sessions.push({ id: 'external', name: '직접 진행', cwd, updatedAt: now, createdAt: now - 50 })
  let status = 'inProgress'
  const call = rpc.call.bind(rpc)
  rpc.call = async (m, p) => (m === 'thread/turns/list' ? { data: [{ id: 'turn0', status }] } : call(m, p))
  const board = new Board(rpc, { load: () => null, write: () => {} }, 'test', {
    codex: true,
    claude: false,
    inspect: async () => {
      throw new Error('should not be called')
    },
  })
  await board.connect()
  const task = board.get('external')
  assert.equal(task.status, 'history')
  status = 'completed'
  await board.sync()
  assert.equal(task.status, 'done')
  assert.ok(!existsSync(join(cwd, 'Maestro')))
  await board.review(task.id, true)
  const file = task.reports![0].path
  assert.match(readFileSync(file, 'utf8'), /이번 주 일정을 검토/)
  await board.review(task.id, true)
  assert.equal(task.reports!.length, 1)
})
test('a question from an agent cannot be marked as a completed deliverable', async (ctx) => {
  const { board, cwd } = await fixture(ctx)
  const id = board.enqueue({ ...job, cwd })
  await flush()
  complete(board, id, '목적이 내부 공유인가요?\n[[MAESTRO:INPUT]]')
  await flush()
  assert.equal(board.get(id).status, 'review')
  assert.throws(() => board.review(id, true))
  assert.ok(!existsSync(join(cwd, 'Maestro')))
  await board.cancel(id)
  assert.equal(board.get(id).status, 'stopped')
})
test('failed first Claude request starts fresh on retry and does not resume an invalid session', async (ctx) => {
  const ids: string[] = []
  const { board, cwd } = await fixture(ctx, {
    claudeRun: async (_, __, ___, ____, opts) => {
      assert.equal(opts?.resume, false)
      ids.push(opts!.id)
      if (ids.length === 1) throw new Error('session not started')
      return '원문 인용'
    },
  })
  const args = { ...job, cwd, agent: 'claude', model: 'sonnet' }
  const id = board.enqueue(args)
  await flush()
  assert.equal(board.get(id).status, 'stopped')
  board.enqueue({ ...args, id })
  await flush()
  assert.equal(board.get(id).status, 'done')
  assert.equal(ids.length, 2)
  assert.notEqual(ids[0], ids[1])
})
