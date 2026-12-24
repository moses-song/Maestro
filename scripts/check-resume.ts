/** Explicit opt-in integration test. Uses its own new thread and archives that thread only. */
import { setTimeout as wait } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { Board } from '../server/board.ts'
import { Codex, type Payload } from '../server/codex.ts'

if (!process.argv.includes('--live')) throw new Error('Use --live to request two short Codex responses.')
const rpc = new Codex()
let created: string | undefined
try {
  await rpc.open()
  const { data } = await rpc.call('skills/list', { cwds: [process.cwd()] })
  const skill = data[0].skills.find((s: Payload) => s.enabled && s.name === 'maestro-orchestrator')
  assert.ok(skill)
  const raw = rpc.call.bind(rpc)
  rpc.call = async (method, p) => {
    if (method === 'thread/list') return { data: [] }
    if (p.threadId) assert.equal(p.threadId, created)
    if (method === 'thread/start') assert.equal(created, undefined)
    const result = await raw(method, p)
    if (method === 'thread/start') created = result.thread.id
    return result
  }
  const board = new Board(rpc, { load: () => null, write: () => {} }, skill.path)
  rpc.onEvent = (method, p) => board.event(method, p)
  await board.connect()
  const { models } = board.snapshot()
  const model = models.find((m) => m.primary) || models[0]
  const opts = {
    title: 'Maestro · 연결 점검',
    model: model.id,
    effort: model.efforts.includes('low') ? 'low' : model.effort,
    cwd: process.cwd(),
    access: 'read-only',
  }
  let id: string | undefined
  for (const expected of ['MAESTRO_ONE', 'MAESTRO_TWO']) {
    const text = `Connection check only. Do not use tools or access files. Reply with exactly ${expected}.`
    id = board.enqueue({ ...opts, text, id })
    const end = Date.now() + 90000
    while (board.get(id).status === 'running' && Date.now() < end) await wait(200)
    const task = board.get(id)
    console.log(expected, task.status, task.info)
    assert.equal(task.status, 'review')
    const history = await board.history(id)
    const replies = history.data.filter((m) => m.role === 'agent').map((m) => m.text.trim())
    assert.equal(replies.at(-1), expected)
    assert.equal(replies[0], 'MAESTRO_ONE')
    console.log('Persisted answers:', replies.length)
  }
  board.review(id!, true)
  assert.equal(board.get(id!).verified, true)
} finally {
  try {
    if (created) {
      await rpc.call('thread/archive', { threadId: created })
      console.log('Test thread archived')
    }
  } finally {
    rpc.close()
  }
}
