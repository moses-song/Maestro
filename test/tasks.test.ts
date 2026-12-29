import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { fake, job, flush, complete } from './fixture.ts'

const src = resolve('src')
const session = (id: string, name = id) => ({ id, name, cwd: src, updatedAt: 100, createdAt: 95 })

test('a task alias survives sync and restart, and an empty name restores the original', async () => {
  const first = fake()
  first.sessions.push(session('a', '원래 이름'))
  await first.board.connect()
  first.board.renameTask('a', '  새\n이름  ')
  await first.board.sync()
  const [task] = first.board.snapshot().tasks
  assert.deepEqual([task.title, task.originalTitle], ['새 이름', '원래 이름'])
  assert.equal(first.board.get('a').title, '원래 이름')
  assert.equal(first.stored()?.tasks.length, 0)

  const second = fake(first.stored())
  second.sessions.push(session('a', '바뀐 원본'))
  await second.board.connect()
  assert.equal(second.board.snapshot().tasks[0].title, '새 이름')
  second.board.renameTask('a', ' ')
  assert.equal(second.board.snapshot().tasks[0].title, '바뀐 원본')
  assert.equal(second.board.snapshot().tasks[0].originalTitle, undefined)
  assert.deepEqual(second.stored()?.taskAliases, {})
})
test('a removed task stays hidden after sync and restart until it is restored', async () => {
  const first = fake()
  first.sessions.push(session('a'), session('b'))
  await first.board.connect()
  first.board.renameTask('a', '별칭')
  first.board.removeTask('a')
  await first.board.sync()
  assert.deepEqual(
    first.board.snapshot().tasks.map((t) => t.id),
    ['b']
  )

  const second = fake(first.stored())
  second.sessions.push(...first.sessions)
  await second.board.connect()
  assert.deepEqual(
    second.board.snapshot().hiddenTasks?.map((t) => [t.id, t.title]),
    [['a', '별칭']]
  )
  second.board.restoreTask('a')
  assert.equal(second.board.snapshot().tasks.length, 2)
  assert.deepEqual(second.stored()?.hiddenTasks, [])
  assert.throws(() => second.board.restoreTask('a'))
})
test('active tasks cannot be removed, and sending to a hidden task shows it again', async () => {
  const { board, sessions } = fake()
  sessions.push(session('a'))
  await board.connect()
  board.enqueue({ ...job, id: 'a', cwd: src })
  await flush()
  assert.throws(() => board.removeTask('a'), /먼저 중단/)
  complete(board, 'a')
  board.removeTask('a')
  assert.equal(board.snapshot().tasks.length, 0)
  board.enqueue({ ...job, id: 'a', cwd: src })
  assert.equal(board.snapshot().tasks.length, 1)
})
test('renaming and removing reject unknown tasks and invalid names', async () => {
  const { board, sessions } = fake()
  sessions.push(session('a'))
  await board.connect()
  assert.throws(() => board.renameTask('none', '이름'))
  assert.throws(() => board.renameTask('a', undefined))
  assert.throws(() => board.renameTask('a', '가'.repeat(121)))
  assert.throws(() => board.removeTask('none'))
})
