import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { fake, job, flush, complete } from './fixture.ts'
import { finishPolicy, messageOf, overlaps } from '../server/policy.ts'

test('lists history without resuming threads, queues a reply with the selected model and effort', async () => {
  const { board, sessions, calls } = fake()
  sessions.push({ id: 'local', name: '기존 업무', cwd: process.cwd(), updatedAt: 100, createdAt: 95 })
  await board.connect()
  assert.equal(board.get('local').status, 'done')
  const history = await board.history('local')
  assert.deepEqual(
    history.data.map((m) => m.role),
    ['user', 'change', 'agent']
  )
  assert.ok(!calls.some((c) => c.method === 'thread/resume'))
  const id = board.enqueue({
    ...job,
    id: 'local',
    effort: 'high',
    model: 'gpt-6.2-astra',
    access: 'workspace-write',
  })
  await flush()
  assert.equal(id, 'local')
  const args = calls.find((c) => c.method === 'thread/resume')!.params
  assert.equal(args.threadId, id)
  assert.equal(args.sandbox, 'workspace-write')
  assert.equal(args.approvalPolicy, 'on-request')
  const turn = calls.find((c) => c.method === 'turn/start')!.params
  assert.equal(turn.effort, 'high')
  assert.equal(turn.model, 'gpt-6.2-astra')
  assert.equal(turn.input[1].name, 'maestro-orchestrator')
  assert.throws(() => board.enqueue({ ...job, id }))
  await board.steer(id, '검증도 진행')
  assert.equal(calls.at(-1)?.params.expectedTurnId, board.get(id).lastTurn)
  complete(board, id)
  assert.equal(board.get(id).status, 'review')
  board.review(id, true)
  assert.equal(board.get(id).verified, true)
})
test('scheduler skips blocked folders and honors the global cap and review dependency', async () => {
  const { board } = fake()
  await board.connect()
  const first = board.enqueue({ ...job, cwd: resolve('src') })
  const second = board.enqueue({ ...job, cwd: resolve('src') })
  const third = board.enqueue({ ...job, cwd: resolve('server') })
  const after = board.enqueue({ ...job, cwd: resolve('public'), after: first })
  const last = board.enqueue({ ...job, cwd: resolve('test') })
  await flush()
  assert.deepEqual(
    [first, second, third, after, last].map((k) => board.get(k).status),
    ['running', 'waiting', 'running', 'waiting', 'waiting']
  )
  assert.match(board.get(second).info!, /폴더/)
  assert.match(board.get(last).info!, /한도/)
  complete(board, first)
  await flush()
  assert.equal(board.get(second).status, 'running')
  complete(board, third)
  assert.equal(board.get(after).status, 'waiting')
  assert.equal(board.get(last).status, 'running')
  board.review(first, true)
  complete(board, second)
  assert.equal(board.get(after).status, 'running')
  assert.ok(overlaps(resolve('.'), resolve('src')))
  assert.ok(!overlaps(resolve('src'), resolve('src-other')))
})
test('approvals keep the slot reserved, cannot be replayed and never grant persistent access', async () => {
  const { board, replies } = fake()
  await board.connect()
  const id = board.enqueue(job)
  const next = board.enqueue(job)
  await flush()
  const t = board.get(id)
  const p = { threadId: t.threadId, turnId: t.lastTurn }
  board.request(1, 'item/commandExecution/requestApproval', { ...p, command: 'echo test' })
  board.request(2, 'item/fileChange/requestApproval', { ...p, grantRoot: 'project' })
  const [a, b] = board.live(id).approvals
  assert.equal(t.status, 'review')
  assert.equal(t.needsInput, true)
  assert.throws(() => board.review(id, true))
  assert.throws(() => board.resolve({ id, request: a.id, decision: 'acceptForSession' }))
  board.resolve({ id, request: a.id, decision: 'decline' })
  assert.equal(t.needsInput, true)
  assert.throws(() => board.resolve({ id, request: a.id, decision: 'accept' }))
  board.resolve({ id, request: b.id, decision: 'accept' })
  assert.deepEqual(
    replies.map((r) => r.result.decision),
    ['decline', 'accept']
  )
  assert.equal(t.status, 'running')
  board.request(3, 'item/tool/requestUserInput', {
    ...p,
    questions: [{ id: 'q1', question: '어느 쪽인가요?' }],
  })
  assert.equal(board.get(next).status, 'waiting')
  board.resolve({ id, request: board.live(id).approvals[0].id, answers: { q1: 'A' } })
  assert.deepEqual(replies.at(-1)?.result.answers, { q1: { answers: ['A'] } })
  board.request(4, 'item/permissions/requestApproval', p)
  assert.deepEqual(replies.at(-1)?.result, { permissions: {}, scope: 'turn' })
  complete(board, id)
  assert.equal(board.get(next).status, 'running')
})
test('rejects dependency cycles without losing the original review', async () => {
  const { board } = fake()
  await board.connect()
  const a = board.enqueue(job)
  await flush()
  complete(board, a)
  const b = board.enqueue({ ...job, after: a })
  assert.throws(() => board.enqueue({ ...job, id: a, after: b }), /순환/)
  assert.equal(board.get(a).status, 'review')
  assert.equal(board.get(b).status, 'waiting')
  board.review(a, true)
  assert.equal(board.get(b).status, 'running')
})
test('a newer response in another client requires a fresh review for managed sessions', async () => {
  const { board, sessions } = fake()
  await board.connect()
  const a = board.enqueue(job)
  await flush()
  complete(board, a)
  board.review(a, true)
  const t = board.get(a)
  sessions.push({ id: t.threadId, cwd: t.cwd, createdAt: t.created / 1000, updatedAt: t.updated / 1000 + 3 })
  await board.sync()
  assert.equal(board.get(a).status, 'review')
  assert.equal(board.get(a).verified, false)
})
test('automatic completion only applies to plain answers from read-only turns', async () => {
  const { board } = fake()
  await board.connect()
  const settings = { parallel: 1, review: 'changes', skill: true } as const
  board.configure(settings)
  const id = board.enqueue(job)
  await flush()
  complete(board, id)
  assert.equal(board.get(id).status, 'done')
  assert.equal(finishPolicy('요청\n[[MAESTRO:INPUT]]', 'read-only', false, settings).status, 'review')
  assert.equal(finishPolicy('[[MAESTRO:BLOCKED]]', 'read-only', false, settings).status, 'review')
  assert.equal(finishPolicy('[[RELAY:INPUT]]', 'read-only', false, settings).status, 'review')
  assert.equal(finishPolicy('', 'read-only', false, settings).status, 'review')
  assert.equal(finishPolicy('ok', 'read-only', true, settings).status, 'review')
  assert.equal(finishPolicy('ok', 'workspace-write', false, settings).status, 'review')
})
test('disconnects and server restart never silently repeat a prompt', async () => {
  const { board, stored } = fake()
  await board.connect()
  const first = board.enqueue(job)
  const second = board.enqueue(job)
  await flush()
  const recovered = fake(stored())
  await recovered.board.connect()
  assert.equal(recovered.board.get(first).status, 'stopped')
  assert.equal(recovered.board.get(second).status, 'stopped')
  assert.equal(recovered.board.get(second).queued?.text, job.text)
  assert.ok(!recovered.calls.some((c) => c.method === 'turn/start'))
  board.disconnect('test')
  assert.equal(board.get(first).status, 'stopped')
  assert.throws(() => board.enqueue(job))
})
test('rejects unusable settings, unknown models, invalid paths and unrecognized access', async () => {
  const { board, calls } = fake()
  await board.connect()
  for (const args of [
    { model: 'x' },
    { effort: 'x' },
    { access: 'danger-full-access' },
    { text: '' },
    { cwd: 'relative-path' },
    { after: 'missing' },
  ]) {
    assert.throws(() => board.enqueue({ ...job, ...args }))
  }
  assert.throws(() => board.configure({ parallel: 100, review: 'always', skill: true }))
  assert.ok(!calls.some((c) => c.method === 'thread/start'))
  assert.equal(messageOf({ type: 'reasoning', content: ['private'] }, '1'), null)
})
test('cancels queued and active work and ignores late events from older turns', async () => {
  const { board, calls } = fake()
  await board.connect()
  const id = board.enqueue(job)
  const waiting = board.enqueue(job)
  await flush()
  const t = board.get(id)
  board.event('turn/completed', { threadId: t.threadId, turn: { id: 'old', status: 'completed' } })
  assert.equal(t.status, 'running')
  await board.cancel(waiting)
  assert.equal(board.get(waiting).status, 'stopped')
  await board.cancel(id)
  assert.equal(calls.at(-1)?.method, 'turn/interrupt')
  assert.equal(board.get(id).status, 'running')
  complete(board, id, '', 'interrupted')
  assert.equal(board.get(id).status, 'stopped')
  assert.equal(calls.filter((c) => c.method === 'turn/start').length, 1)
})
