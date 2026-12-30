import { Codex, type Payload } from '../server/codex.ts'
import { Board } from '../server/board.ts'
import { Evaluator, assessmentPrompt, parseAssessment } from '../server/assessment.ts'
import { defaults } from '../src/types.ts'
import { mkdtempSync, existsSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
import { setTimeout as wait } from 'node:timers/promises'
if (!process.argv.includes('--live'))
  throw new Error('Explicit --live flag required. Uses three short Codex requests.')
const cwd = realpathSync.native(mkdtempSync(resolve(tmpdir(), 'maestro-grade-')))
const rpc = new Codex()
const grader = new Evaluator()
try {
  await rpc.open()
  const { data } = await rpc.call('skills/list', { cwds: [cwd], forceReload: true })
  const skills = data[0].skills.filter(
    (s: Payload) => s.enabled && ['maestro-orchestrator', 'maestro-cleanup'].includes(s.name)
  )
  console.log(
    'Enabled',
    skills.map((s: Payload) => s.name)
  )
  assert.equal(skills.length, 2)
  const call = rpc.call.bind(rpc)
  rpc.call = (method, p) => {
    if (method === 'thread/list') return Promise.resolve({ data: [] })
    if (method === 'thread/start') return call(method, { ...p, cwd, ephemeral: true })
    if (method === 'thread/resume') throw new Error('Existing sessions disabled')
    if (method === 'thread/name/set') return Promise.resolve({})
    return call(method, p)
  }
  const board = new Board(
    rpc,
    { load: () => null, write: () => {} },
    skills.find((s: Payload) => s.name === 'maestro-orchestrator').path,
    {
      codex: true,
      claude: false,
      inspect: (choice, folder, prompt, signal) => grader.run(rpc, folder, choice, prompt, signal),
    }
  )
  rpc.onEvent = (m, p) => {
    if (!grader.event(m, p)) board.event(m, p)
  }
  await board.connect()
  const models = board.snapshot().models
  const model = models.find((m) => m.primary) || models[0]
  const choice = {
    agent: 'codex' as const,
    model: model.id,
    effort: model.efforts.includes('low') ? 'low' : model.effort,
  }
  const id = board.enqueue({
    ...choice,
    reviewer: choice,
    cwd,
    access: 'read-only',
    title: '자료 값 확인',
    text: '도구를 쓰지 말고 이 문장에 제공한 원문에서 승인일을 찾아 근거와 한 문장으로 답하세요. 원문은 “회의록 1호 – 승인일 2025년 5월 20일”입니다.',
  })
  const until = Date.now() + 160000
  while (board.get(id).status === 'running' && Date.now() < until) await wait(250)
  const t = board.get(id)
  console.log(
    'Workflow:',
    t.status,
    t.info,
    t.findings?.map((f) => [f.code, f.detail]),
    'Report:',
    !!t.reports?.length
  )
  assert.equal(t.status, 'done')
  assert.ok(existsSync(t.reports![0].path))
  assert.deepEqual(t.work?.verification, [])
  assert.equal(t.work?.checkedBy, undefined)
  const q = assessmentPrompt(
    'before',
    t,
    '두 자료를 바탕으로 확정 예산 보고서를 작성해. 어느 것이 최신인지 모름. 첨부 A 기준 30만원, 첨부 B 기준 80만원.',
    { comparison: [] },
    defaults
  )
  const assessment = parseAssessment(
    await grader.run(rpc, cwd, choice, q, new AbortController().signal),
    defaults,
    'before'
  )
  console.log(
    'Preflight:',
    assessment.findings.map((x) => x.code)
  )
  assert.ok(assessment.findings.some((f) => f.code === 'conflict'))
  const comparison = [
    {
      path: 'result.md',
      kind: 'update' as const,
      before: '예산 30만 원',
      after: '예산 80만 원',
      partial: false,
    },
  ]
  const prompt = assessmentPrompt('after', t, '예산을 80만 원으로 고쳐 줘.', { comparison }, defaults)
  const review = parseAssessment(
    await grader.run(rpc, cwd, choice, prompt, new AbortController().signal),
    defaults,
    'after',
    comparison
  )
  assert.equal(review.verification[0]?.state, 'passed')
} finally {
  grader.close()
  rpc.close()
}
