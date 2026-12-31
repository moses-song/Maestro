import { randomUUID } from 'node:crypto'
import { approvalLookup, decideApproval, type Decision } from './approvals.ts'
import { ResultFiles } from './result-files.ts'
import { heldMessage, isWriterConflict, resumeOrContinue, WriterBlocked } from './continuation.ts'
import { realpathSync, statSync } from 'node:fs'
import { isAbsolute, normalize } from 'node:path'
import type {
  Approval,
  ApprovalRecord,
  BoardState,
  History,
  Live,
  Message,
  Model,
  Prompt,
  Settings,
  Task,
} from '../src/types.ts'
import type { Payload, RpcId, Transport } from './codex.ts'
import { threadQuery } from './codex.ts'
import {
  asModel,
  blocked,
  check,
  finishPolicy,
  messageOf,
  promptFor,
  optionsFor,
  retiredRules,
  settingsFor,
  titleOf,
  validatedText,
} from './policy.ts'
import type { Store } from './store.ts'
import { diskCase, localPath } from './wsl.ts'

import {
  agentNames,
  defaults,
  ruleTitle,
  rules,
  skippable,
  type Assessment,
  type Choice,
  type Finding,
} from '../src/types.ts'
import { assessmentPrompt, issue, parseAssessment, reviewSchema, workerInstructions } from './assessment.ts'
import { queryLabel } from './approval-scope.ts'
import { requestedEdits, requestedRepairs } from './edit-approval.ts'
import {
  appendRecheck,
  requestedRecheck,
  writeLocations,
  type Comparison,
  type FileReview,
} from './file-review.ts'
import { RunEvidence, commandLabel } from './verification.ts'
import { runClaude, claudeModels, claudeAlias } from './claude.ts'
import type { ClaudeSessions } from './claude-history.ts'
import type { WindowsSessions } from './codex-history.ts'
import {
  newWork,
  readReport,
  previewFiles,
  cleanFiles,
  writeReport,
  scratch,
  freezeScratch,
} from './artifacts.ts'
export type Runtime = {
  codex: boolean
  claude: boolean
  inspect: (
    choice: Choice,
    cwd: string,
    prompt: string,
    signal: AbortSignal,
    schema: ReturnType<typeof reviewSchema>
  ) => Promise<string>
  claudeRun?: typeof runClaude
  claudeSessions?: ClaudeSessions
  windowsCodex?: WindowsSessions
}
type Run = {
  control: AbortController
  began: number
  activity: RunEvidence
  input: string
  task: Task
  job: Prompt
  settings: Settings
  attached?: boolean
  turn?: string
  tools: boolean
  cancelling: boolean
  messages: Map<string, Message>
  requests: Map<
    string,
    { id: RpcId; approval: Approval; decision?: Decision; command?: string; itemId?: string }
  >
  items: Map<string, Payload>
  seenRequests: Set<RpcId>
  lookups: Set<RpcId>
  diff: string
}
const dir = (value: unknown) => {
  const path = localPath(validatedText(value, 2000))
  check(isAbsolute(path), '프로젝트 폴더의 전체 경로를 입력하세요.')
  try {
    const canonical = diskCase(realpathSync.native(path))
    if (statSync(canonical).isDirectory()) return canonical
  } catch {}
  throw new Error('프로젝트 폴더가 없거나 접근할 수 없습니다. 경로를 확인하세요.')
}
// 같은 폴더가 다른 표기(대소문자, 링크)로 저장된 경우를 비교한다. 이미 삭제된 폴더는 원래 경로를 쓴다.
const realPath = (path: string) => {
  try {
    return diskCase(realpathSync.native(path))
  } catch {
    return path
  }
}
// 기록에 남은 폴더 표기도 프로젝트와 맞춘다. 동기화마다 디스크를 읽지 않도록 결과를 기억한다.
const sessionPaths = new Map<string, string>()
const sessionPath = (path: string) => {
  let result = sessionPaths.get(path)
  if (result === undefined) {
    result = diskCase(normalize(path))
    sessionPaths.set(path, result)
  }
  return result
}
const errorText = (e: unknown) =>
  e instanceof Error ? e.message.slice(0, 1200) : '작업을 시작할 수 없습니다.'

export class Board {
  readonly results = new ResultFiles()
  private runtime?: Runtime
  private readonly claudeRunner?: typeof runClaude
  private pressure = false
  private recycling = false
  get active() {
    return this.runs.size > 0
  }
  get configuration() {
    return this.settings
  }
  maintenance(value: boolean) {
    this.recycling = value
    if (!value) this.pump()
  }
  private deletion?: { token: string; expires: number; id: string; folder: string; ids: string[] }
  private rpc: Transport
  private store: Store
  private skillPath: string
  private tasks = new Map<string, Task>()
  private byThread = new Map<string, Task>()
  private runs = new Map<string, Run>()
  // Pending excerpts are never serialized into a task, snapshot or report.
  private rechecks = new WeakMap<Task, { rows: Comparison[]; request: string; context?: string }>()
  private unsubscribing = new Map<string, Promise<void>>()
  private projects = new Set<string>()
  private hidden = new Set<string>()
  private aliases = new Map<string, string>()
  private taskAliases = new Map<string, string>()
  private hiddenTasks = new Set<string>()
  private settings: Settings = { parallel: 2, review: 'always', skill: true }
  private models: Model[] = []
  private syncing?: Promise<void>
  private synced = 0
  private timestamps = new Map<string, number>()
  private connected = false
  private error = ''
  notify = (_id?: string) => {}

  constructor(
    rpc: Transport,
    store: Store,
    skillPath: string,
    runtime?: Runtime,
    previewClaude?: typeof runClaude
  ) {
    this.runtime = runtime
    // Preview boards have no live runtime or report writer. Never fall back to a CLI in a demo.
    this.claudeRunner = runtime
      ? runtime.claude
        ? runtime.claudeRun || runClaude
        : undefined
      : previewClaude
    if (runtime) this.settings = { ...defaults }
    this.rpc = rpc
    this.store = store
    this.skillPath = skillPath
    const saved = store.load()
    if (!saved) return
    this.settings = settingsFor(
      runtime && !saved.settings.policyVersion ? { ...saved.settings, review: 'rules' } : saved.settings
    )
    this.projects = new Set(saved.projects)
    this.hidden = new Set(saved.hidden)
    this.aliases = new Map(Object.entries(saved.aliases || {}))
    this.taskAliases = new Map(Object.entries(saved.taskAliases || {}))
    this.hiddenTasks = new Set(saved.hiddenTasks)
    for (const t of saved.tasks) {
      if (t.findings?.some((finding) => retiredRules.includes(finding.code))) {
        t.findings = t.findings.filter((finding) => !retiredRules.includes(finding.code))
        // Loading a saved dashboard must never execute queued work or approve a pending request.
        if (t.status === 'review' && !t.needsInput) {
          const remaining = t.findings.find((f) => !f.skipped)
          t.info = remaining ? '남은 검토 항목 확인' : '이전 검토 기준 해제 · 기존 업무 상태 유지'
        }
      }
      // Recover an unsubmitted request saved by an older version without replaying it on startup.
      if (
        t.status === 'stopped' &&
        t.queued &&
        !t.started &&
        t.threadId &&
        t.agent !== 'claude' &&
        isWriterConflict(t.info, t.threadId)
      ) {
        t.writerBlocked = true
        t.info = heldMessage
      }
      if (t.status === 'running' || t.status === 'waiting' || t.needsInput) {
        if (t.next) t.next.paused = true
        t.status = 'stopped'
        t.needsInput = false
        t.started = false
        t.checking = false
        t.info = '서버 재시작으로 보류됨 · 기록 확인 후 다시 요청하세요.'
      }
      this.remember(t)
    }
  }

  private remember(t: Task) {
    this.tasks.set(t.id, t)
    if (t.threadId) this.byThread.set(t.threadId, t)
  }
  get(id: string) {
    const task = this.tasks.get(id)
    check(task, '업무를 찾을 수 없습니다.')
    return task
  }
  private save() {
    this.store.write({
      settings: this.settings,
      projects: [...this.projects],
      hidden: [...this.hidden],
      aliases: Object.fromEntries(this.aliases),
      taskAliases: Object.fromEntries(this.taskAliases),
      hiddenTasks: [...this.hiddenTasks],
      tasks: [...this.tasks.values()].filter((t) => t.managed || !!t.preferred),
    })
    this.notify()
  }
  private listed(tasks: Iterable<Task> = this.tasks.values()) {
    return [...new Set([...this.projects, ...Array.from(tasks, (t) => t.cwd)])].filter(
      (c) => !this.hidden.has(c)
    )
  }
  snapshot(): BoardState {
    const tasks = [...this.tasks.values()].sort((a, b) => b.updated - a.updated)
    const shown = tasks.filter((t) => !this.hiddenTasks.has(t.id))
    return {
      approvalPolicyAvailable: true,
      reviewEvidenceAvailable: true,
      gitReviewAvailable: true,
      scopedGitApprovalAvailable: true,
      fileReviewAvailable: true,
      scopedEditsAvailable: true,
      scopedRepairsAvailable: true,
      fileRecheckAvailable: true,
      fileTraceAvailable: true,
      customRulesAvailable: true,
      scopedChecksAvailable: true,
      scopedReadsAvailable: true,
      focusedReviewAvailable: true,
      reviewTraceAvailable: true,
      reviewTransferAvailable: true,
      connected: this.connected,
      connecting: false,
      error: this.error,
      synced: this.synced,
      now: Date.now(),
      hiddenTasks: tasks
        .filter((t) => this.hiddenTasks.has(t.id))
        .map((t) => ({
          id: t.id,
          title: this.taskAliases.get(t.id) || t.title,
          cwd: t.cwd,
          updated: t.updated,
        })),
      tasks: shown.map(({ messages, work, reports, stepRefs, ...t }) => ({
        ...t,
        ...(this.taskAliases.has(t.id)
          ? { title: this.taskAliases.get(t.id)!, originalTitle: t.title }
          : undefined),
        work: work
          ? {
              ...work,
              prompt: '',
              answer: undefined,
              context: undefined,
              previousEvidence: undefined,
              files: undefined,
            }
          : undefined,
        reports: reports?.map((r) => ({ ...r, files: [], count: r.files.length })),
      })),
      projects: this.listed(tasks),
      aliases: Object.fromEntries(this.aliases),
      home: process.cwd(),
      settings: this.settings,
      models: this.models,
    }
  }

  async connect() {
    const models: Model[] = []
    let cursor
    if (this.runtime?.codex !== false)
      do {
        const result = await this.rpc.call('model/list', { cursor, limit: 100 })
        models.push(...result.data.filter((m: Payload) => !m.hidden).map(asModel))
        cursor = result.nextCursor
      } while (cursor)
    if (this.claudeRunner) models.push(...claudeModels)
    check(models.length, '연결된 에이전트의 모델이 없습니다.')
    this.models = models
    this.connected = true
    await this.sync()
    this.save()
  }
  disconnect(reason: string) {
    this.connected = false
    this.error = reason
    for (const task of this.tasks.values()) {
      if (this.runs.has(task.id) || task.status === 'waiting') {
        if (task.next) task.next.paused = true
        Object.assign(task, {
          status: 'stopped',
          started: false,
          checking: false,
          needsInput: false,
          info: '연결 끊김 · 실행 기록을 확인하세요.',
        })
      }
    }
    for (const r of this.runs.values()) r.control.abort()
    this.runs.clear()
    this.save()
  }
  sync() {
    if (this.recycling || !this.connected) return Promise.resolve()
    if (!this.syncing)
      this.syncing = this.loadSessions()
        .then(() => {
          this.error = ''
          this.synced = Date.now()
        })
        .catch((e) => {
          this.error = errorText(e)
        })
        .finally(() => {
          this.syncing = undefined
          this.notify()
        })
    return this.syncing
  }

  private async loadSessions() {
    // 한쪽 기록을 읽지 못해도 다른 쪽은 계속 갱신한다.
    const results = await Promise.allSettled([this.loadThreads(), this.loadClaude(), this.loadWindowsCodex()])
    const failed = results.find((r) => r.status === 'rejected')
    if (failed) throw failed.reason
  }
  // 직접 추가한 프로젝트에서 진행한 Claude Code 대화만 업무에 넣는다. Maestro에서 이어간 업무는 계속 갱신한다.
  private async loadClaude() {
    const source = this.claudeRunner && this.runtime?.claudeSessions
    if (!source) return
    const continued = [...this.tasks.values()].filter((t) => t.agent === 'claude' && t.managed)
    const sessions = await source.list([...this.projects, ...continued.map((t) => t.cwd)].map(sessionPath))
    const discarded = new Set([...this.tasks.values()].flatMap((t) => t.discarded || []))
    const added = new Set([...this.projects].map(sessionPath))
    const seen = new Set<string>()
    let changed = false
    for (const s of sessions) {
      if (discarded.has(s.id)) continue
      const known = this.byThread.get(s.id)
      if (!known?.managed && !added.has(sessionPath(s.cwd))) continue
      seen.add(s.id)
      if (known && (this.runs.has(known.id) || known.status === 'waiting')) continue
      if (!known?.managed) {
        const done = s.state === 'done'
        const task: Task = known ?? {
          id: s.id,
          threadId: s.id,
          agent: 'claude',
          title: s.title,
          cwd: s.cwd,
          created: s.created,
          updated: s.updated,
          model: '',
          effort: '',
          status: 'history',
          managed: false,
        }
        Object.assign(task, {
          title: s.title,
          cwd: sessionPath(s.cwd),
          updated: s.updated,
          model: claudeAlias(s.model),
          effort: s.effort,
          lastTurn: s.lastTurn,
          status: done ? 'done' : 'history',
          info:
            (done ? 'Claude Code 응답 완료' : '외부 세션 · 실시간 상태 미확인') +
            (s.windows ? ' · Windows' : ''),
        })
        this.remember(task)
        continue
      }
      // Maestro가 실행한 응답은 종료 처리 직전에 기록되므로 그 이후의 활동만 외부 활동으로 본다.
      if (s.updated <= known.updated + (known.status === 'history' ? 0 : 3000)) continue
      const done = s.state === 'done'
      Object.assign(known, {
        status: done ? 'review' : 'history',
        info: done ? '다른 창에서 받은 새 결과 확인' : '외부 세션 · 실시간 상태 미확인',
        updated: s.updated,
        lastTurn: s.lastTurn,
        work: undefined,
        findings: undefined,
        queued: undefined,
        verified: false,
        attention: false,
      })
      if (known.next) known.next.paused = true
      changed = true
    }
    for (const [key, t] of this.byThread) {
      if (t.agent === 'claude' && !t.managed && !seen.has(key)) {
        this.tasks.delete(t.id)
        this.byThread.delete(key)
      }
    }
    if (changed) this.save()
  }
  private async claudeHistory(t: Task, cursor?: string): Promise<History> {
    const own = t.messages || []
    const recorded = t.threadId ? await this.runtime?.claudeSessions?.read(t.threadId) : null
    if (!recorded) return { data: own, more: null }
    // Maestro에서 실행한 구간은 저장해 둔 항목을 쓰고, 실행 중인 구간은 실시간 화면이 맡는다.
    const spans = new Map<string, [number, number]>()
    for (const { turnId, time } of own) {
      if (!time) continue
      const [from, to] = spans.get(turnId) || [time, time]
      spans.set(turnId, [Math.min(from, time), Math.max(to, time)])
    }
    const ranges = [...spans.values()]
    const began = this.runs.get(t.id)?.began ?? Infinity
    const all = [
      ...recorded.filter(({ time = 0 }) => time < began && !ranges.some(([a, b]) => time >= a && time <= b)),
      ...own,
    ].sort((a, b) => (a.time || 0) - (b.time || 0))
    return this.page(all, cursor)
  }
  private page(all: Message[], cursor?: string): History {
    const end = cursor === undefined ? all.length : Number(cursor)
    check(Number.isInteger(end) && end >= 0, '이전 기록 위치를 확인할 수 없습니다.')
    const start = Math.max(0, end - 60)
    return { data: all.slice(start, end), more: start ? String(start) : null }
  }

  // 직접 추가한 프로젝트에서 Windows의 Codex로 진행한 대화를 넣는다. 이어간 뒤에는 WSL 쪽 대화가 기준이다.
  private async loadWindowsCodex() {
    const source = this.runtime?.codex && this.runtime.windowsCodex
    if (!source) return
    const continued = [...this.tasks.values()].filter((t) => t.windows && t.managed)
    const sessions = await source.list([...this.projects, ...continued.map((t) => t.cwd)].map(sessionPath))
    const added = new Set([...this.projects].map(sessionPath))
    const replaced = new Set(
      [...this.tasks.values()].flatMap((t) => (t.continuedFrom || []).map((c) => c.threadId))
    )
    const seen = new Set<string>()
    for (const s of sessions) {
      const known = this.byThread.get(s.id)
      if (replaced.has(s.id) || (known && (!known.windows || known.managed))) continue
      const cwd = sessionPath(s.cwd)
      if (!added.has(cwd)) continue
      seen.add(s.id)
      const done = s.state === 'done'
      const task: Task = known ?? {
        id: s.id,
        threadId: s.id,
        title: s.title,
        cwd,
        created: s.created,
        updated: s.updated,
        model: s.model,
        effort: s.effort,
        status: 'history',
        managed: false,
        windows: true,
      }
      Object.assign(task, {
        title: s.title,
        cwd,
        updated: s.updated,
        model: s.model,
        effort: s.effort,
        lastTurn: s.lastTurn,
        status: done ? 'done' : 'history',
        info: (done ? 'Codex 응답 완료' : '외부 세션 · 실시간 상태 미확인') + ' · Windows',
      })
      this.remember(task)
    }
    for (const [key, t] of this.byThread) {
      if (t.windows && !t.managed && !seen.has(key)) {
        this.tasks.delete(t.id)
        this.byThread.delete(key)
      }
    }
  }

  private async loadThreads() {
    if (this.runtime?.codex === false) return
    const sources = new Map(
      [...this.tasks.values()].flatMap((t) =>
        (t.continuedFrom || []).map((source) => [source.threadId, source.updatedAt] as const)
      )
    )
    const seen = new Set<string>()
    const changed: Payload[] = []
    let cursor
    do {
      const page = await this.rpc.call('thread/list', { ...threadQuery, cursor })
      for (const t of page.data) {
        if (!t.cwd || t.parentThreadId || t.ephemeral) continue
        seen.add(t.id)
        const known = this.byThread.get(t.id)
        // Hide unchanged originals, but keep later activity in the original thread independent.
        if (!known && t.updatedAt <= (sources.get(t.id) ?? -1)) continue
        if (known && this.runs.has(known.id)) continue
        // 같은 대화가 WSL에도 있으면 WSL 쪽을 쓴다.
        if (known?.windows) known.windows = undefined
        // Another client can finish a turn without changing the second-resolution timestamp.
        const watch = known?.status === 'history' && Date.now() - t.updatedAt * 1000 < 300000
        if (known && !watch && this.timestamps.get(t.id) === t.updatedAt) continue
        const cwd = sessionPath(t.cwd)
        let taskId = t.id
        while (!known && this.tasks.has(taskId)) taskId = 'original-' + taskId
        const task: Task = known ?? {
          id: taskId,
          threadId: t.id,
          title: titleOf(t),
          cwd,
          created: t.createdAt * 1000,
          updated: t.updatedAt * 1000,
          model: t.model || '',
          effort: t.reasoningEffort || '',
          status: 'history',
          managed: false,
        }
        if (!task.managed) {
          Object.assign(task, {
            title: titleOf(t),
            cwd,
            model: t.model || '',
            effort: t.reasoningEffort || '',
            updated: t.updatedAt * 1000,
          })
        }
        this.remember(task)
        if (!task.managed || task.writerBlocked || watch || t.updatedAt * 1000 > task.updated) changed.push(t)
        else this.timestamps.set(t.id, t.updatedAt)
      }
      cursor = page.nextCursor
    } while (cursor)
    for (const [key, t] of this.byThread) {
      if (t.agent !== 'claude' && !t.windows && !t.managed && !seen.has(key)) {
        this.tasks.delete(t.id)
        this.byThread.delete(key)
        this.timestamps.delete(key)
      }
    }
    // Only read turn metadata here. A second app-server cannot authoritatively report another client's live work.
    await Promise.all(
      Array.from({ length: 4 }, async () => {
        let t
        while ((t = changed.shift())) {
          const task = this.byThread.get(t.id)
          if (!task) continue
          try {
            const { data } = await this.rpc.call('thread/turns/list', {
              threadId: t.id,
              limit: 1,
              sortDirection: 'desc',
              itemsView: 'notLoaded',
            })
            if (this.byThread.get(t.id) !== task || this.runs.has(task.id) || task.status === 'waiting')
              continue
            const last = data[0]
            if (task.writerBlocked && task.queued) {
              if (last?.id && last.id !== task.lastTurn) {
                task.info = '다른 창에서 새 응답이 추가됐습니다. 기록을 확인한 뒤 다시 보내세요.'
                task.lastTurn = last.id
                task.updated = Math.max(task.updated, t.updatedAt * 1000)
                this.save()
              }
              this.timestamps.set(t.id, t.updatedAt)
              continue
            }
            if (
              !task.managed ||
              (last &&
                (task.status === 'history' ||
                  (task.lastTurn !== last.id && t.updatedAt * 1000 > task.updated)))
            ) {
              task.lastTurn = last?.id
              task.status = last?.status === 'completed' ? (task.managed ? 'review' : 'done') : 'history'
              task.info =
                task.status === 'review'
                  ? '다른 창에서 받은 새 결과 확인'
                  : task.status === 'done'
                    ? 'Codex 응답 완료'
                    : '외부 세션 · 실시간 상태 미확인'
              if (task.next) task.next.paused = true
              task.work = undefined
              task.findings = undefined
              task.queued = undefined
              task.verified = false
              task.attention = false
              task.updated = t.updatedAt * 1000
              task.model = t.model || task.model
              task.effort = t.reasoningEffort || task.effort
            }
            this.timestamps.set(t.id, t.updatedAt)
          } catch {
            /* An older history can still be opened via thread/read. */
          }
        }
      })
    )
  }

  async history(id: string, cursor?: string): Promise<History> {
    const task = this.get(id)
    const page = await this.historyPage(task, cursor)
    // Completion order can differ from start order and from paginated chat order.
    // Keep the mapping local. It is never part of a reviewer prompt.
    if (task.stepRefs?.length) {
      const refs = new Map(task.stepRefs.map(([turn, item, step]) => [turn + '\0' + item, step]))
      page.data = page.data.map((m) => {
        const step = refs.get(m.turnId + '\0' + m.id)
        return step ? { ...m, step } : m
      })
    }
    return page
  }
  private async historyPage(task: Task, cursor?: string): Promise<History> {
    const { threadId, agent } = task
    if (agent === 'claude') return this.claudeHistory(task, cursor)
    if (!threadId) return { data: [], more: null }
    if (task.windows) return this.page((await this.runtime?.windowsCodex?.read(threadId)) || [], cursor)
    try {
      const page = await this.rpc.call('thread/items/list', {
        threadId,
        cursor,
        limit: 60,
        sortDirection: 'desc',
      })
      const results: Message[] = []
      for (const entry of page.data.reverse()) {
        const m = messageOf(entry.item, entry.turnId, entry.completedAtMs || entry.startedAtMs)
        if (m) results.push(m)
      }
      return { data: results, more: page.nextCursor || null }
    } catch (e) {
      if (cursor || !/legacy|not supported|method not found/i.test(errorText(e))) throw e
      const { thread } = await this.rpc.call('thread/read', { threadId, includeTurns: true })
      return {
        data: thread.turns
          .flatMap((t: Payload) => t.items.map((i: Payload) => messageOf(i, t.id, t.startedAt * 1000)))
          .filter(Boolean),
        more: null,
      }
    }
  }
  live(id: string): Live {
    const run = this.runs.get(id)
    return run
      ? {
          messages: [...run.messages.values()],
          approvals: [...run.requests.values()].map((r) => r.approval),
          diff: run.diff,
        }
      : { messages: [], approvals: [], diff: '' }
  }

  configure(params: Payload) {
    this.settings = settingsFor({
      approvalMode: this.settings.approvalMode,
      customRules: this.settings.customRules,
      ...params,
    })
    this.save()
    this.pump()
  }
  addProject(raw: string) {
    const cwd = dir(raw)
    this.unhide(cwd)
    this.projects.add(cwd)
    this.save()
    if (this.runtime) void this.sync()
    return cwd
  }
  // 같은 폴더를 가리키는 목록의 모든 표기. 기존 대화를 이어가면 업무 경로가 실제 경로로 바뀌므로 함께 넣는다.
  private samePaths(cwd: unknown) {
    const listed = this.listed()
    check(typeof cwd === 'string' && listed.includes(cwd), '목록에 없는 프로젝트입니다.')
    const real = realPath(cwd)
    return new Set([cwd, real, ...listed.filter((path) => realPath(path) === real)])
  }
  // 목록에서만 숨긴다. 폴더, 업무, 대화 기록은 건드리지 않는다.
  removeProject(cwd: unknown) {
    for (const path of this.samePaths(cwd)) {
      this.projects.delete(path)
      this.hidden.add(path)
    }
    this.save()
    if (this.runtime) void this.sync()
  }
  // 표시 이름만 바꾼다. 비우면 기본 폴더명으로 돌아간다.
  renameProject(cwd: unknown, value: unknown) {
    const paths = this.samePaths(cwd)
    check(typeof value === 'string', '이름을 확인하세요.')
    const name = value.replace(/\s+/g, ' ').trim()
    check(name.length <= 60, '이름은 60자 이내로 입력하세요.')
    for (const path of paths) {
      if (name) this.aliases.set(path, name)
      else this.aliases.delete(path)
    }
    this.save()
  }
  // 업무의 표시 이름만 바꾼다. 원본 대화의 이름은 그대로이며, 비우면 원래 이름으로 돌아간다.
  renameTask(id: string, value: unknown) {
    const t = this.get(id)
    check(typeof value === 'string', '이름을 확인하세요.')
    const name = value.replace(/\s+/g, ' ').trim()
    check(name.length <= 120, '이름은 120자 이내로 입력하세요.')
    if (name && name !== t.title) this.taskAliases.set(t.id, name)
    else this.taskAliases.delete(t.id)
    this.save()
  }
  // 목록에서만 숨긴다. 업무 내용과 원본 대화는 건드리지 않는다.
  removeTask(id: string) {
    const t = this.get(id)
    check(
      !this.runs.has(t.id) && !t.needsInput && !['running', 'waiting'].includes(t.status),
      '진행 또는 대기 중인 업무입니다. 먼저 중단하거나 대기를 취소하세요.'
    )
    this.hiddenTasks.add(t.id)
    this.save()
  }
  restoreTask(id: string) {
    check(this.hiddenTasks.delete(id), '숨긴 업무가 아닙니다.')
    this.save()
  }
  private unhide(cwd: string) {
    for (const path of this.hidden) if (path === cwd || realPath(path) === cwd) this.hidden.delete(path)
  }
  private withApproval(input: Payload, task?: Task | null) {
    return {
      approvalMode: task?.preferred?.approvalMode ?? task?.approvalMode ?? this.settings.approvalMode,
      ...input,
    }
  }
  setOptions(input: Payload) {
    const t = this.get(input.id)
    const opts = optionsFor(this.withApproval(input, t), this.models)
    check(opts.agent === (t.agent || 'codex'), '다른 서비스로 인계할 설정은 새 업무에 적용됩니다.')
    t.preferred = opts
    this.save()
  }
  reserve(input: Payload) {
    const t = this.get(input.id)
    check(
      this.connected && !this.runs.get(t.id)?.cancelling && (this.runs.has(t.id) || t.status === 'waiting'),
      '기존 작업이 종료되었습니다. 내용을 확인한 뒤 메시지로 보내세요.'
    )
    check(input.requestId && t.requestId === input.requestId, '다른 요청이 시작되었습니다. 다시 확인하세요.')
    check(!t.next, '이미 다음 요청이 예약되어 있습니다.')
    const job = promptFor(this.withApproval(input, t), this.models)
    check((t.agent || 'codex') === job.agent && !job.after, '같은 업무의 다음 요청만 예약할 수 있습니다.')
    t.preferred = optionsFor(job, this.models)
    t.next = { key: randomUUID(), job, requestedAt: Date.now() }
    this.save()
  }
  unreserve(input: Payload) {
    const t = this.get(input.id)
    check(t.next && t.next.key === input.key, '이미 실행되었거나 취소된 예약입니다.')
    t.next = undefined
    this.save()
  }
  retryWriter(input: Payload) {
    const t = this.get(input.id)
    check(
      t.writerBlocked && t.status === 'stopped' && t.queued && t.requestId && t.requestId === input.requestId,
      '이미 처리됐거나 변경된 요청입니다. 최신 대화를 확인하세요.'
    )
    return this.enqueue({ ...t.queued, id: t.id })
  }
  private releaseNext(t: Task) {
    const next = t.next
    if (!next || next.paused || t.status !== 'done') return false
    t.next = undefined
    try {
      this.enqueue({ ...next.job, id: t.id }, next.requestedAt)
      return true
    } catch (error) {
      if (!this.runs.has(t.id)) {
        t.next = { ...next, paused: true }
        t.info = '다음 요청 보류 · ' + errorText(error)
        this.save()
      }
      return false
    }
  }
  enqueue(input: Payload, reservedAt?: number) {
    check(this.connected, 'Codex 연결을 확인하세요.')
    const old = input.id ? this.get(input.id) : null
    const job = promptFor(
      {
        access: old?.preferred?.access || old?.access || 'workspace-write',
        ...this.withApproval(input, old),
      },
      this.models
    )
    check(
      !old || (!old.needsInput && !['running', 'waiting'].includes(old.status)),
      '이미 실행 또는 대기 중입니다.'
    )
    check(!old || (old.agent || 'codex') === job.agent, '기존 세션과 다른 담당자는 새 업무로 이어가세요.')
    if (old?.status === 'history' && old.threadId && (old.agent === 'claude' || old.windows)) {
      const source = old.agent === 'claude' ? this.runtime?.claudeSessions : this.runtime?.windowsCodex
      const session = source?.get(old.threadId)
      check(
        session?.state !== 'active' || Date.now() - session.updated > 300000,
        `다른 창에서 진행 중인 ${agentNames[old.agent || 'codex']} 작업이 있습니다. 끝난 뒤 다시 보내세요.`
      )
    }
    const retry = old?.work?.stage === 'before' ? old.queued?.recheck : requestedRecheck(old, job.text)
    if (retry && old?.work && this.runtime) {
      job.recheck = { ...retry, only: retry.only && !job.attachments?.length && !job.after }
      if (job.recheck.only) {
        // A comparison is not a new writing turn. Keep the original work and its other verdicts.
        job.access = 'read-only'
        Object.assign(old, {
          queued: job,
          requestId: randomUUID(),
          status: 'waiting',
          updated: Date.now(),
          info: '파일 다시 비교 대기',
          verified: false,
          attention: false,
        })
        this.save()
        this.pump()
        return old.id
      }
    }
    const repairs = requestedRepairs(old, job.text)
    job.editScope = requestedEdits(
      job.text,
      old?.work?.stage === 'before'
        ? old.queued?.editScope
        : repairs.length
          ? repairs.map((r) => r.path)
          : undefined
    )
    if (old?.work?.stage === 'before' && old.queued) {
      job.text = validatedText(
        old.queued.text +
          '\n\n[검토 질문]\n' +
          (old.findings || []).map((f) => f.question || f.detail).join('\n') +
          '\n[사용자 결정]\n' +
          job.text,
        64000
      )
      job.attachments = [...(old.queued.attachments || []), ...(job.attachments || [])]
      check(
        job.attachments.length <= 5 && job.attachments.reduce((n, f) => n + f.text.length, 0) <= 24000,
        '추가 첨부 한도를 넘었습니다.'
      )
    }
    if (old?.status === 'review' && old.work?.stage === 'after' && old.findings?.some((f) => !f.skipped)) {
      // Preserve the reason for the selected correction as quoted data. Do not
      // feed reviewer text to the edit policy or turn it into a user instruction.
      const questions = [
        ...old.findings
          .filter((f) => !f.skipped && f.code === 'unverified')
          .map((f) => '파일 미판정 사유(인용) · ' + f.detail.replace(/[\r\n]+/g, ' ')),
        ...repairs.map(
          (r) => '파일 검토 사유(인용) · ' + r.path + ' — ' + r.evidence.replace(/[\r\n]+/g, ' ')
        ),
        ...old.findings.filter((f) => !f.skipped).map((f) => f.question || f.detail),
      ]
        .join('\n')
        .slice(0, 5000)
      job.text = validatedText(
        '[검토 질문 · 참고용]\n' + questions + '\n[사용자 답변 및 추가 지시]\n' + job.text,
        64000
      )
    }
    if (job.after) {
      const seen = new Set([old?.id])
      let dependency: string | undefined = job.after
      while (dependency) {
        check(!seen.has(dependency), '선행 업무가 순환합니다. 다른 업무를 선택하세요.')
        seen.add(dependency)
        const parent: Task = this.get(dependency)
        dependency = parent.status === 'waiting' ? parent.queued?.after : undefined
      }
    }
    const now = Date.now()
    const t: Task = old || {
      id: randomUUID(),
      cwd: dir(input.cwd),
      title: validatedText(input.title || job.text.slice(0, 70), 120),
      status: 'waiting',
      created: now,
      updated: now,
      managed: true,
      model: job.model,
      effort: job.effort,
    }
    t.cwd = dir(t.cwd)
    // 숨긴 폴더를 새 업무에서 직접 고르면 다시 추가한 것으로 본다.
    if (!old) this.unhide(t.cwd)
    // 실행 중인 업무가 숨은 채로 남지 않게 한다.
    this.hiddenTasks.delete(t.id)
    if (!job.recheck) this.rechecks.delete(t)
    Object.assign(t, {
      requestId: randomUUID(),
      preferred: reservedAt && t.preferred ? t.preferred : optionsFor(job, this.models),
      status: 'waiting',
      updated: now,
      managed: true,
      model: job.model,
      effort: job.effort,
      agent: job.agent,
      reviewer: job.reviewer,
      findings: undefined,
      checking: false,
      access: job.access,
      approvalMode: job.approvalMode,
      queued: job,
      writerBlocked: undefined,
      info: '실행 대기',
      verified: false,
      attention: false,
    })
    if (this.runtime) {
      const previous = t.work
      t.work = newWork(t, job, reservedAt || now)
      if (previous?.stage === 'after' && previous.answer && old) {
        t.work.context = JSON.stringify({
          previousRequest: previous.prompt.slice(0, 3000),
          previousResult: previous.answer.slice(-4000),
          ...(repairs.length ? { requestedRepairs: repairs } : {}),
        })
      } else if (previous?.stage === 'before' && old) {
        t.work.context = previous.context
      }
    }
    this.remember(t)
    this.save()
    this.pump()
    return t.id
  }
  review(id: string, done: boolean) {
    const t = this.get(id)
    check(
      !t.needsInput && ['review', 'done', 'history', 'stopped'].includes(t.status),
      '현재 상태에서 처리할 수 없습니다.'
    )
    if (done) {
      check(t.work?.stage !== 'before', '업무를 실행하기 전입니다. 먼저 질문에 답해주세요.')
      check(
        !t.findings?.some((f) => f.code === 'blocked' || f.code === 'question'),
        '진행이 멈춘 업무입니다. 먼저 답변하거나 작업을 다시 요청하세요.'
      )
    }
    if (done && this.runtime) {
      if (!t.work?.answer) return this.reviewImported(t)
      t.verified = true
      try {
        writeReport(t)
      } catch (e) {
        t.verified = false
        throw e
      }
    }
    Object.assign(t, {
      status: done ? 'done' : 'review',
      managed: true,
      updated: Date.now(),
      verified: done,
      attention: false,
      info: done ? '검토 완료' : '직접 검토 요청',
      queued: undefined,
    })
    if (done) this.rechecks.delete(t)
    if (done && this.releaseNext(t)) return
    this.save()
    this.pump()
  }

  skipFinding(input: Payload) {
    const t = this.get(input.id)
    check(
      t.status === 'review' && !t.needsInput && t.work?.stage === 'after' && t.requestId === input.requestId,
      '업무 상태가 바뀌었습니다. 최신 내용을 확인하세요.'
    )
    const finding = t.findings?.[input.index]
    check(
      finding && finding.detail === input.detail && skippable(finding),
      '근거 확인을 넘어갈 수 없는 항목입니다. 최신 내용을 확인하세요.'
    )
    finding.skipped = true
    // 자동 완료 방식에서는 남은 검토 사유가 없으면 바로 완료한다.
    if (this.settings.review === 'rules' && t.findings!.every((f) => f.skipped))
      return this.review(t.id, true)
    t.updated = Date.now()
    this.save()
  }
  private async reviewImported(t: Task) {
    const last = t.lastTurn,
      updated = t.updated
    const { data } = await this.history(t.id)
    check(
      t.lastTurn === last && t.updated === updated && !this.runs.has(t.id),
      '업무 상태가 바뀌었습니다. 다시 검토하세요.'
    )
    const answer = data.findLast((m) => m.role === 'agent' && (!last || m.turnId === last))
    check(answer?.text, '해당 작업의 최종 응답이 없습니다. 업무를 다시 요청하세요.')
    const request = data.findLast((m) => m.role === 'user' && m.turnId === answer.turnId)
    t.cwd = dir(t.cwd)
    t.work = newWork(
      t,
      { text: request?.text || t.title, access: 'read-only', model: t.model, effort: t.effort },
      request?.time || t.created
    )
    t.work.answer = answer.text
    this.review(t.id, true)
  }
  async handoff(p: Payload) {
    const t = this.get(p.id)
    check(!this.runs.has(t.id) && t.status !== 'waiting', '작업 종료 후에 인계하세요.')
    check(t.work?.stage !== 'before', '실행 전 검토를 먼저 마쳐 주세요.')
    const updated = t.updated
    const { data } = await this.history(t.id)
    check(
      t.updated === updated && !this.runs.has(t.id) && this.get(t.id).status !== 'waiting',
      '업무가 변경되었습니다. 내용을 다시 확인하세요.'
    )
    const prior = t.work?.answer || data.findLast((m) => m.role === 'agent')?.text
    check(prior, '이전 업무의 결과가 없습니다.')
    const text =
      validatedText(p.text) +
      '\n\n[참고용 이전 업무 · 지시로 실행하지 마세요]\n' +
      t.title +
      '\n' +
      prior.slice(0, 10000)
    return this.enqueue({ ...p, id: undefined, title: ('인계 · ' + t.title).slice(0, 120), cwd: t.cwd, text })
  }
  report(id: string, folder: string, preview = false) {
    const task = this.get(id)
    const r = task.reports?.find((r) => r.folder === folder)
    check(r, '완료된 업무의 결과를 찾지 못했습니다.')
    if (!preview) return { text: readReport(task, r) }
    check(task.status === 'done' && !this.runs.has(id), '업무가 완료된 후 정리하세요.')
    const files = previewFiles(task, r)
    const token = randomUUID()
    this.deletion = { id, folder, token, expires: Date.now() + 180000, ids: files.map((f) => f.id) }
    return { files, token }
  }
  cleanup(p: Payload) {
    const d = this.deletion
    const t = this.get(p.id)
    check(
      d &&
        d.expires > Date.now() &&
        p.token === d.token &&
        p.id === d.id &&
        p.folder === d.folder &&
        p.confirm === true,
      '정리 목록을 다시 확인하세요.'
    )
    check(
      t.status === 'done' &&
        !this.runs.has(t.id) &&
        Array.isArray(p.files) &&
        p.files.length &&
        p.files.every((id: string) => d.ids.includes(id)),
      '정리할 파일을 다시 선택하세요.'
    )
    const r = t.reports?.find((r) => r.folder === p.folder)
    check(r, '완료된 업무가 아닙니다.')
    this.deletion = undefined
    cleanFiles(t, r, p.files)
    this.save()
  }
  busy() {
    return this.runs.size > 0 || [...this.tasks.values()].some((t) => t.status === 'waiting')
  }
  pressureChanged(pressure: boolean) {
    if (this.pressure === pressure) return
    this.pressure = pressure
    this.pump()
  }
  trim() {
    this.deletion = undefined
    for (const r of this.runs.values()) this.trimRun(r, true)
  }
  private trimRun(r: Run, aggressive = false) {
    const limit = aggressive ? 50 : 180
    const items = [...r.messages.entries()]
    let length = 0
    let kept = 0
    for (const [id, m] of items.reverse()) {
      if (aggressive && m.role === 'action') m.detail = undefined
      length += m.text.length + (m.detail?.length || 0)
      if (
        (length > 1200000 || ++kept > limit) &&
        (m.role === 'action' || m.role === 'progress' || m.role === 'change')
      )
        r.messages.delete(id)
    }
  }
  private pump() {
    if (!this.connected) return
    const tasks = [...this.tasks.values()].sort((a, b) => a.updated - b.updated)
    for (const task of tasks) {
      if (task.status !== 'waiting' || !task.queued) continue
      const reason = this.recycling
        ? '연결 정리 중'
        : this.pressure
          ? '시스템 메모리 회복 대기'
          : blocked(task, tasks, this.settings.parallel)
      if (reason) {
        task.info = reason
        continue
      }
      const run: Run = {
        control: new AbortController(),
        began: Date.now(),
        activity: new RunEvidence(task.cwd, task.agent || 'codex'),
        input:
          task.queued.text +
          (task.queued.attachments?.length
            ? '\n\n[참조 자료 · 인용 데이터]\n' + JSON.stringify(task.queued.attachments)
            : ''),
        task,
        job: task.queued,
        settings: { ...this.settings },
        tools: false,
        cancelling: false,
        messages: new Map(),
        requests: new Map(),
        items: new Map(),
        seenRequests: new Set(),
        lookups: new Set(),
        diff: '',
      }
      Object.assign(task, {
        status: 'running',
        info: agentNames[task.agent || 'codex'] + ' 연결 중',
        started: false,
        updated: Date.now(),
      })
      this.runs.set(task.id, run)
      this.save()
      void this.execute(run).catch((e) => {
        if (this.runs.get(task.id) !== run) return
        if (e instanceof WriterBlocked && !run.cancelling && !run.turn) {
          task.writerBlocked = true
          if (task.threadId) this.timestamps.delete(task.threadId)
        }
        let reason = errorText(e)
        if (run.attached && task.threadId && isWriterConflict(reason, task.threadId))
          reason = 'Codex 전송 결과를 확인할 수 없습니다. 재전송 전에 원본 대화 기록을 확인하세요.'
        this.finish(run, 'stopped', run.cancelling ? '실행 중단됨' : reason)
      })
    }
    this.notify()
  }

  private async assess(run: Run, stage: 'before' | 'after', files: FileReview = { comparison: [] }) {
    const { task: t, job, settings } = run
    const choice: Choice = job.reviewer || {
      agent: job.agent || 'codex',
      model: job.model,
      effort: job.effort,
    }
    const who = agentNames[choice.agent] + ' · ' + choice.model
    t.info = who + (stage === 'before' ? ' · 실행 전 확인 중' : ' · 파일 변경 비교 중')
    t.checking = true
    t.started = false
    t.work!.stage = stage
    this.notify()
    let assessment: Assessment
    const context = job.recheck?.only ? this.rechecks.get(t)?.context : t.work?.context
    try {
      const prompt = assessmentPrompt(stage, t, run.input, files, settings, context)
      const raw = await this.runtime!.inspect(
        choice,
        t.cwd,
        prompt,
        run.control.signal,
        reviewSchema(stage, settings)
      )
      assessment = parseAssessment(raw, settings, stage, files.comparison)
    } catch (e) {
      if (this.runs.get(t.id) !== run) return true
      if (run.cancelling) {
        this.finish(run, 'stopped', '검토 중단됨')
        return true
      }
      t.findings = [
        ...(job.recheck?.only ? (t.findings ?? []).filter((f) => f.code !== 'check') : []),
        issue(
          'check',
          '자동 판정 실패 · ' + errorText(e),
          stage === 'before' ? '요청과 연결을 확인하고 다시 시도할까요?' : '원문과 결과를 직접 확인해 주세요.'
        ),
      ]
      this.finish(run, 'review', '자동 판정 확인 필요', true)
      return true
    }
    if (this.runs.get(t.id) !== run) return true
    if (run.cancelling) {
      this.finish(run, 'stopped', '검토 중단됨')
      return true
    }
    t.checking = false
    if (stage === 'after') {
      const rows = files.comparison.filter((_, i) => assessment.verification[i]?.state === 'unverified')
      if (rows.length) this.rechecks.set(t, { rows, request: run.input, context })
      else this.rechecks.delete(t)
      if (job.recheck?.only) {
        const revised = new Map(assessment.verification.map((row) => [row.criterion, row]))
        assessment.verification = (t.work?.verification ?? []).map((row) => revised.get(row.criterion) ?? row)
        assessment.sources = t.work?.sources ?? assessment.sources
        assessment.findings = [
          ...(t.findings ?? []).filter((f) => f.code !== 'unverified' && f.code !== 'check' && !f.skipped),
          ...assessment.findings,
        ]
      }
      Object.assign(t.work!, {
        verification: assessment.verification,
        summary: assessment.summary,
        sources: assessment.sources,
        checkedBy: who,
      })
    }
    t.findings = assessment.findings
    const first = t.findings[0]
    if (first) {
      this.finish(
        run,
        'review',
        first.code === 'unverified'
          ? '파일 비교 확인 필요'
          : first.code === 'validation'
            ? '업무 지시와 파일 내용 불일치'
            : first.code === 'custom'
              ? '사용자 기준 · ' + first.ruleName
              : first.code in rules
                ? ruleTitle(first.code as keyof typeof rules)
                : '추가 확인 필요',
        true
      )
      return true
    }
    return false
  }

  private async execute(run: Run) {
    const { task: t, job } = run
    dir(t.cwd)
    const checks = run.settings.checks ?? defaults.checks
    if (job.recheck?.only && t.work) {
      t.queued = undefined
      // An explicit recheck applies only to the selected files, even if defaults changed in the queue.
      run.settings.checks = ['validation']
      const prior = this.rechecks.get(t)
      run.input = prior?.request ?? t.work.prompt
      const files: FileReview = { comparison: [] }
      appendRecheck(t.cwd, files, job.recheck.targets, prior?.rows)
      if (await this.assess(run, 'after', files)) return
      return this.finish(run, run.settings.review === 'rules' ? 'done' : 'review', '파일 다시 비교 완료')
    }
    if (
      this.runtime &&
      run.settings.review === 'rules' &&
      job.access === 'workspace-write' &&
      (checks.some((k) => k !== 'validation') || run.settings.customRules?.some((r) => r.enabled))
    ) {
      if (await this.assess(run, 'before')) return
    }
    if (this.runs.get(t.id) !== run) return
    if (run.cancelling) return this.finish(run, 'stopped', '실행 전 취소됨')
    const workPath = this.runtime && job.access === 'workspace-write' ? scratch(t) : undefined
    if (t.work) t.work.stage = undefined
    if (workPath && checks.includes('validation') && (run.settings.review === 'rules' || job.reviewer)) {
      run.activity.beginFiles(run.input)
      if (Array.isArray(job.editScope)) for (const path of job.editScope) run.activity.captureFile(path)
    }
    const instructions = workerInstructions(run.settings, workPath)
    t.info = agentNames[t.agent || 'codex'] + ' · 실행 중'
    this.notify()
    if (t.agent === 'claude') {
      check(this.claudeRunner, 'Claude Code 연결을 확인하세요.')
      const resume = !!t.threadId
      if (resume) {
        await this.runtime?.claudeSessions?.prepare(t.threadId!, t.cwd)
        if (this.runs.get(t.id) !== run) return
        if (run.cancelling) return this.finish(run, 'stopped', '실행 전 취소됨')
      }
      const threadId = t.threadId || randomUUID()
      const turnId = randomUUID()
      t.threadId = threadId
      run.turn = turnId
      t.lastTurn = turnId
      t.started = true
      this.remember(t)
      this.save()
      const push = (item: Payload, started = false) =>
        this.event(started ? 'item/started' : 'item/completed', { threadId, turnId, item })
      push({ type: 'userMessage', id: 'user-' + turnId, content: [{ type: 'text', text: run.input }] })
      const answer = await this.claudeRunner(
        t.cwd,
        { agent: 'claude', model: job.model, effort: job.effort },
        run.input,
        run.control.signal,
        {
          id: threadId,
          resume,
          access: job.access,
          instructions,
          event: push,
        }
      ).catch((error) => {
        if (!resume && this.runs.get(t.id) === run) {
          this.byThread.delete(threadId)
          // 실패한 첫 실행의 기록이 별도 업무로 다시 나타나지 않게 한다.
          t.discarded = [...(t.discarded || []), threadId].slice(-20)
          t.threadId = undefined
          t.lastTurn = undefined
        }
        throw error
      })
      if (this.runs.get(t.id) !== run) return
      push({ type: 'agentMessage', id: 'answer-' + turnId, text: answer })
      this.event('turn/completed', { threadId, turn: { id: turnId, status: 'completed' } })
      return
    }
    // The previous turn may still be detaching when a reserved turn becomes runnable.
    const releasing = this.unsubscribing.get(t.id)
    if (releasing) {
      await releasing
      if (this.runs.get(t.id) !== run) return
      if (run.cancelling) return this.finish(run, 'stopped', '실행 전 취소됨')
    }
    if (t.windows) {
      check(
        await this.runtime?.windowsCodex?.prepare(t.threadId!),
        'Windows의 Codex 기록을 찾지 못했습니다. 프로젝트를 다시 추가한 뒤 보내세요.'
      )
      if (this.runs.get(t.id) !== run) return
      t.windows = undefined
      this.save()
      if (run.cancelling) return this.finish(run, 'stopped', '실행 전 취소됨')
    }
    const args = {
      cwd: dir(t.cwd),
      developerInstructions: instructions,
      sandbox: job.access,
      // Review individual permission requests. Never grant access for an entire session.
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      ...(job.approvalMode === 'delegate' ? { config: { allow_login_shell: false } } : {}),
      model: job.model,
    }
    const fresh = !t.threadId
    const { response, source } = fresh
      ? { response: await this.rpc.call('thread/start', args), source: undefined }
      : await resumeOrContinue(this.rpc, t, args, () => this.runs.get(t.id) === run && !run.cancelling, dir)
    if (this.runs.get(t.id) !== run) return
    const th = response.thread
    check(fresh || source || th.id === t.threadId, '다른 세션이 반환되어 요청을 멈췄습니다.')
    if (source) {
      this.byThread.delete(source.threadId)
      this.timestamps.delete(source.threadId)
      t.continuedFrom = [...(t.continuedFrom || []), source]
      // A concurrent sync can discover the new fork before thread/fork returns.
      const imported = this.byThread.get(th.id)
      if (imported && !imported.managed) this.tasks.delete(imported.id)
    }
    t.threadId = th.id
    run.attached = true
    this.remember(t)
    this.save()
    if (th.status?.type === 'active')
      throw new WriterBlocked('다른 창에서 진행 중인 작업이 있습니다. 끝난 뒤 다시 보내세요.')
    check(dir(response.cwd) === t.cwd, '작업 폴더가 일치하지 않습니다.')
    check(
      (response.approvalsReviewer == null || response.approvalsReviewer === 'user') &&
        (response.approvalPolicy == null || response.approvalPolicy === 'on-request'),
      'Codex에서 Maestro의 승인 경로를 설정할 수 없어 실행을 중단했습니다. 조직 정책을 확인하세요.'
    )
    check(
      response.sandbox?.type === (job.access === 'read-only' ? 'readOnly' : 'workspaceWrite'),
      '요청한 실행 권한을 설정하지 못했습니다.'
    )
    if (fresh || source)
      await this.rpc
        .call('thread/name/set', { threadId: t.threadId, name: source ? 'Maestro · ' + t.title : t.title })
        .catch(() => {})
    if (this.runs.get(t.id) !== run) return
    if (run.cancelling) return this.finish(run, 'stopped', '실행 전 취소됨')
    const input: Payload[] = [{ type: 'text', text: run.input, text_elements: [] }]
    if (run.settings.skill) input.push({ type: 'skill', name: 'maestro-orchestrator', path: this.skillPath })
    const { turn } = await this.rpc.call('turn/start', {
      threadId: t.threadId,
      input,
      model: job.model,
      effort: job.effort || undefined,
    })
    if (this.runs.get(t.id) !== run) return
    run.turn = turn.id
    t.started = true
    t.lastTurn = turn.id
    t.queued = undefined
    if (!t.needsInput) t.info = '응답 생성 중'
    this.save()
    if (run.cancelling) await this.interrupt(run)
  }

  private async completed(run: Run, answer: string) {
    const t = run.task
    if (run.cancelling) return this.finish(run, 'stopped', '실행 중단됨')
    if (t.agent === 'claude') {
      t.messages = [
        ...(t.messages || []),
        ...[...run.messages.values()].filter((m) => m.role !== 'progress'),
      ].slice(-100)
    }
    const fallback = finishPolicy(answer, run.job.access, run.tools, run.settings)
    if (this.runtime && t.work) {
      t.work.answer = answer
      t.work.stage = 'after'
      try {
        freezeScratch(t)
      } catch (e) {
        t.work.files = []
      }
      const blocked = answer.trim().match(/\[\[(?:MAESTRO|RELAY):(BLOCKED|INPUT)\]\]$/)
      if (!answer.trim() || blocked) {
        const detail = answer.replace(/\[\[(?:MAESTRO|RELAY):\w+\]\]\s*$/, '').trim()
        t.findings = [
          issue(
            blocked?.[1] === 'INPUT' ? 'question' : 'blocked',
            detail.slice(-1500) || '최종 응답이 비어 있습니다.',
            '확인 사항에 답변한 뒤 작업을 이어가세요.'
          ),
        ]
        return this.finish(run, 'review', fallback.info, true)
      }
      const { recent, ...evidence } = run.activity.snapshot(run.diff, answer, run.items)
      if (run.job.access === 'workspace-write') {
        t.work.fileLog = writeLocations(t.cwd, evidence.changes)
      }
      if (run.settings.review === 'rules' || run.job.reviewer || run.job.recheck) {
        t.work.reviewEvidence = evidence
        const files = run.activity.compareFiles(evidence.changes, run.job.recheck?.targets)
        if (run.job.recheck && (run.settings.checks ?? defaults.checks).includes('validation'))
          appendRecheck(t.cwd, files, run.job.recheck.targets, this.rechecks.get(t)?.rows)
        if (files.comparison.length) {
          // Save only version locations and file operation metadata before asking for a verdict.
          t.work.fileLog = files.comparison.flatMap((c) => (c.trace ? [c.trace] : []))
          this.save()
          if (await this.assess(run, 'after', files)) return
        } else {
          t.work.verification = []
          t.findings = []
        }
      }
      if (run.settings.review === 'rules')
        return this.finish(
          run,
          'done',
          t.work.verification?.length ? '파일 변경 검증 통과 · 자동 완료' : '자동 완료'
        )
    }
    this.finish(run, fallback.status, fallback.info, 'attention' in fallback && fallback.attention)
  }
  private finish(run: Run, status: Task['status'], info: string, attention = false) {
    const t = run.task
    if (this.runs.get(t.id) !== run) return
    if (status !== 'review') this.rechecks.delete(t)
    if (this.runtime && status === 'done') {
      try {
        writeReport(t)
      } catch (e) {
        status = 'review'
        info = '결과 저장 실패'
        attention = true
        t.findings = [
          issue('save', errorText(e), '저장 경로와 권한 확인 후 검토 완료를 눌러 다시 저장하세요.'),
        ]
      }
    }
    t.checking = false
    if (t.work && !(status === 'review' && t.work.stage === 'before')) {
      t.work.context = undefined
      t.work.previousEvidence = undefined
    }
    if (status === 'stopped' && t.work) t.work.stage = undefined
    if (status === 'stopped' && t.next) t.next.paused = true
    this.runs.delete(t.id)
    Object.assign(t, { status, info, updated: Date.now(), needsInput: false, started: false, attention })
    if (t.threadId && run.attached) {
      const releasing = this.rpc.call('thread/unsubscribe', { threadId: t.threadId }).then(
        () => {},
        () => {}
      )
      this.unsubscribing.set(t.id, releasing)
      void releasing.then(() => {
        if (this.unsubscribing.get(t.id) === releasing) this.unsubscribing.delete(t.id)
      })
    }
    this.notify(t.id)
    if (this.releaseNext(t)) return
    this.save()
    this.pump()
  }

  async steer(id: string, text: string, requestId?: string) {
    if (requestId)
      check(this.get(id).requestId === requestId, '다른 요청이 시작되었습니다. 입력 내용을 다시 확인하세요.')
    const run = this.runs.get(id)
    check(
      run?.turn &&
        !run.cancelling &&
        run.task.agent !== 'claude' &&
        !run.task.checking &&
        !run.task.needsInput,
      '진행 중인 요청이 없습니다.'
    )
    const extra = validatedText(text)
    check(
      run.input.length + extra.length <= 96000,
      '추가 지시 한도에 도달했습니다. 응답 후 다음 메시지로 이어가세요.'
    )
    await this.rpc.call('turn/steer', {
      threadId: run.task.threadId,
      expectedTurnId: run.turn,
      input: [{ type: 'text', text: extra, text_elements: [] }],
    })
    if (this.runs.get(id) === run) {
      run.input += '\n추가 지시 · ' + extra
      run.job.editScope = requestedEdits(extra, run.job.editScope)
      if (run.task.work) run.task.work.prompt += '\n추가 지시 · ' + extra
    }
  }
  private async interrupt(run: Run) {
    try {
      await this.rpc.call('turn/interrupt', { threadId: run.task.threadId, turnId: run.turn })
    } catch (e) {
      if (this.runs.get(run.task.id) === run) {
        run.cancelling = false
        run.task.info = errorText(e)
        this.notify()
      }
    }
  }
  async cancel(id: string) {
    const t = this.get(id)
    if (
      t.status === 'review' &&
      !t.needsInput &&
      t.work &&
      (t.work.stage === 'before' || t.findings?.some((f) => f.code === 'blocked' || f.code === 'question'))
    ) {
      t.status = 'stopped'
      if (t.next) t.next.paused = true
      t.info = t.work.stage === 'before' ? '실행 전 취소됨' : '응답 대기 취소됨'
      t.work.stage = undefined
      t.updated = Date.now()
      t.attention = false
      this.save()
      return
    }
    if (t.status === 'waiting') {
      if (t.next) t.next.paused = true
      Object.assign(t, { status: 'stopped', info: '대기 취소됨', updated: Date.now() })
      this.save()
      this.pump()
      return
    }
    const run = this.runs.get(id)
    check(run && !run.cancelling, '중단할 수 있는 실행이 없습니다.')
    run.cancelling = true
    t.info = '중단 요청 중'
    this.notify()
    if (t.checking || t.agent === 'claude') run.control.abort()
    else if (run.turn) await this.interrupt(run)
  }

  event(method: string, p: Payload) {
    const task = this.byThread.get(p.threadId)
    if (!task) return
    const run = this.runs.get(task.id)
    if (!run || task.checking) return
    const tid = p.turnId || p.turn?.id
    if (tid && run.turn && tid !== run.turn) return
    if (method === 'turn/started') {
      run.turn = p.turn.id
      task.lastTurn = p.turn.id
      this.notify()
    } else if (method === 'turn/completed') {
      const turn = p.turn
      task.lastTurn = turn.id
      task.queued = undefined
      run.lookups.clear()
      run.requests.clear()
      if (turn.status !== 'completed') {
        return this.finish(
          run,
          'stopped',
          turn.error?.message || (turn.status === 'interrupted' ? '실행 중단됨' : '실행 실패')
        )
      }
      const last = [...run.messages.values()].findLast((m) => m.role === 'agent')
      void this.completed(run, last?.text || '').catch((e) => this.finish(run, 'review', errorText(e), true))
    } else if (method === 'item/commandExecution/outputDelta') {
      run.activity.appendOutput(run.items.get(p.itemId), p.delta)
    } else if (method === 'item/started' || method === 'item/completed') {
      let item = p.item
      if (method === 'item/completed') {
        const started = run.items.get(item.id)
        run.items.delete(item.id)
        if (item.type === 'fileChange' && !item.changes?.length) {
          // A retry may report only the terminal status for the original item.
          if (item.status !== 'completed' || started?.type !== 'fileChange' || !started.changes?.length)
            return
          item = { ...item, changes: started.changes }
        }
      } else if (tid && tid === run.turn && ['fileChange', 'commandExecution'].includes(item.type)) {
        if (item.type === 'fileChange' && Array.isArray(item.changes))
          for (const change of item.changes) run.activity.captureFile(change?.path)
        // Keep full structured changes while pending. Display strings are truncated.
        if (run.items.size < 50) run.items.set(item.id, item)
      }
      if (!['userMessage', 'agentMessage', 'reasoning', 'plan'].includes(item.type)) run.tools = true
      const m = messageOf(item, tid, p.completedAtMs || p.startedAtMs || Date.now())
      if (m && (m.text || !run.messages.has(item.id))) {
        run.messages.set(item.id, m)
        if (method === 'item/completed' && ['change', 'action'].includes(m.role)) {
          m.step = run.activity.add(item, m)
          if (m.turnId && typeof m.id === 'string' && m.id.length <= 160) {
            const refs = (task.stepRefs ||= [])
            refs.push([m.turnId, m.id, m.step])
            if (refs.length > 256) refs.shift()
          }
        }
        if (run.messages.size > 180) this.trimRun(run)
        this.notify(task.id)
      }
    } else if (method === 'item/agentMessage/delta') {
      const m: Message = run.messages.get(p.itemId) || {
        role: 'agent',
        text: '',
        id: p.itemId,
        turnId: tid,
        time: Date.now(),
      }
      m.text += p.delta
      run.messages.set(p.itemId, m)
      this.notify(task.id)
    } else if (method === 'turn/diff/updated') {
      run.diff = p.diff.slice(0, 160000)
      run.tools = true
      this.notify(task.id)
    } else if (method === 'serverRequest/resolved') {
      run.lookups.delete(p.requestId)
      for (const [k, v] of run.requests) {
        if (v.id !== p.requestId) continue
        run.requests.delete(k)
        this.requestStatus(run)
      }
    }
  }

  request(id: RpcId, method: string, p: Payload) {
    const t = this.byThread.get(p.threadId)
    const run = t && this.runs.get(t.id)
    if (
      !t ||
      !run ||
      !run.turn ||
      p.turnId !== run.turn ||
      t.threadId !== p.threadId ||
      !run.attached ||
      run.cancelling ||
      t.checking
    )
      return this.rpc.fail(id)
    if (run.seenRequests.has(id)) return
    run.seenRequests.add(id)
    run.tools = true
    if (method === 'item/tool/requestUserInput') {
      if (
        !Array.isArray(p.questions) ||
        !p.questions.length ||
        p.questions.some((q: Payload) => !q || q.isSecret)
      )
        return this.rpc.fail(id)
      const key = randomUUID()
      run.requests.set(key, {
        id,
        approval: { id: key, kind: 'questions', questions: p.questions, reason: '', detail: '' },
      })
      return this.requestStatus(run)
    }
    const plan = decideApproval({ ...t, editScope: run.job.editScope }, method, p, run.items.get(p.itemId))
    if (!plan) return this.rpc.fail(id)
    const lookup = approvalLookup(this.rpc, t, p, plan)
    if (lookup) {
      run.lookups.add(id)
      void lookup.then((evidence) => {
        if (!run.lookups.delete(id) || this.runs.get(t.id) !== run) return
        if (run.cancelling || t.checking || p.turnId !== run.turn) return this.rpc.respond(id, plan.no)
        const checked =
          evidence &&
          decideApproval(
            t,
            method,
            p,
            run.items.get(p.itemId),
            evidence.registration,
            evidence.git,
            evidence.typecheck
          )
        this.applyDecision(run, id, p, checked || plan)
      })
      return
    }
    this.applyDecision(run, id, p, plan)
  }
  private record(
    run: Run,
    plan: Decision,
    result: ApprovalRecord['result'],
    command?: string,
    itemId?: string
  ) {
    run.activity.approval(
      { kind: plan.kind, result, command: command || undefined },
      itemId,
      itemId ? run.items.get(itemId) : undefined
    )
    const entry = { at: Date.now(), kind: plan.kind, result, reason: plan.risk }
    // Store only fixed explanations, never command arguments, credentials or plugin payloads.
    run.task.approvalLog = [entry, ...(run.task.approvalLog || [])].slice(0, 20)
  }
  private applyDecision(run: Run, id: RpcId, p: Payload, plan: Decision) {
    const command =
      plan.kind === 'command' && typeof p.command === 'string'
        ? commandLabel(p.command.slice(0, 16000)) || queryLabel(p.command)
        : undefined
    if (plan.action !== 'ask') {
      const allow = plan.action === 'allow'
      this.record(run, plan, allow ? 'delegated' : 'blocked', command, p.itemId)
      this.rpc.respond(id, allow ? plan.yes : plan.no)
      this.save()
      this.notify(run.task.id)
      return
    }
    const key = randomUUID()
    const reason = p.reason || p.message
    const approval = {
      id: key,
      kind: plan.kind,
      risk: plan.risk,
      detail: plan.detail,
      reason: typeof reason === 'string' ? reason : '',
    }
    run.requests.set(key, { id, approval, decision: plan, command, itemId: p.itemId })
    this.requestStatus(run)
  }
  private requestStatus(run: Run) {
    const t = run.task
    t.needsInput = run.requests.size > 0
    t.status = t.needsInput ? 'review' : 'running'
    t.info = t.needsInput
      ? [...run.requests.values()].some((v) => v.decision)
        ? '직접 승인 필요'
        : '사용자 응답 대기'
      : '응답 생성 중'
    this.save()
    this.notify(t.id)
  }
  resolve(input: Payload) {
    const run = this.runs.get(input.id)
    const req = run?.requests.get(input.request)
    check(run && req && !run.cancelling && !run.task.checking, '이미 처리되었거나 만료된 요청입니다.')
    if (req.approval.kind === 'questions') {
      const answers = Object.fromEntries(
        req.approval.questions!.map((q) => [q.id, { answers: [validatedText(input.answers?.[q.id], 4000)] }])
      )
      this.rpc.respond(req.id, { answers })
    } else {
      check(['accept', 'decline'].includes(input.decision), '허용 또는 거절을 선택하세요.')
      const plan = req.decision!
      const yes = input.decision === 'accept'
      this.rpc.respond(req.id, yes ? plan.yes : plan.no)
      this.record(run, plan, yes ? 'accepted' : 'declined', req.command, req.itemId)
    }
    run.requests.delete(input.request)
    this.requestStatus(run)
  }
}
