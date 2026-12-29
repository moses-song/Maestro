import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Board } from '../server/board.ts'
import { WindowsCodexHistory, codexMessages } from '../server/codex-history.ts'
import type { Saved } from '../server/store.ts'
import { complete, fake, flush } from './fixture.ts'

const old = Date.now() - 3600000
const line = (type: string, payload: object, time = old) =>
  JSON.stringify({ timestamp: new Date(time).toISOString(), type, payload }) + '\n'
const item = (turn: string, value: object, time = old) =>
  line('event_msg', { type: 'item_completed', turn_id: turn, item: value }, time)
const turn = (id: string, question: string, answer: string, time = old) =>
  line('event_msg', { type: 'task_started', turn_id: id }, time) +
  line('turn_context', { turn_id: id, model: 'gpt-test', effort: 'high' }, time) +
  item(id, { type: 'UserMessage', id: id + 'u', content: [{ type: 'text', text: question }] }, time) +
  item(
    id,
    { type: 'AgentMessage', id: id + 'a', phase: 'final_answer', content: [{ type: 'Text', text: answer }] },
    time + 1
  )
const end = (id: string, time = old + 2) => line('event_msg', { type: 'task_complete', turn_id: id }, time)

function setup(t: TestContext) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'maestro-codex-')))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const cwd = join(base, 'project')
  mkdirSync(cwd)
  const original = 'C:\\work\\project'
  const home = join(base, 'windows')
  const place = ['2026', '12', '01']
  const add = (body: string, meta: object = {}) => {
    const id = randomUUID()
    const name = `rollout-2026-12-01T00-00-00-${id}.jsonl`
    const folder = join(home, '.codex', 'sessions', ...place)
    mkdirSync(folder, { recursive: true })
    writeFileSync(
      join(folder, name),
      line('session_meta', { id, cwd: original, source: 'cli', ...meta }) + body
    )
    return { id, path: join(folder, name), copy: join(base, 'wsl', 'sessions', ...place, name) }
  }
  const windows = {
    home: async () => home,
    // Use the same host path representation as the temporary project.
    toLocal: (path: string) => path.replace(original, () => cwd).replaceAll('\\', sep),
    toWindows: () => original,
  }
  let saved: Saved | null = null
  const f = fake()
  const start = async (project: string | null = cwd) => {
    const board = new Board(
      f.rpc,
      { load: () => saved, write: (s) => void (saved = structuredClone(s)) },
      'skill',
      {
        codex: true,
        claude: false,
        inspect: async () => '',
        windowsCodex: new WindowsCodexHistory(windows, join(base, 'wsl')),
      }
    )
    if (project) board.addProject(project)
    await board.connect()
    board.configure({ ...board.configuration, review: 'always' })
    return board
  }
  return { ...f, base, cwd, home, add, start }
}
const send = (id: string) => ({
  id,
  text: '계속해 줘',
  access: 'read-only',
  model: 'gpt-test',
  effort: 'high',
})
const until = async (done: () => boolean) => {
  for (let i = 0; i < 200 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 5))
  assert.ok(done())
}

test('Windows Codex conversations appear only for added projects', async (t) => {
  const s = setup(t)
  const { id } = s.add(turn('t1', '질문', '답') + end('t1'))
  s.add(turn('t2', '다른 폴더', '답') + end('t2'), { cwd: 'C:\\other' })
  s.add(turn('t3', '하위 작업', '답') + end('t3'), { source: { subagent: 'review' } })
  s.add('')
  writeFileSync(
    join(s.home, '.codex', 'session_index.jsonl'),
    JSON.stringify({ id, thread_name: '일정 정리' }) + '\n'
  )
  const board = await s.start(null)
  assert.equal(board.snapshot().tasks.length, 0)
  board.addProject(s.cwd)
  await board.sync()
  await board.sync()
  assert.deepEqual(
    board.snapshot().tasks.map((x) => [x.id, x.title, x.cwd, x.status, x.model, x.effort, x.info]),
    [[id, '일정 정리', s.cwd, 'done', 'gpt-test', 'high', 'Codex 응답 완료 · Windows']]
  )
  assert.deepEqual(
    (await board.history(id)).data.map((m) => [m.role, m.text]),
    [
      ['user', '질문'],
      ['agent', '답'],
    ]
  )
  board.removeProject(s.cwd)
  await board.sync()
  await board.sync()
  assert.equal(board.snapshot().tasks.length, 0)
})
test('continuing copies the conversation once and then follows the WSL thread', async (t) => {
  const s = setup(t)
  const { id, path, copy } = s.add(turn('t1', '질문', '답') + end('t1'))
  const before = readFileSync(path, 'utf8')
  const board = await s.start()
  assert.equal(existsSync(copy), false)
  board.enqueue(send(id))
  await until(() => !!board.get(id).started)
  assert.equal(readFileSync(copy, 'utf8'), before)
  assert.equal(readFileSync(path, 'utf8'), before)
  assert.equal(s.calls.find((c) => c.method === 'thread/resume')?.params.threadId, id)
  assert.equal(
    s.calls.some((c) => c.method === 'thread/start'),
    false
  )
  complete(board, id)
  await flush()
  const status = board.get(id).status
  appendFileSync(path, turn('t9', '윈도우에서 계속', '답', Date.now() + 9000) + end('t9', Date.now() + 9001))
  await board.sync()
  const [task, ...rest] = board.snapshot().tasks
  assert.deepEqual(
    [task.id, task.status, task.windows, task.managed, rest],
    [id, status, undefined, true, []]
  )
  const restarted = await s.start()
  assert.deepEqual(
    restarted.snapshot().tasks.map((x) => x.id),
    [id]
  )
})
test('a Windows conversation still answering is not copied', async (t) => {
  const s = setup(t)
  const { id, path, copy } = s.add(turn('t1', '질문', '진행 중', Date.now()))
  const board = await s.start()
  assert.equal(board.get(id).status, 'history')
  assert.throws(() => board.enqueue(send(id)), /다른 창에서 진행 중인 Codex/)
  assert.equal(existsSync(copy), false)
  appendFileSync(path, end('t1', Date.now()))
  await board.sync()
  assert.equal(board.get(id).status, 'done')
})
test('a conversation that also exists in WSL is listed once', async (t) => {
  const s = setup(t)
  const { id } = s.add(turn('t1', '질문', '답') + end('t1'))
  s.sessions.push({ id, name: 'WSL 대화', cwd: s.cwd, updatedAt: 100, createdAt: 95 })
  const board = await s.start()
  await board.sync()
  assert.deepEqual(
    board.snapshot().tasks.map((x) => [x.title, x.info]),
    [['WSL 대화', 'Codex 응답 완료']]
  )
})
test('records from different Codex versions convert without duplicates', () => {
  const text =
    line('event_msg', { type: 'task_started', turn_id: 'a' }) +
    line('response_item', {
      type: 'message',
      role: 'user',
      content: [{ text: '<environment_context>x</environment_context>' }],
    }) +
    line('response_item', { type: 'message', role: 'user', content: [{ text: '이전 질문' }] }) +
    line('event_msg', { type: 'user_message', message: '이전 질문' }) +
    line('response_item', { type: 'function_call', name: 'shell', arguments: 'ls', call_id: 'c' }, old + 1) +
    line('event_msg', { type: 'agent_message', message: '이전 답' }, old + 2) +
    line('response_item', { type: 'message', role: 'assistant', content: [{ text: '이전 답' }] }, old + 2) +
    turn('b', '새 질문', '새 답', old + 3) +
    line('response_item', { type: 'message', role: 'assistant', content: [{ text: '새 답' }] }, old + 4) +
    item(
      'b',
      {
        type: 'CommandExecution',
        id: 'x',
        command: ['pwsh', '-Command', 'dir'],
        exit_code: 0,
        aggregated_output: 'ok',
      },
      old + 5
    ) +
    item(
      'b',
      { type: 'FileChange', id: 'f', changes: { 'C:\\a.md': { type: 'update', unified_diff: '+a' } } },
      old + 6
    )
  const messages = codexMessages(text, (path) => path.replace('C:\\', '/mnt/c/'))
  assert.deepEqual(
    messages.map((m) => [m.turnId, m.role, m.text]),
    [
      ['a', 'user', '이전 질문'],
      ['a', 'action', 'shell · ls'],
      ['a', 'agent', '이전 답'],
      ['b', 'user', '새 질문'],
      ['b', 'agent', '새 답'],
      ['b', 'action', 'dir'],
      ['b', 'change', '/mnt/c/a.md'],
    ]
  )
  assert.deepEqual(messages.at(-1)?.paths, ['/mnt/c/a.md'])
})
