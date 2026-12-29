import { readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Message } from '../src/types.ts'
import type { Payload } from './codex.ts'
import { messageOf, titleOf } from './policy.ts'
import { appended, copyOnce, missing, names } from './transcripts.ts'
import type { WindowsSide } from './wsl.ts'

export type WindowsSession = {
  id: string
  cwd: string
  title: string
  model: string
  effort: string
  created: number
  updated: number
  lastTurn?: string
  state: 'done' | 'active' | 'interrupted'
}
export type WindowsSessions = {
  list(projects: string[]): Promise<WindowsSession[]>
  get(id: string): WindowsSession | undefined
  read(id: string): Promise<Message[] | null>
  prepare(id: string): Promise<boolean>
}
type Entry = {
  path: string
  // sessions 아래의 위치. 복사할 때 같은 구조를 유지한다.
  place: string[]
  offset: number
  size: number
  modified: number
  first?: string
  skipped?: boolean
  session: WindowsSession
}

const rollout = /^rollout-.*-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/i
const parse = (line: string): Payload | undefined => {
  try {
    const record = JSON.parse(line)
    return record?.payload && typeof record.payload === 'object' ? record : undefined
  } catch {
    return
  }
}
const textOf = (content: unknown) =>
  Array.isArray(content)
    ? content
        .map((part) => (typeof part?.text === 'string' ? part.text : ''))
        .filter(Boolean)
        .join('\n')
    : ''
// 모델에 함께 보내는 환경 정보와 지침도 user로 기록된다. 사용자가 쓴 내용만 남긴다.
const typed = (text: string) => {
  const value = text.replace(/<environment_context>[\s\S]*?<\/environment_context>/g, '').trim()
  return /^(<[a-z_]+>|# AGENTS\.md instructions)/.test(value) ? '' : value
}
function requestOf({ type, payload: p }: Payload) {
  if (p.type === 'item_completed' && p.item?.type === 'UserMessage') return typed(textOf(p.item.content))
  if (p.type === 'user_message') return typed(String(p.message || ''))
  if (type === 'response_item' && p.type === 'message' && p.role === 'user') return typed(textOf(p.content))
  return ''
}
// 기록 파일의 항목을 앱 서버가 돌려주는 형식으로 맞춘다.
function itemOf(item: Payload, toLocal: (path: string) => string): Payload | null {
  switch (item.type) {
    case 'UserMessage': {
      const text = typed(textOf(item.content))
      return text ? { type: 'userMessage', id: item.id, content: [{ type: 'text', text }] } : null
    }
    case 'AgentMessage':
      return { type: 'agentMessage', id: item.id, phase: item.phase, text: textOf(item.content) }
    case 'CommandExecution':
      return {
        type: 'commandExecution',
        id: item.id,
        command: Array.isArray(item.command) ? String(item.command.at(-1) ?? '') : String(item.command || ''),
        status: item.status,
        exitCode: item.exit_code,
        aggregatedOutput: item.aggregated_output,
      }
    case 'FileChange':
      return {
        type: 'fileChange',
        id: item.id,
        status: item.status,
        changes: Object.entries<Payload>(item.changes || {}).map(([path, change]) => ({
          path: toLocal(path),
          kind: { type: change?.type, move_path: change?.move_path && toLocal(change.move_path) },
          diff: change?.unified_diff ?? change?.content ?? '',
        })),
      }
    case 'McpToolCall':
      return { type: 'mcpToolCall', id: item.id, server: item.server, tool: item.tool, status: item.status }
    default:
      return null
  }
}

export function codexMessages(text: string, toLocal = (path: string) => path): Message[] {
  // 버전에 따라 남는 기록이 다르다. 같은 내용이 겹치지 않게 작업마다 가장 자세한 기록 하나만 쓴다.
  type Turn = { id: string; items: Message[]; events: Message[]; responses: Message[]; calls: Message[] }
  const turns = new Map<string, Turn>()
  let id = 'start'
  const at = (key: string) => {
    let turn = turns.get(key)
    if (!turn) turns.set(key, (turn = { id: key, items: [], events: [], responses: [], calls: [] }))
    return turn
  }
  for (const [n, line] of text.split('\n').entries()) {
    const record = parse(line)
    if (!record) continue
    const p = record.payload
    const time = Date.parse(record.timestamp) || undefined
    if (p.type === 'task_started' || record.type === 'turn_context') id = p.turn_id || id
    const turn = at((p.type === 'item_completed' && p.turn_id) || id)
    const add = (list: Message[], item: Payload | null) => {
      const message = item && messageOf(item, turn.id, time)
      if (message?.text) list.push(message)
    }
    const key = 'line-' + n
    const request = requestOf(record)
    const user = { type: 'userMessage', id: key, content: [{ type: 'text', text: request }] }
    if (p.type === 'item_completed') add(turn.items, itemOf(p.item || {}, toLocal))
    else if (p.type === 'user_message') add(turn.events, request ? user : null)
    else if (record.type === 'event_msg' && p.type === 'agent_message')
      add(turn.events, { type: 'agentMessage', id: key, phase: p.phase, text: p.message })
    else if (record.type !== 'response_item') continue
    else if (request) add(turn.responses, user)
    else if (p.type === 'message' && p.role === 'assistant')
      add(turn.responses, { type: 'agentMessage', id: key, phase: p.phase, text: textOf(p.content) })
    else if (p.type === 'function_call' || p.type === 'custom_tool_call')
      add(turn.calls, {
        type: 'commandExecution',
        id: p.call_id || key,
        command: [p.name, p.arguments || p.input].filter((v) => typeof v === 'string' && v).join(' · '),
        status: '요청됨',
      })
  }
  return [...turns.values()].flatMap(({ items, events, responses, calls }) =>
    items.length
      ? items
      : [...(events.length ? events : responses), ...calls].sort((a, b) => (a.time || 0) - (b.time || 0))
  )
}

// WSL에서 실행할 때 Windows의 Codex 기록을 읽는다. 원본 파일은 고치거나 지우지 않는다.
export class WindowsCodexHistory implements WindowsSessions {
  private windows: WindowsSide
  private root: string
  private entries = new Map<string, Entry>()
  private titles = new Map<string, string>()
  private titled = ''
  constructor(windows: WindowsSide, home = process.env.CODEX_HOME || join(homedir(), '.codex')) {
    this.windows = windows
    this.root = join(home, 'sessions')
  }
  private toLocal = (path: string) => this.windows.toLocal(path)
  private wanted = new Set<string>()
  private visible(entry: Entry) {
    return !entry.skipped && !!entry.first && this.wanted.has(entry.session.cwd.toLowerCase())
  }
  get(id: string) {
    const entry = this.entries.get(id)
    return entry && this.visible(entry) ? entry.session : undefined
  }
  async list(projects: string[]) {
    this.wanted = new Set(projects.map((path) => path.toLowerCase()))
    const home = projects.length ? await this.windows.home() : undefined
    if (!home) return []
    const root = join(home, '.codex', 'sessions')
    const seen = new Set<string>()
    await this.readTitles(join(home, '.codex', 'session_index.jsonl'))
    for (const year of await names(root))
      for (const month of await names(join(root, year)))
        for (const day of await names(join(root, year, month)))
          for (const name of await names(join(root, year, month, day))) {
            const id = name.match(rollout)?.[1]
            if (!id || seen.has(id)) continue
            try {
              await this.update(id, root, [year, month, day, name])
              seen.add(id)
            } catch (e) {
              // 읽지 못한 파일 하나 때문에 이미 가져온 업무가 사라지지 않게 한다.
              if (!missing(e) && this.entries.has(id)) seen.add(id)
            }
          }
    for (const id of this.entries.keys()) if (!seen.has(id)) this.entries.delete(id)
    return [...this.entries.values()]
      .filter((e) => this.visible(e))
      .map((e) => ({
        ...e.session,
        title: titleOf({ name: this.titles.get(e.session.id), preview: e.first }),
      }))
  }
  async read(id: string) {
    const entry = this.entries.get(id)
    if (!entry) return null
    try {
      return codexMessages(await readFile(entry.path, 'utf8'), this.toLocal)
    } catch (e) {
      if (missing(e)) return null
      throw e
    }
  }
  // WSL의 Codex는 Windows 쪽 기록을 찾지 못한다. 이어갈 때만 WSL 기록 폴더에 복사한다.
  async prepare(id: string) {
    const entry = this.entries.get(id)
    if (!entry) return false
    await copyOnce(entry.path, join(this.root, ...entry.place))
    return true
  }
  private async readTitles(path: string) {
    try {
      const { size, mtimeMs } = await stat(path)
      const stamp = size + '/' + mtimeMs
      if (stamp === this.titled) return
      for (const line of (await readFile(path, 'utf8')).split('\n')) {
        try {
          const { id, thread_name } = JSON.parse(line)
          if (typeof id === 'string' && typeof thread_name === 'string') this.titles.set(id, thread_name)
        } catch {}
      }
      this.titled = stamp
    } catch {
      /* 이름 목록이 없으면 첫 요청을 제목으로 쓴다. */
    }
  }
  private async update(id: string, root: string, place: string[]) {
    const path = join(root, ...place)
    let entry = this.entries.get(id)
    if (entry?.skipped || (entry?.path === path && !this.wanted.has(entry.session.cwd.toLowerCase()))) return
    const { size, mtimeMs } = await stat(path)
    if (entry?.path === path && entry.modified === mtimeMs && entry.size === size) return
    if (!entry || entry.path !== path || size < entry.offset) {
      entry = {
        path,
        place,
        offset: 0,
        size: 0,
        modified: 0,
        session: { id, cwd: '', title: '', model: '', effort: '', created: 0, updated: 0, state: 'active' },
      }
      // 다른 프로젝트의 긴 기록까지 읽지 않도록 첫 줄에서 폴더를 먼저 확인한다.
      let head = { lines: [''], offset: 0 }
      for (let length = 65536; !head.offset; length *= 4) {
        head = await appended(path, 0, Math.min(length, size))
        if (length >= size) break
      }
      const meta = parse(head.lines[0])
      if (meta?.type !== 'session_meta') return
      const { cwd, source, parent_thread_id } = meta.payload
      entry.session.cwd = typeof cwd === 'string' ? this.toLocal(cwd) : ''
      entry.session.created = Date.parse(meta.payload.timestamp || meta.timestamp) || 0
      entry.session.updated = entry.session.created
      // 검토나 하위 에이전트가 만든 대화는 원래 업무에 속한다.
      entry.skipped = !entry.session.cwd || typeof source !== 'string' || !!parent_thread_id
      this.entries.set(id, entry)
    }
    if (entry.skipped || !this.wanted.has(entry.session.cwd.toLowerCase())) return
    const { lines, offset } = await appended(path, entry.offset, size)
    entry.session = { ...entry.session }
    for (const line of lines) {
      const record = parse(line)
      if (record) this.apply(entry, record)
    }
    Object.assign(entry, { offset, size, modified: mtimeMs })
  }
  private apply(entry: Entry, record: Payload) {
    const s = entry.session
    const p = record.payload
    if (record.type === 'turn_context') {
      if (typeof p.model === 'string') s.model = p.model
      s.effort = typeof p.effort === 'string' ? p.effort : ''
    }
    if (record.type !== 'event_msg' && record.type !== 'response_item') return
    s.updated = Math.max(s.updated, Date.parse(record.timestamp) || 0)
    entry.first ||= requestOf(record).slice(0, 500) || undefined
    if (p.type === 'task_started') {
      s.state = 'active'
      s.lastTurn = p.turn_id || s.lastTurn
    } else if (p.type === 'task_complete') s.state = 'done'
    else if (p.type === 'turn_aborted') s.state = 'interrupted'
  }
}
