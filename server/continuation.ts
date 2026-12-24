import { setTimeout as delay } from 'node:timers/promises'
import type { Payload, Transport } from './codex.ts'
import type { Task } from '../src/types.ts'

export const heldMessage = 'Codex에서 이 대화를 사용 중입니다. 아직 보내지 않은 지시를 보관했습니다.'
const activeMessage = '다른 창에서 진행 중인 작업이 있습니다. 끝난 뒤 보류된 지시를 다시 보내세요.'
const changedMessage = '다른 창에서 대화가 변경됐습니다. 최신 답변을 확인한 뒤 다시 보내세요.'
const unavailableMessage =
  '대화 기록을 안전하게 이어받지 못했습니다. 원본 대화를 사용하는 앱을 닫고 다시 시도하세요.'

// This error means that NO turn/start was attempted. It is safe to offer a manual resend.
export class WriterBlocked extends Error {
  constructor(message = heldMessage) {
    super(message)
  }
}

export function isWriterConflict(message: string | undefined, threadId: string) {
  const match = message?.match(/\bthread\s+([^\s]+)\s+already has an active writer\b/i)
  return !!match && match[1] === threadId
}

async function latest(rpc: Transport, threadId: string, expected?: string) {
  const page = await rpc.call('thread/turns/list', {
    threadId,
    limit: 1,
    sortDirection: 'desc',
    itemsView: 'notLoaded',
  })
  const last = page.data?.[0]
  if (last?.status === 'inProgress') throw new WriterBlocked(activeMessage)
  if (last?.status !== 'completed' || !last.id || !expected || last.id !== expected)
    throw new WriterBlocked(changedMessage)
  return last.id as string
}

// Never retry turn/start. A timeout after submission may mean the request already ran.
export async function resumeOrContinue(
  rpc: Transport,
  task: Task,
  args: Payload,
  current: () => boolean,
  canonical: (path: unknown) => string
): Promise<{ response: Payload; source?: NonNullable<Task['continuedFrom']>[number] }> {
  const threadId = task.threadId!
  const resume = { ...args, threadId, excludeTurns: true }
  const ensureCurrent = () => {
    if (!current()) throw new Error('실행 전 취소됨')
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    ensureCurrent()
    try {
      return { response: await rpc.call('thread/resume', resume) }
    } catch (error) {
      if (!(error instanceof Error) || !isWriterConflict(error.message, threadId)) throw error
      if (!attempt) await delay(450)
    }
  }

  // A second app-server may retain the writer even while the desktop thread is idle.
  // Pin the fork to a known completed turn. Do not steal a writer or copy a partial turn.
  let forkId: string | undefined
  try {
    ensureCurrent()
    const { thread } = await rpc.call('thread/read', { threadId, includeTurns: false })
    if (thread?.status?.type === 'active') throw new WriterBlocked(activeMessage)
    if (
      thread?.id !== threadId ||
      !['idle', 'notLoaded'].includes(thread.status?.type) ||
      canonical(thread.cwd) !== args.cwd ||
      thread.ephemeral ||
      !Number.isFinite(thread.updatedAt)
    )
      throw new WriterBlocked(unavailableMessage)
    const lastTurn = await latest(rpc, threadId, task.lastTurn)
    ensureCurrent()
    const response = await rpc.call('thread/fork', { ...resume, lastTurnId: lastTurn, ephemeral: false })
    const fork = response.thread
    if (!fork?.id || fork.id === threadId) throw new WriterBlocked(unavailableMessage)
    forkId = fork.id
    if (
      fork.forkedFromId !== threadId ||
      fork.ephemeral ||
      fork.status?.type !== 'idle' ||
      canonical(response.cwd) !== args.cwd ||
      response.sandbox?.type !== (args.sandbox === 'read-only' ? 'readOnly' : 'workspaceWrite')
    )
      throw new WriterBlocked(unavailableMessage)
    await latest(rpc, threadId, lastTurn)
    ensureCurrent()
    return { response, source: { threadId, lastTurn, updatedAt: thread.updatedAt } }
  } catch (error) {
    if (forkId) await rpc.call('thread/unsubscribe', { threadId: forkId }).catch(() => {})
    ensureCurrent()
    if (error instanceof WriterBlocked) throw error
    throw new WriterBlocked(unavailableMessage)
  }
}
