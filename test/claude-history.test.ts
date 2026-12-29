import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Board } from '../server/board.ts'
import { ClaudeHistory } from '../server/claude-history.ts'
import { diskCase } from '../server/wsl.ts'
import type { Saved } from '../server/store.ts'
import { fake, flush } from './fixture.ts'

const old = Date.now() - 3600000
const at = (ms: number) => new Date(ms).toISOString()
const lines = (records: object[]) => records.map((r) => JSON.stringify(r) + '\n').join('')
const ask = (text: string, time: number, cwd: string, promptId: string = randomUUID()) => ({
  type: 'user',
  uuid: randomUUID(),
  promptId,
  cwd,
  timestamp: at(time),
  message: { role: 'user', content: text },
})
const reply = (content: object[], time: number, stop = 'end_turn') => ({
  type: 'assistant',
  uuid: randomUUID(),
  timestamp: at(time),
  effort: 'high',
  message: { role: 'assistant', model: 'claude-opus-5-6', stop_reason: stop, content },
})
const text = (value: string) => [{ type: 'text', text: value }]

function setup(t: TestContext) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'maestro-claude-')))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const cwd = join(base, 'project')
  mkdirSync(join(cwd, 'sub'), { recursive: true })
  const root = join(base, 'history')
  const folder = join(root, cwd.replace(/[^a-zA-Z0-9]/g, '-'))
  mkdirSync(folder, { recursive: true })
  const add = (records: object[], id: string = randomUUID()) => {
    const path = join(folder, id + '.jsonl')
    writeFileSync(path, lines(records))
    return { id, path }
  }
  let saved: Saved | null = null
  const runs: { cwd: string; id: string; resume: boolean }[] = []
  let answer: () => Promise<string> = async () => '이어서 완료'
  const start = async (project: string | null = cwd) => {
    const board = new Board(
      fake().rpc,
      { load: () => saved, write: (s) => void (saved = structuredClone(s)) },
      'skill',
      {
        codex: false,
        claude: true,
        inspect: async () => '',
        claudeRun: async (dir, _choice, _prompt, _signal, opts) => {
          runs.push({ cwd: dir, id: opts!.id, resume: opts!.resume })
          return answer()
        },
        claudeSessions: new ClaudeHistory(root),
      }
    )
    if (project) board.addProject(project)
    await board.connect()
    board.configure({ ...board.configuration, review: 'always' })
    return board
  }
  return { cwd, root, add, start, runs, stored: () => saved, respond: (f: typeof answer) => (answer = f) }
}
const send = (id: string) => ({
  id,
  text: '계속해 줘',
  access: 'read-only',
  agent: 'claude',
  model: 'opus',
  effort: 'high',
})

test('an outside Claude conversation becomes a task and continues in the same session', async (t) => {
  const s = setup(t)
  const { id } = s.add([
    { type: 'ai-title', aiTitle: '일정 정리' },
    ask('<command-name>/clear</command-name>', old, s.cwd),
    ask('일정을 정리해 줘', old + 1, s.cwd),
    {
      ...reply(
        [{ type: 'tool_use', id: 'w', name: 'Write', input: { file_path: 'a.md', content: 'x' } }],
        old + 2,
        'tool_use'
      ),
      cwd: join(s.cwd, 'sub'),
    },
    {
      type: 'user',
      uuid: 'r',
      timestamp: at(old + 3),
      message: { content: [{ type: 'tool_result', tool_use_id: 'w', content: 'ok' }] },
    },
    reply(text('정리했습니다'), old + 4),
  ])
  const board = await s.start()
  const [task] = board.snapshot().tasks
  assert.deepEqual(
    [task.id, task.title, task.cwd, task.status, task.agent, task.model, task.effort],
    [id, '일정 정리', s.cwd, 'done', 'claude', 'opus', 'high']
  )
  assert.deepEqual(board.snapshot().projects, [s.cwd])
  assert.deepEqual(
    (await board.history(id)).data.map((m) => m.role),
    ['user', 'action', 'change', 'agent']
  )
  assert.equal(s.stored()?.tasks.length, 0)

  board.enqueue(send(id))
  await flush()
  await flush()
  assert.deepEqual(s.runs, [{ cwd: s.cwd, id, resume: true }])
  assert.equal(board.snapshot().tasks.length, 1)
  assert.equal(board.get(id).managed, true)
  const { data } = await board.history(id)
  assert.deepEqual(
    data.filter((m) => m.role === 'user' || m.role === 'agent').map((m) => m.text),
    ['일정을 정리해 줘', '정리했습니다', '계속해 줘', '이어서 완료']
  )
  assert.equal(data.at(-1)?.turnId, board.get(id).lastTurn)
  const restarted = await s.start()
  assert.equal(restarted.snapshot().tasks.length, 1)
  assert.equal(restarted.get(id).status, board.get(id).status)
})
test('only conversations from added projects are imported, and continued tasks stay after removal', async (t) => {
  const s = setup(t)
  const records = (cwd: string) => [ask('질문', old, cwd), reply(text('답'), old + 1)]
  const { id } = s.add(records(s.cwd))
  const other = s.add(records(s.cwd))
  s.add(records(join(s.cwd, 'sub')))
  const board = await s.start(null)
  assert.deepEqual([board.snapshot().tasks, board.snapshot().projects], [[], []])
  board.addProject(s.cwd)
  await board.sync()
  assert.deepEqual(
    board
      .snapshot()
      .tasks.map((x) => x.id)
      .sort(),
    [id, other.id].sort()
  )
  assert.deepEqual(board.snapshot().projects, [s.cwd])
  board.enqueue(send(id))
  await flush()
  await flush()
  board.removeProject(s.cwd)
  await board.sync()
  assert.deepEqual(
    board.snapshot().tasks.map((x) => x.id),
    [id]
  )
  assert.deepEqual(board.snapshot().projects, [])
})
test('appended records update the task, including a line that was only half written', async (t) => {
  const s = setup(t)
  const { id, path } = s.add([ask('첫 질문', old, s.cwd)])
  const board = await s.start()
  assert.equal(board.get(id).status, 'history')
  const line = lines([reply(text('답변'), old + 1000)])
  appendFileSync(path, line.slice(0, 40))
  await board.sync()
  assert.equal(board.get(id).status, 'history')
  appendFileSync(path, line.slice(40))
  await board.sync()
  assert.equal(board.get(id).status, 'done')
  rmSync(path)
  await board.sync()
  assert.equal(board.snapshot().tasks.length, 0)
})
test('a session still answering in another window is not resumed', async (t) => {
  const s = setup(t)
  const { id, path } = s.add([ask('진행 중', Date.now(), s.cwd)])
  const board = await s.start()
  assert.throws(() => board.enqueue(send(id)), /다른 창에서 진행 중/)
  appendFileSync(path, lines([ask('[Request interrupted by user]', Date.now(), s.cwd)]))
  await board.sync()
  board.enqueue(send(id))
  await flush()
  assert.equal(s.runs.length, 1)
})
test('new outside activity on a managed task asks for review', async (t) => {
  const s = setup(t)
  const { id, path } = s.add([ask('질문', old, s.cwd), reply(text('답'), old + 1)])
  const board = await s.start()
  board.enqueue(send(id))
  await flush()
  await flush()
  board.review(id, true)
  await board.sync()
  assert.equal(board.get(id).status, 'done')
  const later = Date.now() + 10000
  appendFileSync(path, lines([ask('다른 창 질문', later, s.cwd), reply(text('다른 창 답'), later + 1)]))
  await board.sync()
  assert.equal(board.get(id).status, 'review')
  assert.equal((await board.history(id)).data.at(-1)?.text, '다른 창 답')
})
test('a failed first run does not come back as a second task', async (t) => {
  const s = setup(t)
  const board = await s.start()
  s.respond(async () => {
    s.add([ask('새 업무', Date.now(), s.cwd)], s.runs[0].id)
    throw new Error('실패')
  })
  board.enqueue({ ...send(''), id: undefined, cwd: s.cwd })
  await flush()
  await flush()
  await board.sync()
  assert.deepEqual(
    board.snapshot().tasks.map((x) => x.status),
    ['stopped']
  )
})
test('sessions without a request are skipped and long histories load in pages', async (t) => {
  const s = setup(t)
  s.add([ask('<local-command-stdout></local-command-stdout>', old, s.cwd)])
  const many = Array.from({ length: 50 }, (_, i) => [
    ask('질문 ' + i, old + i * 10, s.cwd),
    reply(text('답 ' + i), old + i * 10 + 1),
  ]).flat()
  const { id } = s.add(many)
  const board = await s.start()
  assert.deepEqual(
    board.snapshot().tasks.map((x) => x.id),
    [id]
  )
  const last = await board.history(id)
  const first = await board.history(id, last.more!)
  assert.deepEqual([last.data.length, first.data.length, first.more], [60, 40, null])
  assert.equal(first.data[0].text, '질문 0')
})
test('a missing history folder leaves the board connected', async () => {
  assert.deepEqual(await new ClaudeHistory(join(tmpdir(), randomUUID())).list(), [])
})
test('folder names follow the case on disk', { skip: process.platform === 'win32' }, (t) => {
  const { cwd } = setup(t)
  assert.equal(diskCase(cwd.replace(/project$/, 'PROJECT'), true), cwd)
  assert.equal(diskCase(cwd, true), cwd)
  assert.equal(diskCase(cwd + '/none', true), cwd + '/none')
})
