import {
  createContext,
  useContext,
  useEffect,
  useState,
  useRef,
  useLayoutEffect,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import {
  ChevronDown,
  ClipboardCopy,
  FileText,
  FolderOpen,
  Image as ImageIcon,
  LoaderCircle,
  AppWindow,
  ExternalLink,
  Eye,
} from 'lucide-react'
import { api, errorOf, Modal } from './common.tsx'
import { localReference } from './file-path.ts'
import { openMode, type FileAction } from './file-actions.ts'
import type { FilePreview, ResultLink, Task } from './types.ts'
import './files.css'

type Target = { kind: 'file'; path: string } | { kind: 'report'; folder: string } | { kind: 'project' }
type Context = { task: Task; platform: string; inspect: (target: Target) => void }
const Files = createContext<Context | null>(null)
export function FileTools({
  task,
  platform = 'win32',
  children,
}: {
  task: Task
  platform?: string
  children: ReactNode
}) {
  const [target, inspect] = useState<Target>()
  return (
    <Files.Provider value={{ task, platform, inspect }}>
      {children}
      {target && <Reader task={task} target={target} close={() => inspect(undefined)} />}
    </Files.Provider>
  )
}
function fullPath(task: Task, target: Target) {
  if (target.kind === 'project') return task.cwd
  if (target.kind === 'report') return task.reports?.find((r) => r.folder === target.folder)?.path || ''
  const separator = task.cwd.includes('\\') ? '\\' : '/'
  return task.cwd.replace(/[\\/]$/, '') + separator + target.path.replaceAll('/', separator)
}

export function FileMenu({
  target,
  children,
  className = 'secondary explore-button',
  reader = false,
}: {
  target: Target
  children?: ReactNode
  className?: string
  reader?: boolean
}) {
  const { task, platform, inspect } = useContext(Files)!
  const windows = platform === 'win32'
  const mac = platform === 'darwin'
  const ref = useRef<HTMLButtonElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const [expanded, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<{ text: string; error?: boolean }>()
  const path = fullPath(task, target)
  const project = target.kind === 'project'
  const mode = openMode(path)
  const name = project ? '프로젝트 폴더' : target.kind === 'file' ? target.path : '결과요약.md'
  const host = ref.current?.closest('dialog')
  useEffect(() => {
    if (!notice || busy) return
    const timer = setTimeout(() => setNotice(undefined), notice.error ? 7500 : 2800)
    return () => clearTimeout(timer)
  }, [notice, busy])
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
  async function run(action: FileAction | 'view' | 'copy') {
    setOpen(false)
    setNotice(undefined)
    ref.current?.focus({ preventScroll: true })
    if (action === 'view') {
      inspect(target)
      return
    }
    if (action === 'copy') {
      try {
        await navigator.clipboard.writeText(path)
        setNotice({ text: '경로를 복사했습니다.' })
      } catch {
        setNotice({ text: '경로 복사에 실패했습니다.', error: true })
      }
      return
    }
    setBusy(true)
    if (action === 'choose') setNotice({ text: 'Windows에서 연결 프로그램을 선택하세요.' })
    try {
      const result = await api<{ message: string }>('file-action', { id: task.id, ...target, action })
      setNotice({ text: result.message })
    } catch (e) {
      setNotice({ text: errorOf(e), error: true })
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <button
        type="button"
        className={className}
        ref={ref}
        onClick={() => setOpen(!expanded)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') {
            e.preventDefault()
            setOpen(true)
          }
        }}
        title={path}
        aria-label={name + ' · 열기 메뉴'}
        aria-haspopup="menu"
        aria-expanded={expanded}
        disabled={busy}
      >
        {children ?? (
          <>
            <FolderOpen size={15} />
            {project ? '프로젝트 폴더' : '열기'}
          </>
        )}
        {busy ? (
          <LoaderCircle className="spin" size={15} />
        ) : (
          <ChevronDown className="file-caret" size={15} />
        )}
      </button>
      {host &&
        expanded &&
        createPortal(
          <div role="menu" aria-label={name} ref={list} className="local-file-menu">
            <div title={path}>{name.split(/[\\/]/).at(-1)}</div>
            {!project && (mode === 'document' || (mode === 'text' && (windows || mac))) && (
              <button type="button" role="menuitem" onClick={() => void run('open')}>
                <ExternalLink size={16} />
                {mode === 'text' ? (windows ? '메모장으로 열기' : '텍스트 편집기로 열기') : '열기'}
              </button>
            )}
            {windows && !project && mode === 'document' && (
              <button type="button" role="menuitem" onClick={() => void run('choose')}>
                <AppWindow size={16} />
                연결 프로그램…
              </button>
            )}
            <button type="button" role="menuitem" onClick={() => void run('reveal')}>
              <FolderOpen size={16} />
              {windows
                ? project
                  ? '탐색기로 열기'
                  : '탐색기에서 보기'
                : mac
                  ? 'Finder에서 보기'
                  : '폴더 열기'}
            </button>
            {!project && !reader && (
              <button type="button" role="menuitem" onClick={() => void run('view')}>
                <Eye size={16} />
                대시보드 미리보기
              </button>
            )}
            <button type="button" role="menuitem" onClick={() => void run('copy')}>
              <ClipboardCopy size={16} />
              경로 복사
            </button>
          </div>,
          host
        )}
      {host &&
        notice &&
        createPortal(
          <div role={notice.error ? 'alert' : 'status'} className="file-status">
            {notice.text}
          </div>,
          host
        )}
    </>
  )
}

export function fileFor(files: ResultLink[] | undefined, raw?: string) {
  const ref = raw && localReference(raw)
  return ref ? files?.find((file) => file.source === ref) : undefined
}
export function InlineFile({ file, children }: { file: ResultLink; children: ReactNode }) {
  return (
    <FileMenu target={{ kind: 'file', path: file.path }} className="inline-file">
      {children}
    </FileMenu>
  )
}
export function FileList({ files, title }: { files?: ResultLink[]; title?: string }) {
  const [more, setMore] = useState(false)
  if (!files?.length) return null
  const list = [...new Map(files.map((f) => [f.path, f])).values()]
  const shown = more ? list : list.slice(0, 5)
  return (
    <section className="file-list">
      {title && (
        <h3>
          {title} <small>{list.length}</small>
        </h3>
      )}
      {shown.map((file) => {
        const parts = file.path.split('/')
        const name = parts.pop()
        const Icon = /\.(png|jpe?g|gif|bmp|webp)$/i.test(file.path) ? ImageIcon : FileText
        return (
          <div className="file-entry" key={file.path}>
            <FileMenu target={{ kind: 'file', path: file.path }} className="file-name">
              <Icon size={17} />
              <span>
                <b>{name}</b>
                {!!parts.length && <small>{parts.join(' / ')}</small>}
              </span>
              <em>열기</em>
            </FileMenu>
          </div>
        )
      })}
      {list.length > 5 && (
        <button className="file-more" type="button" aria-expanded={more} onClick={() => setMore(!more)}>
          {more ? '접기' : list.length - 5 + '개 더 보기'}
          <ChevronDown size={14} />
        </button>
      )}
    </section>
  )
}

function Reader({ task, target, close }: { task: Task; target: Target; close: () => void }) {
  const [data, show] = useState<FilePreview>()
  const [error, setError] = useState('')
  const path = data?.path || fullPath(task, target)
  useEffect(() => {
    let active = true
    void api<FilePreview>('file-preview', { id: task.id, ...target })
      .then((info) => {
        if (active) show(info)
      })
      .catch((e) => {
        if (active) setError(errorOf(e))
      })
    return () => {
      active = false
    }
  }, [task.id, target])
  const name = path.split(/[\\/]/).at(-1)
  return (
    <Modal title="파일 미리보기" onClose={close}>
      <div className="file-reader">
        <div className="file-heading">
          <FileText size={18} />
          <b>{name}</b>
          <FileMenu target={target} reader />
        </div>
        <div className="file-location">{path}</div>
        {error ? (
          <p role="alert" className="file-error">
            {error}
          </p>
        ) : !data ? (
          <LoaderCircle className="spin" size={18} />
        ) : data.reason ? (
          <p className="file-note">{data.reason}</p>
        ) : data.image ? (
          <img
            src={data.image}
            alt={name}
            onError={() => setError('이미지를 표시할 수 없습니다. 탐색기에서 확인하세요.')}
          />
        ) : (
          <pre tabIndex={0}>{data.text || '빈 파일입니다.'}</pre>
        )}
      </div>
    </Modal>
  )
}
