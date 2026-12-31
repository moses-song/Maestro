import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import {
  mkdtempDisposableSync,
  mkdirSync,
  writeFileSync,
  realpathSync,
  linkSync,
  symlinkSync,
  utimesSync,
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { RunEvidence, verificationFor } from '../server/verification.ts'
import { appendRecheck } from '../server/file-review.ts'
import { messageOf } from '../server/policy.ts'
import { fake, job, flush, complete } from './fixture.ts'
import { Board } from '../server/board.ts'
import { defaults } from '../src/types.ts'

function fixture(ctx: TestContext) {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'maestro-review-'))
  ctx.after(() => dir.remove())
  const cwd = realpathSync.native(dir.path)
  const write = (path: string, data: string | Buffer) => writeFileSync(join(cwd, path), data)
  const log = new RunEvidence(cwd, 'codex')
  function event(item: Record<string, unknown>) {
    log.add(item, messageOf(item, 'test')!)
  }
  function change(path: string, kind = 'update', diff = '', status = 'completed') {
    event({ type: 'fileChange', id: 'edit', status, changes: [{ kind: { type: kind }, path, diff }] })
  }
  return { cwd, log, write, change, event }
}

test('the first original is compared to final content around a distant edit, with no raw body in the snapshot', (ctx) => {
  const { log, write, change } = fixture(ctx)
  const source = Array.from({ length: 1500 }, (_, i) => 'item ' + i)
  write('README.md', '기존 문맥\npassword = placeholder')
  write('schedule.txt', source.join('\n'))
  log.beginFiles('일정 확인')
  log.captureFile('schedule.txt')
  source[740] = '중간 상태'
  write('schedule.txt', source.join('\n'))
  change('schedule.txt', 'update', '-item 740\n+중간 상태')
  log.captureFile('schedule.txt')
  source[740] = '신청 마감일'
  write('schedule.txt', source.join('\n'))
  change('schedule.txt', 'update', '-중간 상태\n+신청 마감일')
  const evidence = log.snapshot()
  const files = log.compareFiles(evidence.changes)
  assert.equal(files.projectContext, '기존 문맥\n[보호 내용 제외]')
  assert.equal(files.comparison.length, 1)
  const row = files.comparison[0]
  assert.equal(row.partial, true)
  assert.match(row.before!, /item 740/)
  assert.match(row.after!, /item 739\n.*신청 마감일/)
  assert.doesNotMatch(JSON.stringify(files), /중간 상태|placeholder/)
  assert.doesNotMatch(JSON.stringify(evidence), /신청 마감일|item 740|기존 문맥/)
  assert.deepEqual(log.compareFiles(evidence.changes).comparison, [])
})

test('a new file revised in the same turn has no pre-existing content or draft in its comparison', (ctx) => {
  const { log, write, change } = fixture(ctx)
  log.beginFiles('새 안내문 작성')
  log.captureFile('notes.md')
  write('notes.md', '첫 초안')
  change('notes.md', 'add', '+첫 초안')
  log.captureFile('notes.md')
  write('notes.md', '최종 안내')
  change('notes.md', 'update', '-첫 초안\n+최종 안내')
  const files = log.compareFiles(log.snapshot().changes)
  assert.deepEqual(
    files.comparison.map((c) => [c.path, c.kind, c.before, c.after]),
    [['notes.md', 'add', null, '최종 안내']]
  )
  assert.doesNotMatch(JSON.stringify(files), /첫 초안/)
})

test('reverted edits, untouched references, moves, deleted and failed files do not require a comparison', (ctx) => {
  const { log, write, change, event, cwd } = fixture(ctx)
  write('base.md', '처음')
  write('ref.md', '기존 문서')
  utimesSync(join(cwd, 'ref.md'), new Date(5000), new Date(5000))
  log.beginFiles('기존 자료 확인')
  log.captureFile('base.md')
  change('base.md', 'update', '-처음\n+중간')
  change('base.md', 'update', '-중간\n+처음')
  change('deleted.md', 'delete', '-삭제')
  change('ref.md', 'update', '+실패', 'failed')
  write('renamed.md', '이동만 함')
  event({ type: 'fileChange', changes: [{ path: 'source.md', kind: { move_path: 'renamed.md' } }] })
  event({ type: 'commandExecution', command: 'node generate.mjs', status: 'completed', exitCode: 0 })
  const evidence = log.snapshot('', '[참고](ref.md)')
  assert.deepEqual(log.compareFiles(evidence.changes).comparison, [])
})

test('comparison excludes sensitive, scratch, report, outside and linked paths and masks values on both sides', (ctx) => {
  const { log, write, change, event, cwd } = fixture(ctx)
  mkdirSync(join(cwd, 'Maestro', 'task', 'work'), { recursive: true })
  mkdirSync(join(cwd, 'docs'))
  symlinkSync(join(cwd, 'docs'), join(cwd, 'alias'), 'junction')
  write('docs/input.md', 'PRIVATE_SOURCE')
  linkSync(join(cwd, 'docs/input.md'), join(cwd, 'linked.md'))
  log.beginFiles('정책 변경')
  for (const path of [
    '.env',
    'credentials.json',
    'private.key',
    'Maestro/task/work/example.txt',
    'Maestro/task/결과요약.md',
  ]) {
    write(path, 'PRIVATE_SOURCE')
    change(path, 'add')
  }
  for (const path of ['../outside.md', 'linked.md', 'alias/input.md']) change(path)
  write('report.md', '반영 완료\napi_key = placeholder\nname@example.invalid')
  change('report.md', 'update', '-password = placeholder\n+반영 완료')
  write('empty.txt', '')
  change('empty.txt', 'add')
  write('image.png', Buffer.from([0, 1, 2]))
  change('image.png', 'add')
  event({
    type: 'commandExecution',
    command: 'node generate.mjs',
    status: 'completed',
    exitCode: 0,
    aggregatedOutput: 'PRIVATE_SOURCE',
  })
  const files = log.compareFiles(log.snapshot().changes)
  assert.deepEqual(
    files.comparison.map((c) => c.path),
    ['report.md', 'empty.txt', 'image.png']
  )
  assert.match(files.comparison[0].after!, /반영 완료/)
  assert.equal(files.comparison[1].after, '')
  assert.equal(files.comparison[2].after, null)
  assert.equal(
    verificationFor([{ path: 'image.png', state: 'passed', evidence: '사진' }], files.comparison)[2].state,
    'unverified'
  )
  assert.doesNotMatch(JSON.stringify(files), /PRIVATE_SOURCE|placeholder|example.invalid|credentials|outside/)
})

test('command outputs require a matching current target and a link, not a successful command alone', (ctx) => {
  const { cwd, log, write, event } = fixture(ctx)
  write('table.md', '기존 항목')
  log.beginFiles('[표](table.md) 수정')
  write('table.md', '변경한 항목')
  write('other.md', '무관한 작업')
  event({ type: 'commandExecution', command: 'node update.mjs', status: 'completed', exitCode: 0 })
  const files = log.compareFiles(log.snapshot('', '[변경 결과](table.md)').changes)
  assert.equal(files.comparison.length, 1)
  assert.equal(files.comparison[0].before, '기존 항목')
  assert.equal(files.comparison[0].after, '변경한 항목')
})

test('validation-only skips preflight and no-change tasks, disabling validation skips only the file review', async (ctx) => {
  const { cwd, write } = fixture(ctx)
  const { rpc } = fake()
  const prompts: string[] = []
  const board = new Board(rpc, { load: () => null, write: () => {} }, '', {
    codex: true,
    claude: false,
    inspect: async (_, __, p) => {
      prompts.push(p)
      return JSON.stringify({ summary: '확인', sources: [], findings: [], verification: [] })
    },
  })
  await board.connect()
  const input = { ...job, cwd, access: 'workspace-write' }
  board.configure({ ...defaults, checks: ['validation'] })
  const id = board.enqueue(input)
  await flush()
  complete(board, id, '설명만 제공')
  await flush()
  assert.equal(board.get(id).status, 'done')
  assert.equal(prompts.length, 0)
  board.configure({ ...defaults, checks: ['cost'] })
  const next = board.enqueue(input)
  await flush()
  const task = board.get(next)
  write('change.md', '비교 제외')
  board.event('item/completed', {
    threadId: task.threadId,
    turnId: task.lastTurn,
    item: {
      type: 'fileChange',
      id: 'edit',
      status: 'completed',
      changes: [{ kind: { type: 'add' }, path: 'change.md', diff: '+비교 제외' }],
    },
  })
  complete(board, next, '수정')
  await flush()
  assert.equal(prompts.length, 1)
  assert.deepEqual(JSON.parse(prompts[0].split('\n').at(-1)!).reviewRules, ['4. 추가 비용 발생'])
  assert.equal(task.status, 'done')
  assert.deepEqual(task.work?.verification, [])
})

test('the review log identifies a moved file and its first and last write without persisting either body', (ctx) => {
  const { log, write, event, change } = fixture(ctx)
  write('source.md', '기존 문서')
  log.beginFiles('이름을 옮기고 문서를 보완')
  log.captureFile('source.md')
  write('updated.md', '최종 문서')
  event({
    type: 'fileChange',
    status: 'completed',
    changes: [
      { path: 'source.md', kind: { type: 'update', move_path: 'updated.md' }, diff: '-기존 문서\n+초안' },
    ],
  })
  change('updated.md', 'update', '-초안\n+최종 문서')
  const [row] = log.compareFiles(log.snapshot().changes).comparison
  assert.equal(row.before, '기존 문서')
  assert.equal(row.after, '최종 문서')
  assert.equal(row.trace?.beforePath, 'source.md')
  assert.equal(row.trace?.afterPath, 'updated.md')
  assert.equal(row.trace?.baseline, 'captured')
  assert.equal(row.trace?.firstStep, 1)
  assert.equal(row.trace?.step, 2)
  assert.doesNotMatch(JSON.stringify(row.trace), /기존 문서|초안|최종 문서/)
})

test('one long added test stays together across a multi-file review and a recheck without cached excerpts', (ctx) => {
  const { log, write, change, cwd } = fixture(ctx)
  const lines = Array.from({ length: 1550 }, (_, i) => 'existing line ' + i)
  write('workflow.ts', lines.join('\n'))
  log.beginFiles('검토 대상과 사유를 확인하는 테스트를 추가')
  log.captureFile('workflow.ts')
  const body = [
    "test('대상과 사유', () => {",
    ...Array.from({ length: 128 }, (_, i) => '  const document' + i + ' = draftFiles.get(' + i + ')'),
    '  assert.deepEqual(packets[1].comparison.map(r=>r.path),',
    "    ['draft.md'])",
    '  assert.match(packets[1].recheck[0].reason, /표 끝이 보이지 않음/)',
    '})',
  ]
  lines.splice(810, 0, ...body)
  write('workflow.ts', lines.join('\n'))
  const hunk = ['@@ -810,0 +811,' + body.length + ' @@', ...body.map((s) => '+' + s)].join('\n')
  change('workflow.ts', 'update', hunk)
  for (let i = 0; i < 13; i++) {
    write('extra' + i + '.ts', '일반 변경')
    change('extra' + i + '.ts', 'add', '+일반 변경')
  }
  const files = log.compareFiles(log.snapshot().changes)
  const row = files.comparison[0]
  assert.ok(row.after?.includes(body.join('\n')))
  assert.equal(row.trace?.beforePath, 'workflow.ts')
  assert.equal(row.trace?.afterPath, 'workflow.ts')
  assert.deepEqual(row.trace?.ranges, [[811, 810 + body.length]])
  assert.equal(files.comparison[1].trace?.beforePath, null)
  const reread: import('../server/file-review.ts').FileReview = { comparison: [] }
  appendRecheck(cwd, reread, [{ path: row.path, kind: row.kind, reason: '특정 줄 누락', trace: row.trace }])
  assert.ok(reread.comparison[0].after?.includes(body.join('\n')))
  assert.equal(reread.comparison[0].before, null)
  assert.match(reread.comparison[0].note!, /변경 전 본문이 없어/)
})

test('excerpts use changed line positions even when repeated boilerplate comes first', (ctx) => {
  const { log, write, change } = fixture(ctx)
  const source = Array.from({ length: 2000 }, (_, i) => 'const item' + i + ' = 100')
  write('data.ts', source.join('\n'))
  log.beginFiles('값을 200으로 바꿔줘')
  log.captureFile('data.ts')
  // One diff hunk with a long run of repeated punctuation before the edits.
  const patch = ['@@ -1,2000 +1,2080 @@', ...Array<string>(80).fill('+}')]
  for (let i = 0; i < source.length; i++) {
    if (![200, 920, 1700].includes(i)) {
      patch.push(' ' + source[i])
      continue
    }
    patch.push('-' + source[i])
    source[i] = 'const item' + i + ' = 200'
    patch.push('+' + source[i])
  }
  source.unshift(...Array<string>(80).fill('}'))
  write('data.ts', source.join('\n'))
  change('data.ts', 'update', patch.join('\n'))
  const [c] = log.compareFiles(log.snapshot().changes).comparison
  for (const i of [200, 920, 1700]) {
    assert.ok(c.before?.includes('item' + i + ' = 100'))
    assert.ok(c.after?.includes('item' + i + ' = 200'))
  }
  assert.ok(c.before!.length + c.after!.length <= 6000)
})

test('a mixed recheck reserves space, masks content and explains unavailable files', (ctx) => {
  const { log, write, change, cwd } = fixture(ctx)
  const targets = ['review.md', 'absent.md', 'bundle.ts', 'packed.txt', 'image.jpg', 'protected.md'].map(
    (path) => ({ path, kind: 'update' as const, reason: '미판정' })
  )
  write('review.md', '검토 내용\npassword = placeholder')
  write('bundle.ts', 'a'.repeat(512 * 1024 + 1))
  write('packed.txt', Buffer.from([0, 2, 3]))
  write('image.jpg', Buffer.from([1, 2, 3]))
  write('protected.md', 'password = placeholder')
  log.beginFiles('추가 지시로 여러 파일 생성')
  for (let i = 0; i < 10; i++) {
    const path = 'new' + i + '.md'
    write(path, '새 내용\n'.repeat(2000))
    change(path, 'add')
  }
  const files = log.compareFiles(log.snapshot().changes, targets)
  appendRecheck(cwd, files, targets)
  const rows = files.comparison.slice(10)
  assert.equal(rows.length, targets.length)
  assert.match(rows[0].after!, /검토 내용/)
  assert.doesNotMatch(JSON.stringify(files), /placeholder/)
  for (const [i, re] of [/변경 전 본문/, /파일이 없/, /512 KiB/, /이진/, /형식/, /보호 처리/].entries()) {
    assert.match(rows[i].note!, re)
    if (i) assert.equal(rows[i].after, null)
  }
  assert.ok(
    files.comparison.reduce((n, c) => n + (c.before?.length ?? 0) + (c.after?.length ?? 0), 0) <= 48000
  )
})
