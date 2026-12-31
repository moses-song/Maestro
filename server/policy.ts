import { isAbsolute, relative, sep } from 'node:path'
import {
  defaults,
  customRuleLimits,
  orderedRules,
  ruleKeys,
  type Access,
  type ApprovalMode,
  type Message,
  type Model,
  type Options,
  type Prompt,
  type Settings,
  type Task,
  type Choice,
} from '../src/types.ts'
import type { Payload } from './codex.ts'

export function check(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error(reason)
}
export function validatedText(value: unknown, limit = 32000) {
  check(
    typeof value === 'string' && value.trim() && value.length <= limit,
    `1~${limit}자 사이의 내용을 입력하세요.`
  )
  return value.trim()
}
export function asModel(m: Payload): Model {
  const efforts = m.supportedReasoningEfforts.map((x: Payload) => x.reasoningEffort)
  return {
    id: m.model,
    name: m.displayName || m.model,
    primary: !!m.isDefault,
    efforts,
    effort: efforts.includes(m.defaultReasoningEffort) ? m.defaultReasoningEffort : efforts[0] || '',
  }
}
function choice(input: Payload, models: Model[]): Choice {
  const agent = input.agent ?? 'codex'
  const m = models.find((m) => (m.agent || 'codex') === agent && m.id === input.model)
  check(
    m && (m.efforts.length ? m.efforts.includes(input.effort) : input.effort === ''),
    '연결된 에이전트의 모델과 추론 수준을 선택하세요.'
  )
  return { agent, model: m.id, effort: input.effort }
}
function approvalMode(value: unknown): ApprovalMode {
  check(value === 'manual' || value === 'delegate', '승인 방식을 확인하세요.')
  return value
}
export function optionsFor(input: Payload, models: Model[]): Options {
  const lead = choice(input, models)
  check(input.access === 'read-only' || input.access === 'workspace-write', '실행 권한을 확인하세요.')
  return {
    ...lead,
    access: input.access,
    approvalMode:
      lead.agent === 'codex'
        ? approvalMode(input.approvalMode === undefined ? defaults.approvalMode : input.approvalMode)
        : undefined,
    reviewer: input.reviewer ? choice(input.reviewer, models) : undefined,
  }
}
export function promptFor(input: Payload, models: Model[]): Prompt {
  const settings = optionsFor(input, models)
  const attachments = input.attachments || []
  check(Array.isArray(attachments) && attachments.length <= 5, '첨부는 최대 5개입니다.')
  const files = attachments.map((a) => ({
    name: validatedText(a.name, 180),
    text: validatedText(a.text, 24000),
  }))
  check(files.reduce((n, f) => n + f.text.length, 0) <= 24000, '첨부 텍스트는 합계 24,000자 이내여야 합니다.')
  return {
    ...settings,
    text: validatedText(input.text),
    after: input.after ? validatedText(input.after, 100) : undefined,
    attachments: files.length ? files : undefined,
  }
}
// Retire old findings without treating their questions as new requests.
export const retiredRules: readonly string[] = ['ungrounded', 'privacy', 'impact']

function customRulesFor(value: unknown = []) {
  check(Array.isArray(value) && value.length <= customRuleLimits.count, '사용자 기준은 최대 10개입니다.')
  const names = new Set<string>()
  return value.map((rule) => {
    check(rule && typeof rule.enabled === 'boolean', '사용자 기준의 사용 여부를 확인하세요.')
    const title = validatedText(rule.title, customRuleLimits.title)
    const condition = validatedText(rule.condition, customRuleLimits.condition)
    check(!/[\x00-\x1f]/.test(title) && !names.has(title), '기준 이름은 중복 없이 한 줄로 입력하세요.')
    names.add(title)
    return { title, condition, enabled: rule.enabled as boolean }
  })
}

export function settingsFor(input: Payload): Settings {
  const { parallel, review, skill, memoryLimit, autoMemory, syncSeconds } = { ...defaults, ...input }
  const saved: unknown = input.checks === undefined ? defaults.checks : input.checks
  check(Array.isArray(saved), '검토 기준을 확인하세요.')
  const migrated = saved.some((key) => retiredRules.includes(key))
  const checks = saved
    .map((key) => (key === 'impact' ? 'cost' : key))
    .filter((key) => !retiredRules.includes(key))
  if (migrated && !checks.length) checks.push(...ruleKeys)
  check(Number.isInteger(parallel) && parallel >= 1 && parallel <= 6, '동시 실행 수는 1~6개입니다.')
  check(['always', 'changes', 'rules'].includes(review) && typeof skill === 'boolean', '설정을 확인하세요.')
  const customRules = customRulesFor(input.customRules)
  check(
    (checks.length || customRules.some((r) => r.enabled)) && checks.every((k) => ruleKeys.includes(k)),
    '검토 기준을 하나 이상 선택하세요.'
  )
  check(
    Number.isInteger(memoryLimit) &&
      memoryLimit >= 70 &&
      memoryLimit <= 95 &&
      typeof autoMemory === 'boolean',
    '메모리 기준을 70~95%로 설정하세요.'
  )
  check(
    Number.isInteger(syncSeconds) && syncSeconds >= 2 && syncSeconds <= 30,
    '동기화 간격은 2~30초로 설정하세요.'
  )
  return {
    parallel,
    review,
    approvalMode: approvalMode(input.approvalMode === undefined ? defaults.approvalMode : input.approvalMode),
    skill,
    checks: orderedRules(checks),
    customRules,
    memoryLimit,
    autoMemory,
    syncSeconds,
    policyVersion: defaults.policyVersion,
  }
}
export function overlaps(a: string, b: string) {
  const rel = relative(a, b)
  return !rel || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep))
}
export function blocked(task: Task, tasks: Task[], parallel: number) {
  const after = task.queued?.after
  if (after && tasks.find((t) => t.id === after)?.status !== 'done') return '선행 업무 완료 대기'
  const running = tasks.filter((t) => t.status === 'running' || t.needsInput)
  if (running.some((t) => overlaps(t.cwd, task.cwd) || overlaps(task.cwd, t.cwd)))
    return '같은 작업 폴더 사용 중'
  return running.length >= parallel ? '동시 실행 한도 도달' : ''
}
export function finishPolicy(answer: string, access: Access, usedTools: boolean, settings: Settings) {
  const marker = answer
    .trimEnd()
    .split('\n')
    .at(-1)
    ?.trim()
    .replace(/^\[\[RELAY:/, '[[MAESTRO:')
  if (marker === '[[MAESTRO:INPUT]]')
    return { status: 'review', info: '추가 답변 필요', attention: true } as const
  if (marker === '[[MAESTRO:BLOCKED]]')
    return { status: 'review', info: '진행 조건 확인 필요', attention: true } as const
  if (!answer.trim()) return { status: 'review', info: '최종 응답 확인 필요' } as const
  if (settings.review === 'changes' && access === 'read-only' && !usedTools) {
    return { status: 'done', info: '읽기 전용 응답 자동 완료' } as const
  }
  return { status: 'review', info: '결과 검토 필요' } as const
}

export function titleOf(t: Payload) {
  const s = String(t.name?.trim() || t.preview || '')
    .replace(/<environment_context>[\s\S]*?<\/environment_context>/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return s.slice(0, 120) || '제목 없는 세션'
}

export function messageOf(item: Payload, turnId: string, time?: number): Message | null {
  const base = { id: item.id, turnId, time: item.completedAtMs || item.startedAtMs || time || undefined }
  switch (item.type) {
    case 'userMessage': {
      const text = item.content
        .filter((x: Payload) => x.type === 'text')
        .map((x: Payload) => x.text)
        .join('\n')
        .replace(/<environment_context>[\s\S]*?<\/environment_context>/g, '')
        .trim()
      return text ? { ...base, role: 'user', text } : null
    }
    case 'agentMessage':
      return { ...base, role: item.phase === 'commentary' ? 'progress' : 'agent', text: item.text || '' }
    case 'plan':
      return { ...base, role: 'progress', text: item.text }
    case 'commandExecution':
      return {
        ...base,
        role: 'action',
        text: item.command?.slice(0, 500) || '명령 실행',
        detail: [
          item.exitCode != null ? `종료 코드 ${item.exitCode}` : item.status,
          item.aggregatedOutput?.slice(-8000),
        ]
          .filter(Boolean)
          .join('\n'),
      }
    case 'mcpToolCall':
      return { ...base, role: 'action', text: `${item.server} · ${item.tool}`, detail: item.status }
    case 'fileChange':
      return {
        ...base,
        role: 'change',
        paths: item.changes
          .filter((change: Payload) => change.kind?.type !== 'delete')
          .map((change: Payload) => change.kind?.movePath || change.kind?.move_path || change.path)
          .filter((path: unknown) => typeof path === 'string'),
        text: item.changes.map((x: Payload) => x.path).join(', '),
        detail: item.changes
          .map((x: Payload) => x.path + '\n' + x.diff)
          .join('\n')
          .slice(0, 120000),
      }
    default:
      return null
  }
}
