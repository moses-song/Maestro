import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import type { Transport, Payload, RpcId } from '../server/codex.ts'
import { Board } from '../server/board.ts'
import type { Saved } from '../server/store.ts'

export function fake(initial: Saved | null = null, previewClaude?: () => Promise<string>) {
  const calls: { method: string; params: Payload }[] = []
  const replies: { id: RpcId; result: Payload }[] = []
  const sessions: Payload[] = []
  let saved = initial
  const rpc: Transport = {
    async call(method, p) {
      calls.push({ method, params: p })
      switch (method) {
        case 'model/list':
          return {
            data: ['gpt-test', 'gpt-6.2-astra'].map((model, i) => ({
              model,
              isDefault: !i,
              defaultReasoningEffort: 'medium',
              supportedReasoningEfforts: ['low', 'medium', 'high'].map((reasoningEffort) => ({
                reasoningEffort,
              })),
            })),
          }
        case 'thread/list':
          return { data: sessions }
        case 'thread/turns/list':
          return { data: [{ id: 'turn0', status: 'completed' }] }
        case 'thread/items/list':
          return {
            data: [
              {
                turnId: 'turn0',
                item: {
                  type: 'agentMessage',
                  id: 'a',
                  text: '## 검토 결과\n\n일정표의 날짜를 확인하고 **누락된 항목 3개**를 정리했습니다.\n\n- 담당자 배정 확인\n- 결과 검토 일정 추가\n\n자세한 내용은 `plan.md`에 있습니다.',
                },
              },
              {
                turnId: 'turn0',
                item: { type: 'fileChange', id: 'b', changes: [{ path: 'plan.md', diff: '+ 일정 확인' }] },
              },
              {
                turnId: 'turn0',
                item: {
                  type: 'userMessage',
                  id: 'c',
                  content: [{ type: 'text', text: '이번 주 일정을 검토해 줘.' }],
                },
              },
            ],
          }
        case 'thread/start':
        case 'thread/resume':
          return {
            thread: { id: p.threadId || randomUUID() },
            cwd: p.cwd,
            sandbox: { type: p.sandbox === 'read-only' ? 'readOnly' : 'workspaceWrite' },
          }
        case 'turn/start':
          return { turn: { id: randomUUID() } }
        default:
          return {}
      }
    },
    respond(id, result) {
      replies.push({ id, result })
    },
    fail(id) {
      replies.push({ id, result: { error: true } })
    },
  }
  const board = new Board(
    rpc,
    {
      load: () => initial,
      write: (s) => {
        saved = structuredClone(s)
      },
    },
    resolve('skills/maestro-orchestrator/SKILL.md'),
    undefined,
    previewClaude
  )
  return { board, calls, replies, sessions, rpc, stored: () => saved }
}
export const job = {
  title: '연결 테스트',
  text: '상태 확인',
  cwd: process.cwd(),
  access: 'read-only',
  model: 'gpt-test',
  effort: 'medium',
}
export const flush = () => new Promise<void>((resolve) => setImmediate(resolve))
export function complete(board: Board, id: string, answer = '완료', status = 'completed') {
  const t = board.get(id)
  const p = { threadId: t.threadId, turnId: t.lastTurn }
  board.event('item/completed', { ...p, item: { id: 'message', type: 'agentMessage', text: answer } })
  board.event('turn/completed', { ...p, turn: { id: p.turnId, status } })
}
