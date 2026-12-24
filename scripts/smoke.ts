/** Explicit opt-in only. One model response, no persistent thread or user requests. */
import { setTimeout as sleep } from 'node:timers/promises'
import { Board } from '../server/board.ts'
import { Codex, type Payload } from '../server/codex.ts'

if (!process.argv.includes('--live')) throw new Error('Use --live to request a real Codex response.')
const rpc = new Codex()
try {
  await rpc.open()
  const { data } = await rpc.call('skills/list', { cwds: [process.cwd()], forceReload: true })
  const skill = data[0].skills.find((s: Payload) => s.enabled && s.name === 'maestro-orchestrator')
  if (!skill) throw new Error('Maestro skill not found')
  console.log('Skill enabled:', skill.name)
  const raw = rpc.call.bind(rpc)
  rpc.call = (method, params) => {
    if (method === 'thread/start') return raw(method, { ...params, ephemeral: true })
    if (method === 'thread/resume') throw new Error('Persistent sessions disabled during smoke test')
    if (method === 'thread/name/set') return Promise.resolve({})
    return raw(method, params)
  }
  const board = new Board(rpc, { load: () => null, write: () => {} }, skill.path)
  rpc.onEvent = (method, p) => board.event(method, p)
  let reply = ''
  let taskId = ''
  board.notify = () => {
    if (!taskId) return
    const live = board.live(taskId)
    const text = live.messages.findLast((m) => m.role === 'agent')?.text
    if (text) reply = text
  }
  console.time('sync')
  await board.connect()
  console.timeEnd('sync')
  const { models, tasks } = board.snapshot()
  console.log('Sessions', tasks.length, 'completed', tasks.filter((t) => t.status === 'done').length)
  const m = models.find((m) => m.primary) || models[0]
  taskId = board.enqueue({
    title: 'Maestro smoke test',
    cwd: process.cwd(),
    access: 'read-only',
    model: m.id,
    effort: m.efforts.includes('low') ? 'low' : m.effort,
    text: 'Connection check only. Do not use tools or access files. Reply with exactly MAESTRO_OK.',
  })
  const until = Date.now() + 90000
  while (board.get(taskId).status === 'running' && Date.now() < until) await sleep(200)
  const task = board.get(taskId)
  console.log(task.status, task.info, 'Expected output:', reply.trim() === 'MAESTRO_OK')
  if (task.status !== 'review' || reply.trim() !== 'MAESTRO_OK') process.exitCode = 1
} finally {
  rpc.close()
}
