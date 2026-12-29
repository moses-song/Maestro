import { useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import {
  ArrowDownUp,
  CheckCheck,
  ChevronDown,
  ChevronRight,
  CircleHelp,
  CircleCheck,
  ClipboardCheck,
  Clock3,
  CornerDownRight,
  Ellipsis,
  EyeOff,
  FolderMinus,
  FolderPlus,
  Folders,
  Inbox,
  Layers,
  LayoutDashboard,
  ListFilter,
  ListTodo,
  Loader,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Plus,
  Search,
  Settings2,
  SquareTerminal,
  Star,
  X,
} from 'lucide-react'
import {
  ago,
  Badge,
  dt,
  efforts,
  FolderIcon,
  Modal,
  modelName,
  projectName,
  statusNames,
  usePopup,
} from './common.tsx'
import type { BoardState, Task, Status } from './types.ts'

export type Filter = Status | 'all'
export type View = 'all' | 'review' | 'waiting' | 'stars' | 'project'
function RowMenu({
  kind,
  name,
  hint,
  className,
  disabled,
  rename,
  remove,
}: {
  kind: '프로젝트' | '업무'
  name: string
  hint: string
  className: string
  disabled: boolean
  rename: () => void
  remove: () => void
}) {
  const [expanded, setOpen] = useState(false)
  const ref = useRef<HTMLButtonElement>(null)
  const list = useRef<HTMLDivElement>(null)
  usePopup(expanded, setOpen, ref, list)
  return (
    <>
      <button
        type="button"
        className={'icon mini ' + className}
        ref={ref}
        title={kind + ' 메뉴'}
        aria-label={name + ' · ' + kind + ' 메뉴'}
        aria-haspopup="menu"
        aria-expanded={expanded}
        disabled={disabled}
        onClick={() => setOpen(!expanded)}
      >
        <Ellipsis />
      </button>
      {expanded &&
        createPortal(
          <div role="menu" aria-label={name} ref={list} className="local-file-menu">
            <div title={hint}>{name}</div>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false)
                rename()
              }}
            >
              <Pencil size={16} />
              이름 변경
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false)
                remove()
              }}
            >
              {kind === '업무' ? <EyeOff size={16} /> : <FolderMinus size={16} />}
              목록에서 제거
            </button>
          </div>,
          document.body
        )}
    </>
  )
}
export function Sidebar({
  state,
  view,
  project,
  select,
  collapsed,
  toggle,
  showSettings,
  showAccount,
  showMemory,
  addProject,
  renameProject,
  removeProject,
  starred,
}: {
  state: BoardState
  view: View
  project: string
  select: (v: View, cwd?: string) => void
  collapsed: boolean
  toggle: () => void
  showSettings: () => void
  showAccount: () => void
  showMemory: () => void
  addProject: () => void
  renameProject: (cwd: string) => void
  removeProject: (cwd: string) => void
  starred: string[]
}) {
  const [search, setSearch] = useState<string | null>(null)
  const input = useRef<HTMLInputElement>(null)
  const count = (status: Filter) => state.tasks.filter((t) => t.status === status).length
  const toggleLabel = collapsed ? '사이드바 펼치기' : '사이드바 접기'
  const primary = (key: View, icon: ReactNode, title: string, n: number) => {
    const label = n > 0 ? `${title} ${n}` : title
    return (
      <button
        className={'nav-item ' + (key === view ? 'active' : '')}
        aria-current={key === view ? 'page' : undefined}
        aria-label={label}
        title={collapsed ? label : undefined}
        onClick={() => select(key)}
      >
        {icon}
        {!collapsed && title}
        {!collapsed && n > 0 && <small>{n}</small>}
      </button>
    )
  }
  return (
    <aside id="sidebar">
      <div className="brand">
        {!collapsed && (
          <>
            <img width={34} height={34} alt="" src="/maestro.svg" />
            Maestro
          </>
        )}
        <button
          className={collapsed ? 'primary sidebar-expand' : 'icon'}
          title={toggleLabel}
          aria-label={toggleLabel}
          aria-expanded={!collapsed}
          aria-controls="sidebar"
          onClick={toggle}
        >
          {collapsed ? (
            <>
              <PanelLeftOpen size={21} />
              펼치기
            </>
          ) : (
            <PanelLeftClose size={18} />
          )}
        </button>
      </div>
      <nav>
        {primary('all', <LayoutDashboard />, '대시보드', 0)}
        {primary('review', <Inbox />, '검토함', count('review'))}
        {primary('waiting', <ListTodo />, '대기열', count('waiting'))}
        {primary('stars', <Star />, '즐겨찾기', starred.length)}
      </nav>
      <div className="project-title">
        프로젝트 <span>{state.projects.length}</span>
        <button
          className="icon mini"
          title="프로젝트 찾기"
          onClick={() => {
            setSearch(search === null ? '' : null)
            setTimeout(() => input.current?.focus(), 0)
          }}
        >
          <Search />
        </button>
        <button className="icon mini" title="프로젝트 추가" disabled={!state.connected} onClick={addProject}>
          <Plus />
        </button>
      </div>
      {search !== null && (
        <div className="project-search">
          <input
            ref={input}
            value={search}
            placeholder="프로젝트 찾기"
            onChange={(e) => setSearch(e.target.value)}
          />
          <button className="icon mini" onClick={() => setSearch(null)}>
            <X size={14} />
          </button>
        </div>
      )}
      <div className="projects">
        {state.projects
          .filter((c) =>
            [c, state.aliases?.[c]]
              .join('\n')
              .toLowerCase()
              .includes((search || '').toLowerCase())
          )
          .map((c) => {
            const n = state.tasks.filter((t) => t.cwd === c).length
            return (
              <div className="project-row" key={c}>
                <button
                  onClick={() => select('project', c)}
                  className={'nav-item ' + (project === c ? 'active' : '')}
                  title={c}
                >
                  <FolderIcon cwd={c} />
                  <span>{projectName(c, state)}</span>
                  <small>{n}</small>
                </button>
                <RowMenu
                  kind="프로젝트"
                  name={projectName(c, state)}
                  hint={c}
                  className="project-more"
                  disabled={!state.connected}
                  rename={() => renameProject(c)}
                  remove={() => removeProject(c)}
                />
              </div>
            )
          })}
        {!state.projects.length && !state.connecting && (
          <button className="nav-item" disabled={!state.connected} onClick={addProject}>
            <FolderPlus />
            프로젝트 추가
          </button>
        )}
      </div>
      <div className="side-footer">
        {state.memory && state.connected && (
          <button className={'memory-row ' + (state.memory.pressure ? 'warn' : '')} onClick={showMemory}>
            <span>메모리</span>
            <progress value={state.memory.percent} max={100} />
            <strong>{state.memory.percent}%</strong>
          </button>
        )}
        <button className="nav-item" onClick={showSettings} disabled={!state.connected}>
          <Settings2 />
          실행 설정
        </button>
        <button className="connection" onClick={showAccount} aria-label="계정 및 에이전트">
          <div className="terminal">
            <SquareTerminal size={20} />
          </div>
          <div>
            계정 및 에이전트
            <span>
              <i className={state.connected ? 'online' : ''} />
              {state.connected
                ? [state.accounts?.codex.signedIn && 'Codex', state.accounts?.claude.signedIn && 'Claude']
                    .filter(Boolean)
                    .join(' · ') || '연결됨'
                : state.connecting
                  ? '연결 중'
                  : '로그인'}
            </span>
          </div>
          <ChevronRight size={15} />
        </button>
      </div>
    </aside>
  )
}

const stats = [
  { id: 'all', label: '전체 업무', icon: Layers },
  { id: 'running', label: '진행 중', icon: Loader },
  { id: 'waiting', label: '대기 중', icon: Clock3 },
  { id: 'review', label: '검토 필요', icon: ClipboardCheck },
  { id: 'done', label: '완료', icon: CircleCheck },
] as const
export function Summary({
  tasks,
  choose,
  filter,
}: {
  tasks: Task[]
  filter: Filter
  choose: (k: Filter) => void
}) {
  return (
    <div className="summary">
      {stats.map(({ id, label, icon: Icon }) => {
        const n = id === 'all' ? tasks.length : tasks.filter((t) => t.status === id).length
        return (
          <button
            className={`stat ${id} ${filter === id ? 'chosen' : ''}`}
            key={id}
            aria-pressed={filter === id}
            onClick={() => choose(id)}
          >
            <span className="stat-label">{label}</span>
            <strong>{n.toLocaleString()}</strong>
            {id === 'all' ? (
              <svg className="layers" viewBox="0 0 110 100" fill="none" aria-hidden="true">
                <g stroke="white" strokeWidth="1.1" strokeLinejoin="round">
                  {[38, 21, 4].map((y, i) => (
                    <path
                      key={y}
                      transform={`translate(0 ${y})`}
                      d="M8 27 Q5 25 8 23L50 1Q54 -1 58 1L101 23Q105 25 101 27L58 50Q54 52 50 50Z"
                      fill="white"
                      fillOpacity={0.08 + 0.065 * i}
                      strokeOpacity={0.32 + 0.1 * i}
                    />
                  ))}
                </g>
              </svg>
            ) : (
              <span className="stat-icon">
                <Icon size={22} strokeWidth={2} />
              </span>
            )}
          </button>
        )
      })}
    </div>
  )
}

const explanations: Record<Status, string> = {
  running: '담당 에이전트가 실행 중이거나 선택한 모델이 결과를 검토하고 있습니다.',
  waiting: '실행 자리가 비거나 폴더 잠금이 풀리거나, 선행 업무가 완료되기를 기다립니다.',
  review: '결과 검토, 명령 승인 또는 추가 답변이 필요합니다.',
  done: '직접 검토했거나 자동 완료한 업무와, 기존 Codex·Claude Code 세션에서 응답이 끝난 업무입니다.',
  history: '다른 곳에서 연 세션으로, 실행 상태를 확정할 수 없습니다.',
  stopped: '오류나 취소, 연결 종료로 멈췄습니다. 기록을 확인한 뒤 다시 요청하세요.',
}
function CountGuide({ tasks, close }: { tasks: Task[]; close: () => void }) {
  return (
    <Modal title="업무 집계 기준" onClose={close}>
      <div className="count-guide">
        <p>
          현재 목록 범위에서 세션 하나를 업무 한 건으로 셉니다. 같은 세션에 보낸 후속 요청은 기존 업무의
          상태를 바꿉니다.
        </p>
        {(Object.keys(explanations) as Status[]).map((status) => (
          <div key={status}>
            <strong className={status}>
              {statusNames[status]} · {tasks.filter((t) => t.status === status).length}
            </strong>
            <span>{explanations[status]}</span>
          </div>
        ))}
        <p>
          전체 건수에는 기록과 중단도 포함됩니다. 다른 Codex 창에서 진행 중인 작업과 권한 요청은 해당 창에서
          확인하세요.
        </p>
      </div>
    </Modal>
  )
}

type ListProps = {
  tasks: Task[]
  state: BoardState
  filter: Filter
  onFilter: (f: Filter) => void
  search: string
  setSearch: (value: string) => void
  open: (id: string) => void
  starred: string[]
  toggle: (id: string) => void
  view: View
  rename: (id: string) => void
  remove: (id: string) => void
  showHidden: () => void
}
export function TaskList({
  tasks,
  state,
  filter,
  onFilter,
  search,
  setSearch,
  open,
  starred,
  toggle,
  view,
  rename,
  remove,
  showHidden,
}: ListProps) {
  const [order, setOrder] = useState('newest')
  const [page, setPage] = useState(0)
  useEffect(() => setPage(0), [filter])
  const [guide, setGuide] = useState(false)
  const perPage = 15
  const list = tasks.filter(
    (t) =>
      (filter === 'all' || filter === t.status) &&
      [t.title, t.originalTitle, t.cwd, state.aliases?.[t.cwd], t.model, t.info]
        .join(' ')
        .toLowerCase()
        .includes(search.trim().toLowerCase())
  )
  list.sort((a, b) =>
    order === 'old'
      ? a.updated - b.updated
      : order === 'project'
        ? a.cwd.localeCompare(b.cwd, 'ko') || b.updated - a.updated
        : order === 'status'
          ? ['review', 'running', 'waiting', 'stopped', 'done', 'history'].indexOf(a.status) -
            ['review', 'running', 'waiting', 'stopped', 'done', 'history'].indexOf(b.status)
          : b.updated - a.updated
  )
  const pages = Math.ceil(list.length / perPage)
  const current = Math.min(Math.max(0, pages - 1), page)
  const go = (i: number) => {
    setPage(i)
    document.getElementById('table')?.scrollIntoView({ block: 'nearest' })
  }
  const filterable = !['review', 'waiting'].includes(view)
  return (
    <section className="task-list" id="table">
      <div className="tool-row">
        <h2>
          업무 목록 <span>{list.length}</span>
          <button
            className="icon mini guide-btn"
            aria-label="업무 집계 기준"
            title="업무 집계 기준"
            onClick={() => setGuide(true)}
          >
            <CircleHelp size={15} />
          </button>
          {!!state.hiddenTasks?.length && (
            <button type="button" className="text-btn show-hidden" onClick={showHidden}>
              숨긴 업무 {state.hiddenTasks.length}
            </button>
          )}
        </h2>
        {guide && <CountGuide tasks={tasks} close={() => setGuide(false)} />}
        <label className="search">
          <Search size={17} />
          <input
            type="search"
            id="search"
            aria-label="업무 검색"
            placeholder="업무, 프로젝트 검색"
            value={search}
            onChange={(e) => {
              setPage(0)
              setSearch(e.target.value)
            }}
          />
          {!search && <kbd>/</kbd>}
        </label>
        {filterable && (
          <label className={'tool-select ' + (filter !== 'all' ? 'filtered' : '')}>
            <ListFilter size={16} />
            <select
              value={filter}
              aria-label="상태 필터"
              onChange={(e) => {
                setPage(0)
                onFilter(e.target.value as Filter)
              }}
            >
              <option value="all">전체 상태</option>
              {Object.entries(statusNames).map(([key, label]) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
            </select>
            <ChevronDown size={14} />
          </label>
        )}
        <label className="tool-select">
          <ArrowDownUp size={15} />
          <select
            value={order}
            aria-label="업무 정렬"
            onChange={(e) => {
              setPage(0)
              setOrder(e.target.value)
            }}
          >
            <option value="newest">최신순</option>
            <option value="old">오래된순</option>
            <option value="project">프로젝트순</option>
            <option value="status">상태순</option>
          </select>
          <ChevronDown size={14} />
        </label>
      </div>
      <div className="task-grid table-head">
        <span />
        <span>업무명</span>
        <span>프로젝트</span>
        <span>상태</span>
        <span>모델 · 추론</span>
        <span>업데이트</span>
        <span />
      </div>
      {list.slice(current * perPage, (current + 1) * perPage).map((t) => (
        <div className="task-grid table-row" key={t.id}>
          <button
            className={'star icon ' + (starred.includes(t.id) ? 'marked' : '')}
            aria-label={t.title + ' 즐겨찾기'}
            aria-pressed={starred.includes(t.id)}
            onClick={() => toggle(t.id)}
          >
            <Star size={16} />
          </button>
          <button className="open-task" onClick={() => open(t.id)} title={t.title}>
            <span>{t.title}</span>
            {['waiting', 'review', 'running', 'stopped'].includes(t.status) && t.info && (
              <small>
                <CornerDownRight size={12} />
                {t.info}
              </small>
            )}
          </button>
          <div className="cell-project" title={t.cwd}>
            <FolderIcon cwd={t.cwd} size={16} />
            <span>{projectName(t.cwd, state)}</span>
          </div>
          <div className="cell-state">
            <Badge task={t} />
          </div>
          <div className="cell-model" title={t.model}>
            <span>{modelName(t.model)}</span>
            {t.reviewer && <small title={'독립 검토 · ' + modelName(t.reviewer.model)}>+1</small>}
            {t.effort && <small>{efforts[t.effort] || t.effort}</small>}
          </div>
          <time title={dt(t.updated)}>{ago(t.updated, state.now)}</time>
          <ChevronRight className="chevron" size={16} />
          <RowMenu
            kind="업무"
            name={t.title}
            hint={t.originalTitle ? '원래 이름 · ' + t.originalTitle : t.title}
            className="task-more"
            disabled={!state.connected}
            rename={() => rename(t.id)}
            remove={() => remove(t.id)}
          />
        </div>
      ))}
      {!list.length && (
        <div className="empty">
          {state.connecting ? (
            <Loader size={30} className="spin" />
          ) : view === 'review' ? (
            <CheckCheck size={31} />
          ) : (
            <Folders size={30} />
          )}
          <strong>
            {state.connecting
              ? '세션을 불러오고 있습니다'
              : search
                ? '검색 결과가 없습니다'
                : view === 'review'
                  ? '검토할 업무가 없습니다'
                  : view === 'stars'
                    ? '즐겨찾기가 비어 있습니다'
                    : filter === 'waiting' || view === 'waiting'
                      ? '대기 중인 업무가 없습니다'
                      : '표시할 업무가 없습니다'}
          </strong>
          {view === 'stars' && !search ? <p>업무명 앞의 별을 눌러 자주 쓰는 세션을 모아보세요.</p> : null}
          {(filter !== 'all' || search) && (
            <button
              className="text-btn"
              onClick={() => {
                setPage(0)
                setSearch('')
                onFilter('all')
              }}
            >
              필터 초기화
            </button>
          )}
        </div>
      )}
      {list.length > 0 && (
        <div className="pager">
          <span>
            전체 {list.length}개 중 {current * perPage + 1}–{Math.min(list.length, (current + 1) * perPage)}개
          </span>
          {pages > 1 && (
            <>
              <button
                className="icon"
                aria-label="이전 페이지"
                disabled={current === 0}
                onClick={() => go(current - 1)}
              >
                <ChevronRight size={15} className="back" />
              </button>
              {Array.from({ length: pages }, (_, i) => i)
                .filter((i) => Math.abs(i - current) < 3 || i === 0 || i === pages - 1)
                .map((i) => (
                  <button key={i} className={current === i ? 'active' : ''} onClick={() => go(i)}>
                    {i + 1}
                  </button>
                ))}
              <button
                className="icon"
                aria-label="다음 페이지"
                disabled={current === pages - 1}
                onClick={() => go(current + 1)}
              >
                <ChevronRight size={15} />
              </button>
            </>
          )}
        </div>
      )}
    </section>
  )
}
