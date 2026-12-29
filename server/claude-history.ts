import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, open, readFile, readdir, rename, rm, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Message } from '../src/types.ts'
import type { Payload } from './codex.ts'
import { messageOf, titleOf } from './policy.ts'
import type { WindowsSide } from './wsl.ts'

// active: 마지막 응답이 아직 끝나지 않은 상태. 창을 닫아 멈춘 경우와 구분할 수 없으므로 시각과 함께 판단한다.
export type ClaudeSession = {
  id: string
  cwd: string
  title: string
  model: string
  effort: string
  created: number
  updated: number
  lastTurn?: string
  state: 'done' | 'active' | 'interrupted'
  windows?: boolean
}
export type ClaudeSessions = {
  list(projects: string[]): Promise<ClaudeSession[]>
  prepare(id: string, cwd: string): Promise<void>
  get(id: string): ClaudeSession | undefined
  read(id: string): Promise<Message[] | null>
}
type Entry = {
  path: string
  folder: string
  offset: number
  size: number
  modified: number
  custom?: string
  auto?: string
  first?: string
  cwd?: string
  matched?: boolean
  session: ClaudeSession
}

const sessionFile = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/i
const folderOf = (cwd: string) => cwd.replace(/[^a-zA-Z0-9]/g, '-')
const missing = (e: unknown) => ['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException)?.code || '')
const blocks = (record: Payload): Payload[] => {
  const content = record.message?.content
  if (typeof content === 'string') return [{ type: 'text', text: content }]
  return Array.isArray(content) ? content.filter((b) => b && typeof b === 'object') : []
}
const parse = (line: string): Payload | undefined => {
  try {
    const record = JSON.parse(line)
    return record && typeof record === 'object' && !record.isSidechain ? record : undefined
  } catch {
    return
  }
}
const interrupted = (record: Payload) =>
  blocks(record).some((b) => b.type === 'text' && String(b.text).startsWith('[Request interrupted'))
// 명령 출력, 압축 요약, 하위 에이전트 보고도 user로 기록된다. 사용자가 직접 보낸 내용만 남긴다.
function request(record: Payload) {
  if (record.type !== 'user' || record.isMeta || record.isCompactSummary) return ''
  if (record.origin?.kind && record.origin.kind !== 'human') return ''
  const content = blocks(record)
  if (content.some((b) => b.type === 'tool_result')) return ''
  const text = content
    .map((b) => (b.type === 'text' ? String(b.text || '') : b.type === 'image' ? '[이미지]' : ''))
    .filter(Boolean)
    .join('\n')
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    .trim()
  return /^(<(command-|local-command-|bash-|task-notification)|\[Request interrupted)/.test(text) ? '' : text
}
const finished = (record: Payload) => ['end_turn', 'stop_sequence'].includes(record.message?.stop_reason)
const resultText = (content: unknown) =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content
          .filter((b) => b?.type === 'text')
          .map((b) => b.text)
          .join('\n')
      : ''
const prefixed = (sign: string, text: unknown) =>
  String(text ?? '')
    .split('\n')
    .map((line) => sign + ' ' + line)
    .join('\n')

export function claudeMessages(text: string, toLocal = (path: string) => path): Message[] {
  const messages: Message[] = []
  const calls = new Map<string, { block: Payload; message: Message | null }>()
  let turn = 'start'
  const push = (item: Payload, time?: number) => {
    const message = messageOf(item, turn, time)
    if (message) messages.push(message)
    return message
  }
  for (const line of text.split('\n')) {
    const record = parse(line)
    if (!record || (record.type !== 'user' && record.type !== 'assistant')) continue
    const time = Date.parse(record.timestamp) || undefined
    const prompt = request(record)
    if (prompt) {
      turn = record.promptId || record.uuid
      push({ type: 'userMessage', id: record.uuid, content: [{ type: 'text', text: prompt }] }, time)
      continue
    }
    for (const [i, block] of blocks(record).entries()) {
      if (record.type === 'assistant' && block.type === 'text' && block.text)
        push(
          {
            type: 'agentMessage',
            id: record.uuid + '-' + i,
            phase: finished(record) ? undefined : 'commentary',
            text: block.text,
          },
          time
        )
      else if (record.type === 'assistant' && block.type === 'tool_use') {
        const input = block.input || {}
        const target = input.command || input.file_path || input.path || input.pattern || input.description
        const command = [block.name, typeof target === 'string' ? target : ''].filter(Boolean).join(' · ')
        calls.set(block.id, {
          block,
          message: push({ type: 'commandExecution', id: block.id, command, status: '요청됨' }, time),
        })
      } else if (block.type === 'tool_result') {
        const call = calls.get(block.tool_use_id)
        if (!call) continue
        calls.delete(block.tool_use_id)
        if (call.message)
          call.message.detail = [block.is_error ? '실패' : '완료', resultText(block.content).slice(-8000)]
            .filter(Boolean)
            .join('\n')
        const { name, input } = call.block
        if (block.is_error || !['Edit', 'Write'].includes(name) || typeof input?.file_path !== 'string')
          continue
        push(
          {
            type: 'fileChange',
            id: 'edit-' + call.block.id,
            changes: [
              {
                path: toLocal(input.file_path),
                kind: { type: name === 'Edit' ? 'update' : 'write' },
                diff:
                  name === 'Edit'
                    ? prefixed('-', input.old_string) + '\n' + prefixed('+', input.new_string)
                    : prefixed('+', input.content),
              },
            ],
          },
          time
        )
      }
    }
  }
  return messages
}

// Claude Code가 남긴 기록을 읽는다. 원본 파일은 고치거나 지우지 않는다.
export class ClaudeHistory implements ClaudeSessions {
  private root: string
  private entries = new Map<string, Entry>()
  private windows?: WindowsSide
  constructor(
    root = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects'),
    windows?: WindowsSide
  ) {
    this.root = root
    this.windows = windows
  }
  private toLocal = (path: string) => this.windows?.toLocal(path) ?? path
  get(id: string) {
    const entry = this.entries.get(id)
    return entry && this.visible(entry) ? entry.session : undefined
  }
  private visible(entry: Entry) {
    return !!entry.first && !!entry.session.cwd
  }
  async list(projects: string[]) {
    const seen = new Set<string>()
    await this.scan(this.root, await this.names(this.root), seen)
    await this.scanWindows(projects, seen)
    for (const id of this.entries.keys()) if (!seen.has(id)) this.entries.delete(id)
    return [...this.entries.values()].filter((e) => this.visible(e)).map((e) => e.session)
  }
  private async scan(root: string, folders: string[], seen: Set<string>, windows = false) {
    for (const folder of folders) {
      for (const name of await this.names(join(root, folder))) {
        const id = name.match(sessionFile)?.[1]
        if (!id || seen.has(id)) continue
        try {
          await this.update(id, folder, join(root, folder, name), windows)
          seen.add(id)
        } catch (e) {
          // 읽지 못한 파일 하나 때문에 나머지 목록이나 이미 가져온 업무가 사라지지 않게 한다.
          if (!missing(e) && this.entries.has(id)) seen.add(id)
        }
      }
    }
  }
  // WSL에서 Windows 파일을 읽는 속도가 느려 필요한 프로젝트의 폴더만 확인한다. 이미 이어받은 대화는 WSL 쪽을 쓴다.
  private async scanWindows(projects: string[], seen: Set<string>) {
    if (!this.windows || !projects.length) return
    try {
      const home = await this.windows.home()
      if (!home) return
      const wanted = new Set(
        projects.flatMap((path) => {
          const original = this.windows!.toWindows(path)
          return original ? [folderOf(original).toLowerCase()] : []
        })
      )
      const root = join(home, '.claude', 'projects')
      const folders = (await this.names(root)).filter((name) => wanted.has(name.toLowerCase()))
      await this.scan(root, folders, seen, true)
    } catch {
      for (const [id, entry] of this.entries) if (entry.session.windows) seen.add(id)
    }
  }
  // WSL의 Claude Code는 Windows 쪽 기록을 찾지 못한다. 이어갈 때만 WSL 기록 폴더에 복사하고 원본은 그대로 둔다.
  async prepare(id: string, cwd: string) {
    const entry = this.entries.get(id)
    if (!entry?.session.windows) return
    const folder = join(this.root, folderOf(cwd))
    const target = join(folder, id + '.jsonl')
    const temporary = join(folder, randomUUID() + '.tmp')
    await mkdir(folder, { recursive: true, mode: 0o700 })
    try {
      if (await stat(target).catch(() => null)) return
      await copyFile(entry.path, temporary)
      await rename(temporary, target)
    } finally {
      await rm(temporary, { force: true })
    }
  }
  async read(id: string) {
    const entry = this.entries.get(id)
    if (!entry) return null
    try {
      return claudeMessages(await readFile(entry.path, 'utf8'), this.toLocal)
    } catch (e) {
      if (missing(e)) return null
      throw e
    }
  }
  private async names(path: string) {
    try {
      return await readdir(path)
    } catch (e) {
      if (missing(e)) return []
      throw e
    }
  }
  // 기록은 뒤에 덧붙는 방식이므로 늘어난 부분만 읽는다. 끝나지 않은 마지막 줄은 다음 차례에 읽는다.
  private async update(id: string, folder: string, path: string, windows: boolean) {
    const { size, mtimeMs } = await stat(path)
    let entry = this.entries.get(id)
    if (entry?.path === path && entry.modified === mtimeMs && entry.size === size) return
    if (!entry || entry.path !== path || size < entry.offset) {
      entry = {
        path,
        folder,
        offset: 0,
        size: 0,
        modified: 0,
        session: {
          id,
          cwd: '',
          title: '',
          model: '',
          effort: '',
          created: 0,
          updated: 0,
          state: 'active',
          windows,
        },
      }
    }
    const buffer = Buffer.alloc(size - entry.offset)
    const file = await open(path, 'r')
    let length = 0
    try {
      while (length < buffer.length) {
        const { bytesRead } = await file.read(buffer, length, buffer.length - length, entry.offset + length)
        if (!bytesRead) break
        length += bytesRead
      }
    } finally {
      await file.close()
    }
    const end = buffer.subarray(0, length).lastIndexOf(10) + 1
    entry.session = { ...entry.session }
    for (const line of buffer.toString('utf8', 0, end).split('\n')) {
      const record = parse(line)
      if (record) this.apply(entry, record)
    }
    entry.session.title = titleOf({ name: entry.custom || entry.auto, preview: entry.first })
    entry.offset += end
    entry.modified = mtimeMs
    entry.size = size
    this.entries.set(id, entry)
  }
  private apply(entry: Entry, record: Payload) {
    const s = entry.session
    if (record.type === 'custom-title') entry.custom = String(record.customTitle || '')
    if (record.type === 'ai-title') entry.auto = String(record.aiTitle || '')
    // 작업 중 하위 폴더로 옮겨도 이어서 실행하려면 세션을 시작한 폴더가 필요하다.
    if (typeof record.cwd === 'string' && !entry.matched) {
      const cwd = this.toLocal(record.cwd)
      entry.matched = [record.cwd, cwd].some((p) => folderOf(p).toLowerCase() === entry.folder.toLowerCase())
      if (entry.matched || !s.cwd) s.cwd = cwd
    }
    if (record.type !== 'user' && record.type !== 'assistant') return
    const prompt = request(record)
    const result = blocks(record).some((b) => b.type === 'tool_result')
    if (record.type === 'user' && !prompt && !result && !interrupted(record)) return
    const time = Date.parse(record.timestamp)
    if (time) {
      s.created ||= time
      s.updated = Math.max(s.updated, time)
    }
    if (prompt) {
      entry.first ||= prompt.slice(0, 500)
      s.lastTurn = record.promptId || record.uuid
    }
    if (record.type === 'assistant') {
      if (record.message?.model && record.message.model !== '<synthetic>') s.model = record.message.model
      if (typeof record.effort === 'string') s.effort = record.effort
    }
    s.state = interrupted(record)
      ? 'interrupted'
      : record.type === 'assistant' && finished(record)
        ? 'done'
        : 'active'
  }
}
