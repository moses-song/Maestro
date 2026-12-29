import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { fake, job, flush, complete } from './fixture.ts'

const src = resolve('src')
const server = resolve('server')
const session = (id: string, cwd: string) => ({ id, name: id, cwd, updatedAt: 100, createdAt: 95 })

test('a removed project stays hidden after sync and restart while its conversations remain', async () => {
  const first = fake()
  first.sessions.push(session('a', src), session('b', server))
  await first.board.connect()
  first.board.addProject(src)
  first.board.removeProject(src)
  assert.deepEqual(first.board.snapshot().projects, [server])
  assert.equal(first.board.get('a').cwd, src)
  first.sessions.push(session('c', src))
  await first.board.sync()
  assert.deepEqual(first.board.snapshot().projects, [server])

  const second = fake(first.stored())
  second.sessions.push(...first.sessions)
  await second.board.connect()
  assert.deepEqual(second.board.snapshot().projects, [server])
  assert.equal(second.board.snapshot().tasks.length, 3)
  assert.equal(second.board.addProject(src), src)
  assert.deepEqual(second.board.snapshot().projects.sort(), [server, src].sort())
  assert.deepEqual(second.stored()?.hidden, [])
})
test('continuing an old conversation keeps the project hidden, a new task in the folder restores it', async () => {
  const { board, sessions } = fake()
  sessions.push(session('a', src))
  await board.connect()
  board.removeProject(src)
  board.enqueue({ ...job, id: 'a', cwd: src })
  await flush()
  complete(board, 'a')
  assert.deepEqual(board.snapshot().projects, [])
  board.enqueue({ ...job, cwd: src })
  assert.deepEqual(board.snapshot().projects, [src])
})
test('only listed projects can be removed, including a folder that no longer exists', async () => {
  const { board, sessions } = fake()
  const gone = resolve('no-such-project')
  sessions.push(session('a', gone))
  await board.connect()
  assert.throws(() => board.removeProject(src))
  assert.throws(() => board.removeProject(undefined))
  board.removeProject(gone)
  assert.deepEqual(board.snapshot().projects, [])
  assert.throws(() => board.removeProject(gone))
})
test('data saved before this feature loads with nothing hidden', async () => {
  const { board } = fake({
    settings: { parallel: 2, review: 'always', skill: true },
    projects: [src],
    tasks: [],
  })
  await board.connect()
  assert.deepEqual(board.snapshot().projects, [src])
})
test('a project alias survives restart and removal, and an empty name restores the folder name', async () => {
  const first = fake()
  first.sessions.push(session('a', src))
  await first.board.connect()
  first.board.renameProject(src, '  화면\n코드  ')
  assert.deepEqual(first.board.snapshot().aliases, { [src]: '화면 코드' })
  assert.deepEqual(first.board.snapshot().projects, [src])
  assert.equal(first.board.get('a').cwd, src)

  const second = fake(first.stored())
  second.sessions.push(...first.sessions)
  await second.board.connect()
  second.board.removeProject(src)
  second.board.addProject(src)
  assert.equal(second.board.snapshot().aliases?.[src], '화면 코드')
  second.board.renameProject(src, ' ')
  assert.deepEqual(second.stored()?.aliases, {})
})
test('renaming rejects unlisted projects and invalid names', async () => {
  const { board } = fake()
  await board.connect()
  assert.throws(() => board.renameProject(src, '이름'))
  board.addProject(src)
  assert.throws(() => board.renameProject(src, undefined))
  assert.throws(() => board.renameProject(src, '가'.repeat(61)))
  board.renameProject(src, '가'.repeat(60))
  assert.equal(board.snapshot().aliases?.[src].length, 60)
})
