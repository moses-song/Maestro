import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempDisposableSync, realpathSync, writeFileSync, mkdirSync, symlinkSync, linkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { messageOf } from '../server/policy.ts'
import { ResultFiles } from '../server/result-files.ts'
import { nativeAction } from '../server/file-actions.ts'
import { localReference } from '../src/file-path.ts'
import type { Task, Message } from '../src/types.ts'
import { fake } from './fixture.ts'
import { dashboard } from '../server/http.ts'

function project(ctx: TestContext) {
  const fixture = mkdtempDisposableSync(join(tmpdir(), 'maestro-result-files-'))
  const cwd = realpathSync.native(fixture.path)
  assert.ok(cwd.startsWith(join(realpathSync.native(tmpdir()), 'maestro-result-files-')))
  ctx.after(() => fixture.remove())
  return {
    id: 'first',
    cwd,
    created: 0,
    updated: 0,
    status: 'done',
    title: '완료',
    managed: true,
    model: 'test',
    effort: '',
  } satisfies Task
}
const answer = (text: string): Message => ({ id: 'answer', turnId: 'one', role: 'agent', text })
const file = (path: string) => ({ kind: 'file', path })

test('Markdown links, Windows paths, inline code, spaces and encoded references work in saved answers', (ctx) => {
  const task = project(ctx)
  const service = new ResultFiles()
  const path = '수정된 보고서 (2), 최종.md'
  const full = join(task.cwd, path)
  writeFileSync(full, '검토 완료')
  const url = pathToFileURL(full).href
  const [result] = service.describe(task, [
    answer('[문서](' + url + '#L31) [상대](docs/demo.xlsx) `notes.csv` [사이트](https://example.com)'),
  ])
  assert.deepEqual(
    result.files?.map((f) => f.path),
    [path, 'docs/demo.xlsx', 'notes.csv']
  )
  assert.equal(service.preview(task, file(path)).text, '검토 완료')
  writeFileSync(full, '다시 수정')
  assert.equal(service.preview(task, file(path)).text, '다시 수정')
  assert.deepEqual(service.target(task, file(path)), { directory: false, path: full })
  assert.deepEqual(service.target(task, { kind: 'project' }), { directory: true, path: task.cwd })
  assert.equal(localReference('C:%5C자료%5C공백%20이름.docx#L12'), 'C:/자료/공백 이름.docx')
  assert.equal(localReference('/C:/src/main.ts:11:4'), 'C:/src/main.ts')
  assert.equal(localReference('file:///D:/project/a%23b.png'), 'D:/project/a#b.png')
  assert.equal(localReference('file://elsewhere/file.docx'), undefined)
  assert.equal(localReference('javascript:abc'), undefined)
  assert.equal(localReference('https://example.com/file.csv'), undefined)
  assert.equal(localReference('\\\\server\\file.txt'), undefined)
  assert.throws(() => service.target({ ...task, id: 'other' }, file(path)))
  assert.throws(() => service.target(task, file('guessed.csv')))
  assert.throws(() => service.target(task, file('notes.csv')), /이동/)
})
test('changed files keep separate paths, ignore deletions and preserve the new path on rename', (ctx) => {
  const task = project(ctx)
  const service = new ResultFiles()
  const change = messageOf(
    {
      type: 'fileChange',
      id: 'c',
      changes: [
        { path: 'one, two.md', diff: 'a' },
        { path: 'old.md', kind: { type: 'update', movePath: 'new.md' }, diff: 'b' },
        { path: 'deleted.md', kind: { type: 'delete' }, diff: 'c' },
      ],
    },
    'r'
  )!
  assert.deepEqual(
    service.describe(task, [change])[0].files?.map((f) => f.path),
    ['one, two.md', 'new.md']
  )
  assert.match(change.detail!, /deleted.md/)
})
test('only the current project and its registered reports can be revealed', (ctx) => {
  const task: Task = project(ctx),
    other = project(ctx)
  const service = new ResultFiles()
  const folder = '2026-12-24_121212_문서_012345678901'
  const reportFolder = join(task.cwd, 'Maestro', folder)
  mkdirSync(reportFolder, { recursive: true })
  const path = join(reportFolder, '결과요약.md')
  writeFileSync(path, 'summary')
  task.reports = [{ folder, path, created: 0, files: [], summary: '' }]
  assert.deepEqual(service.target(task, { kind: 'report', folder }), { directory: false, path })
  assert.throws(() => service.target(task, { kind: 'report', folder: 'other' }))
  const refs = service.describe(task, [
    answer(
      '[outside](' +
        pathToFileURL(join(other.cwd, 'hidden.txt')).href +
        ') [traversal](%2e%2e/other.txt) [net](file://somewhere/x.csv) `.local/file.json` `.env.prod`'
    ),
  ])
  assert.equal(refs[0].files, undefined)
  symlinkSync(other.cwd, join(task.cwd, 'link'), 'junction')
  writeFileSync(join(other.cwd, 'file.txt'), 'hidden')
  linkSync(join(other.cwd, 'file.txt'), join(task.cwd, 'linked.txt'))
  service.describe(task, [answer('[link](link/file.txt) [hardlink](linked.txt)')])
  assert.throws(() => service.target(task, file('link/file.txt')))
  assert.throws(() => service.preview(task, file('linked.txt')))
})
test('previews are size-limited, passive and opt-in even for web pages and binaries', (ctx) => {
  const task = project(ctx)
  const service = new ResultFiles()
  service.describe(task, [answer('[page](demo.html) ![pic](demo.png) `demo.xlsx` `big.txt`')])
  writeFileSync(join(task.cwd, 'demo.html'), '<h1>text only</h1>')
  writeFileSync(join(task.cwd, 'demo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
  writeFileSync(join(task.cwd, 'demo.xlsx'), 'data')
  writeFileSync(join(task.cwd, 'big.txt'), Buffer.alloc(550000))
  assert.equal(service.preview(task, file('demo.html')).text, '<h1>text only</h1>')
  assert.match(service.preview(task, file('demo.png')).image!, /^data:image\/png;base64,/)
  assert.match(service.preview(task, file('demo.xlsx')).reason!, /탐색기/)
  assert.match(service.preview(task, file('big.txt')).reason!, /크기/)
})
test('Explorer and preview use task-scoped POST requests and existing account and origin checks', async (ctx) => {
  const task = project(ctx)
  const { board, sessions } = fake()
  sessions.push({ id: task.id, cwd: task.cwd, updatedAt: 1, createdAt: 1 })
  await board.connect()
  writeFileSync(join(task.cwd, 'plan.md'), '문서 확인')
  const opened: string[][] = []
  const { server } = dashboard(
    {
      board,
      snapshot: () => ({ ...board.snapshot(), scope: 'active' }),
      reconnect: async () => {},
      launch: async (target, action) => {
        opened.push([action, target.path])
        return { message: '테스트 응답' }
      },
    },
    resolve('dist')
  )
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  ctx.after(() => {
    server.close()
  })
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  const origin = 'http://127.0.0.1:' + addr.port
  const headers = {
    origin,
    'x-maestro': '1',
    'content-type': 'application/json',
    'x-maestro-scope': 'active',
  }
  const send = (action: string, path: string, extra = {}) =>
    fetch(origin + '/api/' + action, {
      method: 'POST',
      headers: { ...headers, ...extra },
      body: JSON.stringify({ id: task.id, ...file(path) }),
    })
  assert.equal((await send('explorer', 'plan.md')).status, 400)
  assert.equal((await fetch(origin + '/api/history?id=first', { headers })).status, 200)
  assert.equal((await send('explorer', 'plan.md', { origin: 'https://example.com' })).status, 403)
  assert.equal((await send('explorer', 'plan.md', { 'x-maestro-scope': 'other' })).status, 409)
  assert.equal((await send('file-preview', 'not-in-history.txt')).status, 400)
  assert.equal((await (await send('file-preview', 'plan.md')).json()).text, '문서 확인')
  assert.equal(opened.length, 0)
  assert.equal((await send('explorer', 'plan.md')).status, 200)
  const perform = (action: string) =>
    fetch(origin + '/api/file-action', {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: task.id, ...file('plan.md'), action }),
    })
  assert.equal((await perform('open')).status, 200)
  assert.equal((await perform('choose')).status, 200)
  assert.equal((await perform('run')).status, 400)
  assert.deepEqual(
    opened,
    ['reveal', 'open', 'choose'].map((action) => [action, join(task.cwd, 'plan.md')])
  )
})
test('program selection is limited to documents and source code opens only as text', () => {
  for (const path of [
    'run.exe',
    'office.lnk',
    'installer.msi',
    'demo.url',
    'foo.scr',
    'run.vbs',
    'test.cmd.exe',
  ]) {
    const file = { path, directory: false }
    assert.equal(nativeAction(file, 'reveal'), 'reveal')
    assert.throws(() => nativeAction(file, 'open'))
    assert.throws(() => nativeAction(file, 'choose'))
  }
  for (const path of ['plan.md', '보고서.hwpx', '이미지.png', 'q.csv', '급여(1).xlsx']) {
    assert.equal(nativeAction({ path, directory: false }, 'choose'), 'choose')
    assert.equal(nativeAction({ path, directory: false }, 'open'), 'open')
  }
  for (const path of ['script.js', 'script.ps1', 'script.bat', 'source.py', 'main.ts']) {
    assert.equal(nativeAction({ path, directory: false }, 'open'), 'text')
    assert.throws(() => nativeAction({ path, directory: false }, 'choose'))
  }
})
