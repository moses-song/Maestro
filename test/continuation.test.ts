import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as wait } from 'node:timers/promises'
import { realpathSync } from 'node:fs'
import { fake, job, complete, flush } from './fixture.ts'
import { dashboard } from '../server/http.ts'
import type { Payload } from '../server/codex.ts'
import type { Saved } from '../server/store.ts'

const original = 'source'
const cwd = realpathSync.native('.')
const conflict = 'thread source already has an active writer'
const request = {
  id: original,
  ...job,
  attachments: [{ name: 'memo.txt', text: '첨부 내용' }],
  effort: 'high',
}
async function setup(saved?: Saved | null) {
  const { board, rpc, sessions, calls, stored } = fake(saved)
  const source = { id: original, cwd, updatedAt: 10, createdAt: 1, name: '원본' }
  sessions.push(source)
  const read = rpc.call.bind(rpc)
  const behavior = {
    busy: false,
    error: conflict,
    release: false,
    turn: 'turn0',
    changeWhileForking: false,
    wrongAccess: false,
  }
  const records: { method: string; params: Payload }[] = []
  rpc.call = async (method, p) => {
    records.push({ method, params: p })
    if (method === 'thread/resume' && p.threadId === original && behavior.error) {
      const reason = behavior.error
      if (behavior.release) behavior.error = ''
      throw new Error(reason)
    }
    if (method === 'thread/read') return { thread: { ...source, status: { type: 'notLoaded' } } }
    if (method === 'thread/turns/list' && p.threadId === original)
      return { data: [{ id: behavior.turn, status: behavior.busy ? 'inProgress' : 'completed' }] }
    if (method === 'thread/fork') {
      if (behavior.changeWhileForking) behavior.turn = 'changed'
      return {
        thread: { id: 'new', forkedFromId: original, status: { type: 'idle' }, ephemeral: false },
        cwd,
        sandbox: { type: behavior.wrongAccess ? 'workspaceWrite' : 'readOnly' },
      }
    }
    return read(method, p)
  }
  await board.connect()
  const count = (method: string) => records.filter((r) => r.method === method).length
  const params = (method: string) => records.find((r) => r.method === method)!.params
  const settle = async () => {
    const end = Date.now() + 5000
    while (board.get(original).status === 'running' && !board.get(original).started && Date.now() < end)
      await wait(15)
    return board.get(original)
  }
  return { board, behavior, source, count, params, settle, stored, sessions, calls, rpc }
}

test('transient writer conflict resumes original and dispatches the turn exactly once', async () => {
  const f = await setup()
  f.behavior.release = true
  f.board.enqueue(request)
  const t = await f.settle()
  assert.equal(t.started, true)
  assert.equal(t.threadId, original)
  assert.equal(f.count('thread/resume'), 2)
  assert.equal(f.count('thread/fork'), 0)
  assert.equal(f.count('turn/start'), 1)
})
test('persistent idle writer branches through the pinned turn, preserves options, file and task identity', async () => {
  const f = await setup()
  f.board.enqueue(request)
  const t = await f.settle()
  assert.equal(t.threadId, 'new')
  assert.equal(t.started, true)
  assert.equal(f.count('thread/fork'), 1)
  assert.equal(f.count('turn/start'), 1)
  assert.deepEqual(f.params('thread/fork'), {
    ...f.params('thread/resume'),
    lastTurnId: 'turn0',
    ephemeral: false,
  })
  const start = f.params('turn/start')
  assert.equal(start.threadId, 'new')
  assert.equal(start.effort, 'high')
  assert.match(start.input[0].text, /첨부 내용/)
  assert.equal(f.params('thread/fork').sandbox, 'read-only')
  f.board.event('turn/completed', { threadId: original, turn: { id: t.lastTurn, status: 'completed' } })
  assert.equal(t.status, 'running')
  complete(f.board, original)
  await flush()
  assert.equal(f.params('thread/unsubscribe').threadId, 'new')
  const restart = await setup(f.stored())
  assert.equal(restart.board.get(original).threadId, 'new')
  assert.equal(restart.board.snapshot().tasks.length, 1)
  restart.sessions.push({ id: 'new', cwd, updatedAt: 12, createdAt: 11 })
  await restart.board.sync()
  assert.equal(restart.board.snapshot().tasks.length, 1)
  restart.source.updatedAt++
  await restart.board.sync()
  assert.equal(restart.board.snapshot().tasks.length, 2)
  assert.equal(restart.board.get(original).threadId, 'new')
  restart.board.enqueue(request)
  await restart.settle()
  assert.equal(restart.params('thread/resume').threadId, 'new')
  assert.equal(restart.count('thread/fork'), 0)
})

test('busy, changed or unverifiable threads stay unsent, even if the source changes during a fork', async () => {
  await Promise.all(
    ['busy', 'changed', 'race', 'access'].map(async (reason) => {
      const f = await setup()
      f.behavior.busy = reason === 'busy'
      if (reason === 'changed') f.behavior.turn = 'other'
      f.behavior.changeWhileForking = reason === 'race'
      f.behavior.wrongAccess = reason === 'access'
      f.board.enqueue(request)
      const t = await f.settle()
      assert.equal(t.writerBlocked, true, reason)
      assert.equal(t.queued?.attachments?.[0].name, 'memo.txt')
      assert.equal(t.threadId, original)
      assert.equal(f.count('turn/start'), 0)
      assert.equal(f.count('thread/fork'), ['race', 'access'].includes(reason) ? 1 : 0)
      assert.equal(f.count('thread/unsubscribe'), f.count('thread/fork'))
      assert.doesNotMatch(t.info!, /active writer/)
    })
  )
})

test('cancellation, unrelated failures and ambiguous submission do not cause a fork or replay', async () => {
  const f = await setup()
  f.board.enqueue(request)
  await flush()
  await f.board.cancel(original)
  const t = await f.settle()
  assert.equal(t.status, 'stopped')
  assert.equal(f.count('thread/fork'), 0)
  assert.equal(f.count('turn/start'), 0)
  for (const error of ['connection lost', 'thread someone-else already has an active writer']) {
    const g = await setup()
    g.behavior.error = error
    g.board.enqueue(request)
    await g.settle()
    assert.equal(g.count('thread/resume'), 1)
    assert.equal(g.count('thread/fork'), 0)
    assert.equal(g.count('turn/start'), 0)
  }
  const h = await setup()
  h.behavior.error = ''
  let attempts = 0
  const call = h.rpc.call.bind(h.rpc)
  h.rpc.call = async (method, p) => {
    if (method === 'turn/start') {
      attempts++
      throw new Error('turn/start timeout')
    }
    return call(method, p)
  }
  h.board.enqueue(request)
  assert.equal((await h.settle()).writerBlocked, undefined)
  assert.equal(attempts, 1)
  assert.equal(h.count('thread/fork'), 0)
})

test('an old blocked request survives sync and reload, retry requires its current request ID', async (ctx) => {
  const previous = await setup()
  previous.behavior.error = 'temporary error'
  previous.board.enqueue(request)
  await previous.settle()
  const saved = previous.stored()!
  saved.tasks[0].info = conflict
  const f = await setup(saved)
  const task = f.board.get(original)
  assert.equal(task.writerBlocked, true)
  assert.doesNotMatch(task.info!, /active writer/)
  // External activity can predate the local timestamp of the failed send.
  f.source.updatedAt = 11
  f.behavior.turn = 'external'
  await f.board.sync()
  assert.equal(task.queued?.text, job.text)
  assert.equal(task.lastTurn, 'external')
  assert.equal(f.count('turn/start'), 0)
  const { server } = dashboard(
    { board: f.board, snapshot: () => f.board.snapshot(), reconnect: async () => {} },
    'dist'
  )
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  ctx.after(() => {
    server.close()
  })
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  const origin = 'http://127.0.0.1:' + addr.port
  const retry = (requestId: string) =>
    fetch(origin + '/api/retry-writer', {
      method: 'POST',
      headers: { 'x-maestro': '1', 'content-type': 'application/json', origin },
      body: JSON.stringify({ id: original, requestId }),
    })
  const requestId = task.requestId!
  assert.equal((await retry('stale')).status, 400)
  f.behavior.error = ''
  assert.equal((await retry(requestId)).status, 200)
  assert.equal((await retry(requestId)).status, 400)
  assert.equal(f.count('turn/start'), 1)
  assert.match(f.params('turn/start').input[0].text, /첨부 내용/)
  assert.equal(f.params('turn/start').effort, 'high')
})
