import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import {
  AlertCircle,
  Archive,
  CheckCircle2,
  ChevronDown,
  Clock3,
  Folder,
  Hourglass,
  LoaderCircle,
  MessageCircleQuestion,
  X,
  CircleDot,
  ShieldCheck,
  BookOpen,
  Cpu,
  Gauge,
} from 'lucide-react'
import type { ApprovalMode, BoardState, Options, Status, Task, Model } from './types.ts'

let accountScope = ''
export function setAccountScope(scope = '') {
  accountScope = scope
}
export async function api<T = { ok: boolean }>(path: string, data?: unknown): Promise<T> {
  const response = await fetch('/api/' + path, {
    headers: {
      'X-Maestro': '1',
      'X-Maestro-Scope': accountScope,
      ...(data ? { 'Content-Type': 'application/json' } : {}),
    },
    method: data ? 'POST' : 'GET',
    body: data ? JSON.stringify(data) : undefined,
  })
  const result = await response.json().catch(() => null)
  if (!response.ok || !result) throw new Error(result?.error || 'Maestro 서버에 연결할 수 없습니다.')

  return result
}
export const errorOf = (e: unknown) => (e instanceof Error ? e.message : '요청을 처리하지 못했습니다.')
export type Report = (message: string, error?: boolean) => void
export const folderName = (cwd: string) => cwd.split(/[\\/]/).filter(Boolean).at(-1) || cwd
export function projectName(
  cwd: string,
  { projects, aliases }: Pick<BoardState, 'projects' | 'aliases'>,
  all = projects
) {
  if (aliases?.[cwd]) return aliases[cwd]
  const name = folderName(cwd)
  if (all.some((v) => v !== cwd && folderName(v) === name))
    return cwd.split(/[\\/]/).filter(Boolean).slice(-2).join(' / ')
  return name
}
export const statusNames: Record<Status, string> = {
  running: '진행 중',
  waiting: '대기 중',
  review: '검토 필요',
  done: '완료',
  stopped: '중단',
  history: '기록',
}
export const statusIcons = {
  running: LoaderCircle,
  waiting: Clock3,
  review: CircleDot,
  done: CheckCircle2,
  stopped: AlertCircle,
  history: Archive,
}
export const efforts: Record<string, string> = {
  none: '없음',
  minimal: '최소',
  low: '낮음',
  medium: '보통',
  high: '높음',
  xhigh: '매우 높음',
  max: '최대',
}
export const modelName = (name: string) =>
  ['sonnet', 'opus', 'fable', 'haiku'].includes(name)
    ? 'Claude ' + name[0].toUpperCase() + name.slice(1)
    : name
      ? name
          .replace(/^gpt-/i, 'GPT-')
          .replace(/-(astra|sol|terra|luna|codex|mini)$/i, (_, w) => ' ' + w[0].toUpperCase() + w.slice(1))
      : 'Codex'
export const dt = (time: number) => new Date(time).toLocaleString('ko-KR')
export function ago(time: number, now = Date.now()) {
  const s = Math.floor((now - time) / 1000)
  if (s < 60) return '방금 전'
  if (s < 3600) return `${Math.floor(s / 60)}분 전`
  if (s < 86400) return `${Math.floor(s / 3600)}시간 전`
  if (s < 604800) return `${Math.floor(s / 86400)}일 전`
  const d = new Date(time)
  return `${d.getFullYear() === new Date(now).getFullYear() ? '' : d.getFullYear() + '. '}${d.getMonth() + 1}월 ${d.getDate()}일`
}
const colors = ['blue', 'lilac', 'teal', 'orange', 'rose', 'indigo', 'cyan', 'green']
export function FolderIcon({ cwd, size = 17 }: { cwd: string; size?: number }) {
  let hash = 0
  for (const c of cwd) hash = (hash * 31 + c.charCodeAt(0)) | 0
  return (
    <Folder className={`folder ${colors[Math.abs(hash) % colors.length]}`} size={size} strokeWidth={1.7} />
  )
}
export function Badge({ task: t }: { task: Task }) {
  const Icon = t.needsInput ? Hourglass : t.attention ? MessageCircleQuestion : statusIcons[t.status]
  return (
    <span className={'badge ' + t.status} title={t.info}>
      <Icon size={14} />
      {t.needsInput ? '응답 필요' : t.attention ? '확인 필요' : statusNames[t.status]}
    </span>
  )
}
// Position a fixed menu beside its trigger and handle outside clicks and keyboard navigation.
export function usePopup(
  expanded: boolean,
  setOpen: (open: boolean) => void,
  ref: RefObject<HTMLElement | null>,
  list: RefObject<HTMLElement | null>
) {
  useLayoutEffect(() => {
    if (!expanded || !list.current || !ref.current) return
    const menu = list.current,
      trigger = ref.current
    const position = () => {
      const rect = trigger.getBoundingClientRect()
      const { width, height } = menu.getBoundingClientRect()
      menu.style.left = Math.max(8, Math.min(window.innerWidth - width - 8, rect.right - width)) + 'px'
      menu.style.top =
        Math.max(
          8,
          rect.bottom + height + 14 <= window.innerHeight ? rect.bottom + 5 : rect.top - height - 5
        ) + 'px'
    }
    position()
    menu.querySelector('button')?.focus({ preventScroll: true })
    const outside = (e: Event) => {
      if (!menu.contains(e.target as Node) && !trigger.contains(e.target as Node)) setOpen(false)
    }
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        setOpen(false)
        trigger.focus({ preventScroll: true })
        return
      }
      if (e.key === 'Tab') {
        setOpen(false)
        return
      }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return
      const items = Array.from(menu.querySelectorAll('button'))
      const at = items.indexOf(document.activeElement as HTMLButtonElement)
      e.preventDefault()
      items[
        e.key === 'Home'
          ? 0
          : e.key === 'End'
            ? items.length - 1
            : (at + (e.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length
      ]?.focus()
    }
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('keydown', key, true)
    window.addEventListener('resize', position)
    document.addEventListener('scroll', position, true)
    return () => {
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('keydown', key, true)
      window.removeEventListener('resize', position)
      document.removeEventListener('scroll', position, true)
    }
  }, [expanded])
}
// showModal focuses the element with the HTML attribute, which React's autoFocus does not set.
export const dialogFocus = (el: HTMLElement | null) => el?.setAttribute('autofocus', '')
export function Modal({
  title,
  head,
  children,
  onClose,
  wide = false,
}: {
  title: string
  head?: ReactNode
  children: ReactNode
  onClose: () => void
  wide?: boolean
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const el = ref.current!
    el.showModal()
    return () => el.close()
  }, [])
  return (
    <dialog
      ref={ref}
      className={wide ? 'sheet' : 'modal'}
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault()
        onClose()
      }}
      onClick={(e) => {
        if (e.target === ref.current) onClose()
      }}
    >
      <div className="dialog-body">
        <div className="modal-title">
          {head || <h2>{title}</h2>}
          <button type="button" className="icon" onClick={onClose} aria-label="닫기">
            <X size={20} />
          </button>
        </div>
        {children}
      </div>
    </dialog>
  )
}
export function pickOptions(models: Model[], t?: Task): Options {
  const selected = t?.preferred || t
  const group = t ? models.filter((x) => (x.agent || 'codex') === (t.agent || 'codex')) : models
  const m = group.find((x) => x.id === selected?.model) || group.find((x) => x.primary) || group[0]
  return {
    agent: m?.agent || t?.agent || 'codex',
    reviewer:
      selected?.reviewer &&
      models.some(
        (m) => m.id === selected.reviewer?.model && (m.agent || 'codex') === selected.reviewer?.agent
      )
        ? selected.reviewer
        : undefined,
    model: m?.id || '',
    effort: selected?.effort && m?.efforts.includes(selected.effort) ? selected.effort : m?.effort || '',
    access: selected?.access || 'workspace-write',
    approvalMode: selected?.approvalMode ?? t?.approvalMode,
  }
}
export function ApprovalSelect({
  value,
  change,
  disabled,
  label = '승인 방식',
}: {
  value: ApprovalMode
  change: (value: ApprovalMode) => void
  disabled?: boolean
  label?: string
}) {
  return (
    <select
      aria-label={label}
      value={value}
      disabled={disabled}
      onChange={(e) => change(e.target.value as ApprovalMode)}
    >
      <option value="delegate">나 대신 승인</option>
      <option value="manual">직접 승인</option>
    </select>
  )
}
export function ModelFields({
  state,
  options,
  set,
  disabled = false,
}: {
  state: BoardState
  options: Options
  set: (v: Options) => void
  disabled?: boolean
}) {
  const model = state.models.find((m) => m.id === options.model)
  const mode = options.approvalMode ?? state.settings.approvalMode ?? 'manual'
  return (
    <div className="model-fields">
      <label title="담당 모델">
        <Cpu size={15} />
        <select
          aria-label="모델"
          value={options.model}
          disabled={disabled}
          onChange={(e) =>
            set({
              ...options,
              model: e.target.value,
              effort: state.models.find((m) => m.id === e.target.value)!.effort,
            })
          }
        >
          {state.models
            .filter((m) => (m.agent || 'codex') === (options.agent || 'codex'))
            .map((m) => (
              <option key={m.id} value={m.id}>
                {modelName(m.id)}
              </option>
            ))}
        </select>
        <ChevronDown size={13} />
      </label>
      {model?.efforts.length ? (
        <label title="추론 수준">
          <Gauge size={15} />
          <select
            disabled={disabled}
            aria-label="추론 수준"
            value={options.effort}
            onChange={(e) => set({ ...options, effort: e.target.value })}
          >
            {model.efforts.map((x) => (
              <option key={x} value={x}>
                {efforts[x] || x}
              </option>
            ))}
          </select>
          <ChevronDown size={13} />
        </label>
      ) : null}
      <label title="작업 폴더 권한">
        {options.access === 'read-only' ? <BookOpen size={15} /> : <ShieldCheck size={15} />}
        <select
          disabled={disabled}
          aria-label="실행 권한"
          value={options.access}
          onChange={(e) => set({ ...options, access: e.target.value as Options['access'] })}
        >
          <option value="read-only">읽기 전용</option>
          <option value="workspace-write">폴더 수정</option>
        </select>
        <ChevronDown size={13} />
      </label>
      {state.approvalPolicyAvailable && options.agent !== 'claude' && (
        <label
          className="approval-choice"
          title="Codex 추가 요청 · 확인된 저위험 작업만 대신 승인합니다. 개인정보·비용·외부 전송은 직접 확인합니다."
        >
          {mode === 'delegate' ? <ShieldCheck size={15} /> : <MessageCircleQuestion size={15} />}
          <ApprovalSelect
            value={mode}
            change={(approvalMode) => set({ ...options, approvalMode })}
            disabled={disabled}
          />
          <ChevronDown size={13} />
        </label>
      )}
    </div>
  )
}

export function usePending(report: Report) {
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  async function perform(fn: () => Promise<void>) {
    if (pending) return
    setPending(true)
    setError('')
    try {
      await fn()
    } catch (e) {
      const text = errorOf(e)
      setError(text)
      report(text, true)
    } finally {
      setPending(false)
    }
  }
  return { pending, perform, error }
}
