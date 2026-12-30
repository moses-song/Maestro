import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempDisposableSync, mkdirSync, writeFileSync, linkSync, symlinkSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fake, job, flush, complete } from './fixture.ts'
import { credentialTools, decideApproval } from '../server/approvals.ts'
import type { Payload } from '../server/codex.ts'
import { defaults, type ApprovalMode } from '../src/types.ts'

const cmd = 'item/commandExecution/requestApproval'
const file = 'item/fileChange/requestApproval'
const perm = 'item/permissions/requestApproval'
const mcp = 'mcpServer/elicitation/request'

async function setup(ctx: TestContext, approvalMode: ApprovalMode = 'delegate') {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'maestro-approval-'))
  ctx.after(() => temp.remove())
  const cwd = realpathSync.native(temp.path)
  mkdirSync(join(cwd, 'docs'))
  writeFileSync(join(cwd, 'docs', 'sample.md'), 'notes')
  const f = fake()
  await f.board.connect()
  const input = { ...job, cwd, access: 'workspace-write', approvalMode }
  const id = f.board.enqueue(input)
  await flush()
  const t = f.board.get(id)
  const base = { threadId: t.threadId, turnId: t.lastTurn, cwd, itemId: 'a' }
  const pending = () => f.board.live(id).approvals
  const request = (method: string, fields: Payload = {}) =>
    f.board.request(++seq, method, { ...base, ...fields })
  let seq = 0
  return { ...f, id, t, cwd, base, input, pending, request }
}

test('only literal project reads are delegated, not shell snippets or display hints', async (ctx) => {
  const { board, id, t, base, request, pending, replies, calls, cwd } = await setup(ctx)
  const args = calls.find((c) => c.method === 'thread/start')!.params
  assert.equal(args.approvalsReviewer, 'user')
  assert.equal(args.approvalPolicy, 'on-request')
  assert.equal(args.config.allow_login_shell, false)
  for (const command of [
    'pwd',
    'ls -la docs',
    'Get-ChildItem -LiteralPath . -Name',
    'Get-Content -Encoding UTF8 -LiteralPath "docs/sample.md"',
    'cat docs/sample.md',
    ...(process.platform === 'win32'
      ? [
          '"' +
            join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') +
            '" -NoProfile -Command "Get-ChildItem"',
        ]
      : ["/bin/bash -c 'ls -l docs'"]),
  ]) {
    request(cmd, { command })
    assert.equal(pending().length, 0, command)
    assert.deepEqual(replies.at(-1)?.result, { decision: 'accept' })
  }
  assert.equal(t.status, 'running')
  assert.equal(t.approvalLog?.[0].result, 'delegated')
  assert.equal(JSON.stringify(t.approvalLog).includes(cwd), false)
  for (const command of [
    'pwd; whoami',
    'pwd\nls',
    'ls | cat',
    'ls > destination.txt',
    'pwd && ls',
    'ls $(pwd)',
    'cat ../sample.md',
    'Get-Content $env:USERPROFILE',
    'npm test',
    'git push',
    'node index.js',
    'ls @file',
    'ls -R',
    'Get-Content docs/sample.md:other',
    'cat .env',
    'cat docs/*',
    'Get-Item HKLM:\\Software',
    'Remove-Item docs/sample.md',
    'cat docs/sample.md ' + String.fromCharCode(96) + '; echo test',
  ]) {
    const r = decideApproval(t, cmd, { ...base, command, reason: '조회', commandActions: [{ type: 'read' }] })
    assert.equal(r?.action, 'ask', command)
  }
  for (const fields of [
    { kind: 'writeStdin' },
    { additionalPermissions: { network: { enabled: true } } },
    { approvalId: 'subcommand' },
    { environmentId: 'remote' },
    { cwd: join(cwd, '..') },
  ])
    assert.equal(decideApproval(t, cmd, { ...base, command: 'pwd', ...fields })?.action, 'ask')
  request(cmd, { command: 'pwd', availableDecisions: ['decline', 'acceptForSession'] })
  assert.deepEqual(replies.at(-1)?.result, { decision: 'decline' })
  assert.equal(board.get(id).approvalLog?.[0].result, 'blocked')
})

test('read grants are restricted to canonical paths, one turn and the exact requested profile', async (ctx) => {
  const { request, cwd, pending, replies, board, id } = await setup(ctx)
  const docs = join(cwd, 'docs')
  const a = join(docs, 'sample.md')
  for (const fileSystem of [
    { read: [docs], write: null },
    { entries: [{ path: { type: 'path', path: a }, access: 'read' }] },
  ]) {
    const permissions = { fileSystem, network: null }
    request(perm, { permissions })
    assert.equal(pending().length, 0)
    assert.deepEqual(replies.at(-1)?.result, { permissions, scope: 'turn' })
  }
  linkSync(a, join(docs, 'alias.md'))
  symlinkSync(docs, join(cwd, 'alias'), 'junction')
  mkdirSync(join(cwd, '.git'))
  for (const path of [
    join(cwd, '..'),
    join(cwd, 'alias'),
    a,
    join(cwd, '.git'),
    join(cwd, 'missing'),
    join(cwd, 'alias', 'sample.md'),
  ]) {
    request(perm, { permissions: { fileSystem: { read: [docs, path] } } })
    assert.equal(pending().length, 1, path)
    board.resolve({ id, request: pending()[0].id, decision: 'decline' })
    assert.deepEqual(replies.at(-1)?.result, { permissions: {}, scope: 'turn' })
  }
  const permissions = {
    fileSystem: { read: [docs], entries: [{ path: { type: 'path', path: docs }, access: 'write' }] },
  }
  request(perm, { permissions })
  const ticket = pending()[0].id
  assert.throws(() => board.resolve({ id, request: ticket, decision: 'acceptForSession' }))
  board.resolve({
    id,
    request: ticket,
    decision: 'accept',
    permissions: { network: { enabled: true } },
    scope: 'session',
  })
  assert.deepEqual(replies.at(-1)?.result, { permissions, scope: 'turn' })
  request(perm, { permissions: { network: { enabled: true } } })
  assert.match(pending()[0].risk!, /외부/)
  request(perm, {
    permissions: { fileSystem: { entries: [{ path: { type: 'special', value: 'root' }, access: 'write' }] } },
  })
  assert.deepEqual(replies.at(-1)?.result, { permissions: {}, scope: 'turn' })
})

test('file approval uses original structured changes, refuses overwrite and respects read-only', async (ctx) => {
  const { base, request, pending, board, id, replies, t } = await setup(ctx)
  const add = { path: 'docs/new.md', kind: { type: 'add' }, diff: '+ notes' }
  function change(changes: Payload[], fields: Payload = {}) {
    board.event('item/started', { ...base, item: { id: base.itemId, type: 'fileChange', changes } })
    request(file, fields)
  }
  change([add])
  assert.deepEqual(replies.at(-1)?.result, { decision: 'accept' })
  assert.equal(pending().length, 0)
  for (const item of [
    { ...add, path: 'docs/sample.md' },
    { ...add, path: 'AGENTS.md' },
    { ...add, path: 'new.exe' },
    { ...add, path: '../outside.txt' },
    { ...add, kind: { type: 'update', move_path: 'other.md' } },
    { ...add, kind: { type: 'delete' } },
    { ...add, diff: '+ user@example.invalid' },
    { ...add, path: '.codex/hooks.txt' },
  ]) {
    change([add, item])
    assert.equal(pending().length, 1, JSON.stringify(item))
    board.resolve({ id, request: pending()[0].id, decision: 'decline' })
  }
  change([add], { grantRoot: t.cwd })
  assert.equal(pending().length, 1)
  assert.equal(
    decideApproval({ ...t, access: 'read-only' }, file, base, { type: 'fileChange', changes: [add] })?.action,
    'ask'
  )
  assert.equal(decideApproval(t, file, { ...base, changes: [add] })?.action, 'ask')
})

test('billable actions, credential extraction and additional permissions remain interactive', async (ctx) => {
  const { board, id, t, base, request, pending, replies } = await setup(ctx)
  request(cmd, { command: 'aws ec2 run-instances --image-id example' })
  request(cmd, { command: 'dump_credentials' })
  request(cmd, { networkApprovalContext: { host: 'example.invalid', protocol: 'https' } })
  request(cmd, { command: 'Remove-Item docs/sample.md' })
  request(cmd, { command: 'custom-tool --unknown' })
  assert.deepEqual(
    pending().map((x) => x.kind),
    ['command', 'command', 'network', 'command', 'command']
  )
  for (const [i, re] of [/비용/, /인증정보/, /외부/, /확인/, /확인/].entries())
    assert.match(pending()[i].risk!, re)
  assert.match(pending()[2].detail, /example\.invalid/)
  request(cmd, { command: 'pwd' })
  assert.equal(t.needsInput, true)
  assert.equal(t.status, 'review')
  assert.equal(replies.length, 1)
  board.request(6, cmd, { ...base, command: 'pwd' })
  assert.equal(replies.length, 1)
  board.request(7, cmd, { ...base, command: 'pwd', turnId: 'stale' })
  assert.deepEqual(replies.at(-1)?.result, { error: true })
  board.event('serverRequest/resolved', { threadId: t.threadId, requestId: 1 })
  assert.equal(pending().length, 4)
  for (const req of pending()) board.resolve({ id, request: req.id, decision: 'decline' })
  assert.equal(t.status, 'running')
  assert.ok(!JSON.stringify(t.approvalLog).includes('example.invalid'))
})

const hints = { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
const plugin = (path: string) => ({
  mode: 'form',
  serverName: 'filesystem',
  requestedSchema: { type: 'object', properties: {} },
  _meta: {
    codex_approval_kind: 'mcp_tool_call',
    tool_name: 'list_directory',
    tool_annotations: hints,
    tool_params: { path },
    persist: 'always',
  },
})
const status = {
  name: 'filesystem',
  runtimeStatus: 'connected',
  httpOrigin: null,
  httpUrl: null,
  tools: { list_directory: { name: 'list_directory', annotations: hints } },
}
test('policy file edits are data, not program invocations or reasons to interrupt a running task', async (ctx) => {
  const { base, board, id, t, pending, request, calls } = await setup(ctx)
  const changes = [
    {
      kind: { type: 'update' },
      path: 'server/approvals.ts',
      diff: '+ example: aws ec2 run-instances; ' + Array.from(credentialTools).join(', '),
    },
  ]
  board.event('item/started', { ...base, item: { id: base.itemId, type: 'fileChange', changes } })
  request(file)
  assert.equal(pending().length, 1)
  assert.doesNotMatch(pending()[0].risk!, /비용|인증정보|차단/)
  board.resolve({ id, request: pending()[0].id, decision: 'accept' })
  assert.equal(t.status, 'running')
  assert.equal(
    calls.some((c) => c.method === 'turn/interrupt'),
    false
  )
})

test('credential tool invocation waits for a decision without interrupting the turn', async (ctx) => {
  const { request, pending, calls, t, board, id } = await setup(ctx)
  for (const tool of credentialTools) {
    request(cmd, { command: tool + '.exe' })
    assert.equal(t.status, 'review')
    assert.match(pending()[0].risk!, /인증정보/)
    board.resolve({ id, request: pending()[0].id, decision: 'decline' })
    assert.equal(t.status, 'running')
  }
  request(cmd, { command: 'Get-Location', reason: '인증정보 탈취 도구 관련 검토 정책 변경' })
  assert.equal(pending().length, 0)
  assert.equal(
    calls.some((c) => c.method === 'turn/interrupt'),
    false
  )
})

test('cost review follows the executable operation, not examples or estimates', async (ctx) => {
  const { t, base, cwd } = await setup(ctx)
  const classify = (command: string) =>
    decideApproval(t, cmd, { ...base, command, reason: '유료 API 비용 발생 여부를 확인' })!
  assert.equal(classify('Get-Content docs/sample.md').action, 'allow')
  for (const command of [
    'aws ec2 run-instances --dry-run',
    'aws ec2 describe-instances',
    'aws ec2 start-instances --generate-cli-skeleton',
    'aws ec2 run-instances help',
    'echo "aws ec2 start-instances"',
    'git checkout main',
    'gcloud compute instances create --dry-run',
    'Select-String -Path docs/sample.md -Pattern 비용',
  ]) {
    assert.doesNotMatch(classify(command).risk, /비용|과금/)
  }
  for (const command of [
    'aws ec2 run-instances --image-id example',
    'aws --region ap-northeast-2 ec2 start-instances --instance-ids demo',
    'pwsh.exe -NoProfile -Command "aws ec2 start-instances --instance-ids demo"',
    'aws rds create-db-instance',
    'stripe invoices pay invoice-id',
  ]) {
    const result = classify(command)
    assert.equal(result.action, 'ask')
    assert.match(result.risk, /비용/)
  }
  const tool = plugin(cwd)
  const checkTool = (DryRun: boolean) =>
    decideApproval(t, mcp, {
      ...base,
      ...tool,
      serverName: 'cloud',
      _meta: { ...tool._meta, tool_name: 'aws_ec2_start_instances', tool_params: { DryRun } },
    })!
  assert.match(checkTool(false).risk, /비용/)
  assert.doesNotMatch(checkTool(true).risk, /비용/)
})

test('only scoped, registered local read tools qualify, no persistence, auth or arbitrary forms', async (ctx) => {
  const { rpc, cwd, t, base, request, pending, replies, board, id } = await setup(ctx)
  const tool = plugin(cwd)
  rpc.call = async (method, params) => {
    assert.equal(method, 'mcpServerStatus/list')
    assert.equal(params.threadId, t.threadId)
    return { data: [status] }
  }
  request(mcp, tool)
  await flush()
  assert.deepEqual(replies.at(-1)?.result, { action: 'accept', content: {}, _meta: null })
  assert.equal(pending().length, 0)
  for (const mod of [
    { tool_name: 'delete_file' },
    { tool_annotations: { ...hints, destructiveHint: true } },
    { tool_params: { path: cwd, recipient: 'outside' } },
    { tool_params: { path: join(cwd, '..') } },
    { codex_sensitive_action: true },
    { tool_annotations: { readOnlyHint: true } },
  ]) {
    const r = decideApproval(
      t,
      mcp,
      { ...base, ...tool, _meta: { ...tool._meta, ...mod } },
      undefined,
      status
    )
    assert.equal(r?.action, 'ask')
  }
  for (const registration of [
    undefined,
    { ...status, httpOrigin: 'https://example.invalid' },
    { ...status, tools: {} },
  ])
    assert.equal(decideApproval(t, mcp, { ...base, ...tool }, undefined, registration)?.action, 'ask')
  request(mcp, {
    ...tool,
    serverName: 'mail',
    _meta: { ...tool._meta, tool_name: 'send', tool_params: { to: 'someone@example.invalid' } },
  })
  const ticket = pending()[0]
  assert.equal(ticket.kind, 'plugin')
  board.resolve({ id, request: ticket.id, decision: 'accept', _meta: { persist: 'always' } })
  assert.deepEqual(replies.at(-1)?.result, { action: 'accept', content: {}, _meta: null })
  request(mcp, { ...tool, mode: 'url' })
  request(mcp, { ...tool, requestedSchema: { type: 'object', properties: { input: { type: 'string' } } } })
  assert.deepEqual(
    replies.slice(-2).map((r) => r.result.action),
    ['decline', 'decline']
  )
})

test('async MCP verification cannot resurrect a resolved request', async (ctx) => {
  const { rpc, board, base, cwd, request, pending, replies } = await setup(ctx)
  rpc.call = async () => ({ data: [status] })
  request(mcp, plugin(cwd))
  board.event('serverRequest/resolved', { ...base, requestId: 1 })
  await flush()
  assert.equal(replies.length, 0)
  assert.equal(pending().length, 0)
})

test('ordinary-looking files with private values, unreadable text or large content require confirmation', async (ctx) => {
  const { t, cwd, base } = await setup(ctx)
  const path = join(cwd, 'docs', 'sample.md')
  for (const content of [
    '분석 자료\n010-0000-0000',
    'name@example.invalid',
    'api_key = placeholder',
    '\0binary',
    Buffer.from([255]),
    'x'.repeat(512 * 1024 + 1),
  ]) {
    writeFileSync(path, content)
    const decision = decideApproval(t, cmd, { ...base, command: 'cat docs/sample.md' })
    assert.equal(decision?.action, 'ask')
    assert.ok(!decision?.detail.includes('example.invalid'))
    assert.equal(
      decideApproval(t, perm, { ...base, permissions: { fileSystem: { read: [path] } } })?.action,
      'ask'
    )
    assert.equal(
      decideApproval(
        t,
        mcp,
        { ...base, ...plugin(path), _meta: { ...plugin(path)._meta, tool_name: 'read_text_file' } },
        undefined,
        { ...status, tools: { read_text_file: { name: 'read_text_file', annotations: hints } } }
      )?.action,
      'ask'
    )
  }
})
test('unknown features, unverifiable execution and expired requests cannot auto-grant', async (ctx) => {
  const { t, base, request, board, replies, pending, id } = await setup(ctx)
  assert.equal(decideApproval(t, cmd, { ...base, command: 'pwd', extraGrant: {} })?.action, 'ask')
  assert.equal(
    decideApproval(t, cmd, { ...base, command: 'pwd', reason: '바이러스 검사 정책 문서 조회' })?.action,
    'allow'
  )
  assert.equal(
    decideApproval(
      t,
      cmd,
      { ...base, command: 'pwd' },
      { type: 'commandExecution', command: 'different', cwd: t.cwd }
    )?.action,
    'ask'
  )
  assert.equal(
    decideApproval(t, cmd, { ...base, command: 'pwd', additionalPermissions: { network: { enabled: true } } })
      ?.action,
    'ask'
  )
  request(cmd, { command: 'custom-command' })
  const ticket = pending()[0].id
  await board.cancel(id)
  assert.throws(() => board.resolve({ id, request: ticket, decision: 'accept' }))
  request(cmd, { command: 'pwd' })
  assert.deepEqual(replies.at(-1)?.result, { error: true })
  complete(board, id, '', 'interrupted')
  request(cmd, { command: 'pwd' })
  assert.deepEqual(replies.at(-1)?.result, { error: true })
})
test('only a single new child directory can be automatically created in write mode', async (ctx) => {
  const { t, base } = await setup(ctx)
  for (const command of ["New-Item -ItemType Directory -Path '새 폴더'", 'mkdir notes']) {
    assert.equal(decideApproval(t, cmd, { ...base, command })?.action, 'allow')
    assert.equal(decideApproval({ ...t, access: 'read-only' }, cmd, { ...base, command })?.action, 'ask')
  }
  for (const command of [
    'mkdir docs',
    'mkdir .git',
    'mkdir ../notes',
    'mkdir a b',
    'mkdir -p notes',
    'mkdir notes; pwd',
    'New-Item -ItemType File -Path notes',
  ]) {
    assert.equal(decideApproval(t, cmd, { ...base, command })?.action, 'ask')
  }
})
test('approval mode follows task, reservation and saved preferences without changing the active turn', async (ctx) => {
  const { board, id, input, request, replies, pending, t, stored } = await setup(ctx)
  board.configure({ ...defaults, approvalMode: 'manual' })
  board.setOptions({ ...input, id, approvalMode: 'manual' })
  board.reserve({ ...input, id, requestId: t.requestId, approvalMode: 'manual' })
  request(cmd, { command: 'pwd' })
  assert.equal(replies[0].result.decision, 'accept')
  assert.equal(pending().length, 0)
  assert.equal(t.approvalMode, 'delegate')
  assert.equal(t.next!.job.approvalMode, 'manual')
  assert.throws(() => board.setOptions({ ...input, id, approvalMode: 'always' }))
  assert.throws(() => board.configure({ ...defaults, approvalMode: 'always' }))
  const after = fake(stored()).board
  assert.equal(after.get(id).preferred?.approvalMode, 'manual')
  assert.equal(after.configuration.approvalMode, 'manual')
  complete(board, id)
  board.review(id, true)
  await flush()
  assert.equal(t.approvalMode, 'manual')
  request(cmd, { command: 'pwd', turnId: t.lastTurn })
  assert.equal(pending().length, 1)
})
