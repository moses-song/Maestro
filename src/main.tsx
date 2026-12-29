import { useCallback, useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { AlertCircle, CalendarDays, CheckCircle2, Plus, RefreshCw } from 'lucide-react'
import 'pretendard/dist/web/variable/pretendardvariable.css'
import './style.css'
import './controls.css'
import type { BoardState } from './types.ts'
import { api, setAccountScope, errorOf, projectName, dt, type Report } from './common.tsx'
import { CreateForm, HiddenTasks, RenameForm, RenameTaskForm } from './Forms.tsx'
import { AccountPanel, SettingsForm } from './Controls.tsx'
import { Detail } from './Detail.tsx'
import { Sidebar, Summary, TaskList, type View, type Filter } from './Dashboard.tsx'

const appBridge = (window as Window & { chrome?: { webview?: { postMessage: (value: string) => void } } })
  .chrome?.webview
const blank: BoardState = {
  connected: false,
  connecting: true,
  now: Date.now(),
  error: '',
  synced: 0,
  models: [],
  tasks: [],
  projects: [],
  home: '',
  settings: { parallel: 2, review: 'always', skill: true },
}
const titles = { all: '업무 대시보드', review: '검토함', waiting: '대기열', stars: '즐겨찾기' }
const narrowWindow = window.matchMedia('(max-width: 960px)')

function App() {
  const [state, setState] = useState<BoardState>(blank)
  const [view, setView] = useState<View>('all')
  const [project, setProject] = useState('')
  const [filter, setFilter] = useState<Filter>('all')
  const [search, setSearch] = useState('')
  const [modal, setModal] = useState<
    'create' | 'settings' | 'memory' | 'project' | 'rename' | 'rename-task' | 'hidden' | null
  >(null)
  const [renaming, setRenaming] = useState('')
  const [account, showAccount] = useState(false)
  const previousScope = useRef<string | undefined>(undefined)
  const [selected, setSelected] = useState('')
  const [narrow, setNarrow] = useState(narrowWindow.matches)
  const [drawer, setDrawer] = useState(false)
  const [collapsed, setCollapsed] = useState(false)
  const compact = narrow ? !drawer : collapsed
  const [refreshing, setRefreshing] = useState(false)
  const [toast, setToast] = useState<{ text: string; error?: boolean }>()
  const [starred, setStarred] = useState<string[]>(() =>
    JSON.parse(localStorage.getItem('maestro-stars') ?? localStorage.getItem('relay-stars') ?? '[]')
  )
  const [tick, setTick] = useState(0)
  const timer = useRef<number | undefined>(undefined)
  const request = useRef(0)
  const current = useRef('')
  current.current = selected
  const report: Report = useCallback((text, error) => {
    clearTimeout(timer.current)
    setToast({ text, error })
    timer.current = window.setTimeout(() => setToast(undefined), 4000)
  }, [])
  const updated = useCallback(async () => {
    const seq = ++request.current
    try {
      const result = await api<BoardState>('state')
      if (seq === request.current) {
        setAccountScope(result.scope)
        if (!result.connecting && previousScope.current && result.scope !== previousScope.current) {
          setSelected('')
          setModal(null)
          setProject('')
          setView('all')
          setSearch('')
          setFilter('all')
        }
        if (!result.connecting) previousScope.current = result.scope
        setState(result)
      }
    } catch {
      if (seq === request.current)
        setState((v) => ({
          ...v,
          connected: false,
          connecting: false,
          error: 'Maestro 로컬 서버와 연결이 끊겼습니다.',
        }))
    }
  }, [])
  useEffect(() => {
    const events = new EventSource('/events')
    void updated()
    events.onmessage = (e) => {
      const msg = JSON.parse(e.data)
      if (msg.refresh) void updated()
      if (msg.ids.includes(current.current)) setTick((x) => x + 1)
    }
    events.onerror = () => void updated()
    let last = 0
    const onFocus = () => {
      if (Date.now() - last > 2000) {
        last = Date.now()
        void api('sync', {})
          .then(updated)
          .catch(() => {})
      }
      void updated()
      setTick((v) => v + 1)
    }
    window.addEventListener('focus', onFocus)
    return () => {
      events.close()
      window.removeEventListener('focus', onFocus)
    }
  }, [updated])
  useEffect(() => {
    const onResize = (event: MediaQueryListEvent) => {
      setNarrow(event.matches)
      setDrawer(false)
    }
    narrowWindow.addEventListener('change', onResize)
    return () => narrowWindow.removeEventListener('change', onResize)
  }, [])
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (selected || modal || account) return
      if (e.key === 'Escape') setDrawer(false)
      if (e.key === '/' && !/input|textarea|select/i.test((e.target as Element).tagName)) {
        e.preventDefault()
        document.getElementById('search')?.focus()
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [selected, modal, account])
  const refresh = async () => {
    setRefreshing(true)
    try {
      await api('sync', {})
      await updated()
      setTick((v) => v + 1)
    } catch (e) {
      report(errorOf(e), true)
    } finally {
      setRefreshing(false)
    }
  }
  function select(v: View, cwd = '') {
    setView(v)
    setProject(cwd)
    setFilter('all')
    setSearch('')
    setDrawer(false)
    window.scrollTo({ top: 0 })
  }
  const removeProject = async (cwd: string) => {
    try {
      await api('project-remove', { cwd })
      if (project === cwd) select('all')
      await updated()
      report('목록에서 제거했습니다. 폴더와 대화 기록은 그대로 있습니다.')
    } catch (e) {
      report(errorOf(e), true)
    }
  }
  const removeTask = async (id: string) => {
    try {
      await api('task-remove', { id })
      await updated()
      report('목록에서 제거했습니다. 숨긴 업무에서 복원할 수 있습니다.')
    } catch (e) {
      report(errorOf(e), true)
    }
  }
  const toggle = (id: string) => {
    const list = starred.includes(id) ? starred.filter((item) => item !== id) : [...starred, id]
    localStorage.setItem('maestro-stars', JSON.stringify(list))
    setStarred(list)
  }
  const tasks = state.tasks.filter(
    (t) =>
      view === 'all' ||
      (view === 'project' ? t.cwd === project : view === 'stars' ? starred.includes(t.id) : t.status === view)
  )
  const t = state.tasks.find((v) => v.id === selected)
  const renamed = modal === 'rename-task' ? state.tasks.find((v) => v.id === renaming) : undefined
  const form = {
    state,
    account: () => showAccount(true),
    updated,
    report,
    project,
    selectProject: (cwd: string) => select('project', cwd),
    selectTask: setSelected,
    close: () => setModal(null),
  }
  const title = view === 'project' ? projectName(project, state) : titles[view]
  return (
    <div className={`app ${compact ? 'collapsed' : ''} ${drawer ? 'drawer' : ''}`}>
      {drawer && <button className="scrim" aria-label="사이드바 닫기" onClick={() => setDrawer(false)} />}
      <Sidebar
        state={state}
        view={view}
        project={project}
        starred={state.tasks.filter((t) => starred.includes(t.id)).map((t) => t.id)}
        select={select}
        collapsed={compact}
        toggle={() => (narrow ? setDrawer(!drawer) : setCollapsed(!collapsed))}
        showAccount={() => {
          setDrawer(false)
          showAccount(true)
        }}
        showMemory={() => {
          setDrawer(false)
          setModal('memory')
        }}
        showSettings={() => {
          setDrawer(false)
          setModal('settings')
        }}
        renameProject={(cwd) => {
          setDrawer(false)
          setRenaming(cwd)
          setModal('rename')
        }}
        removeProject={removeProject}
        addProject={() => {
          setDrawer(false)
          if (state.demo) return report('체험 모드에서는 예시 프로젝트만 사용합니다.')
          setModal('project')
        }}
      />
      <main>
        <div className="content">
          <header>
            <div className="page-title">
              <h1 title={project || title}>{title}</h1>
              <p>
                {view === 'project' ? (
                  project
                ) : (
                  <>
                    <CalendarDays size={15} />
                    {new Date(state.now).toLocaleDateString('ko-KR', { dateStyle: 'full' })}
                  </>
                )}
              </p>
            </div>
            <div className="head-actions">
              {state.desktop && appBridge && (
                <button
                  type="button"
                  className="secondary home-switch"
                  onClick={() => appBridge.postMessage('home')}
                >
                  시작 화면
                </button>
              )}
              <button
                className="sync"
                title={state.synced ? dt(state.synced) + ' 동기화' : '새로고침'}
                aria-label="새로고침"
                onClick={refresh}
                disabled={refreshing || state.connecting}
              >
                <RefreshCw className={refreshing || state.connecting ? 'spin' : ''} size={16} />
                <span>새로고침</span>
              </button>
              <button className="primary new" disabled={!state.connected} onClick={() => setModal('create')}>
                <Plus size={19} />새 업무
              </button>
            </div>
          </header>
          {state.demo && (
            <div className="banner">
              <AlertCircle size={18} />
              체험 모드 · 예시 업무로 둘러보는 중입니다. 실제 에이전트 호출이나 업무 저장은 없습니다.
            </div>
          )}
          {state.error && (
            <div className="banner">
              <AlertCircle size={18} />
              {state.error}
              <button onClick={() => showAccount(true)}>계정 연결</button>
            </div>
          )}
          {state.memory?.pressure && (
            <div className="banner">
              <AlertCircle size={18} />
              메모리 {state.memory.percent}% 사용 중 · 새 업무가 대기합니다.
              <button onClick={() => setModal('memory')}>메모리 관리</button>
            </div>
          )}
          {['all', 'project', 'stars'].includes(view) && (
            <Summary tasks={tasks} choose={(v) => setFilter(v === filter ? 'all' : v)} filter={filter} />
          )}
          <TaskList
            key={view + project}
            {...{ tasks, state, filter, search, setSearch, starred, toggle, view }}
            onFilter={setFilter}
            open={setSelected}
            rename={(id) => {
              setRenaming(id)
              setModal('rename-task')
            }}
            remove={(id) => void removeTask(id)}
            showHidden={() => setModal('hidden')}
          />
        </div>
      </main>
      {(modal === 'settings' || modal === 'memory') && (
        <SettingsForm {...form} initial={modal === 'memory' ? 'memory' : undefined} />
      )}
      {modal === 'rename' && <RenameForm {...form} cwd={renaming} />}
      {renamed && <RenameTaskForm {...{ report, updated }} task={renamed} close={form.close} />}
      {modal === 'hidden' && <HiddenTasks {...{ state, report, updated }} close={form.close} />}
      {(modal === 'create' || modal === 'project') && (
        <CreateForm {...form} onlyProject={modal === 'project'} />
      )}
      {t && (
        <Detail
          key={t.id}
          {...{ state, t, report, updated, tick }}
          open={setSelected}
          account={() => showAccount(true)}
          close={() => setSelected('')}
        />
      )}
      {account && (
        <AccountPanel state={state} report={report} updated={updated} close={() => showAccount(false)} />
      )}
      {toast && !modal && !t && (
        <div className={'toast ' + (toast.error ? 'bad' : '')} role="status">
          {toast.error ? <AlertCircle size={17} /> : <CheckCircle2 size={17} />}
          {toast.text}
        </div>
      )}
    </div>
  )
}
createRoot(document.getElementById('root')!).render(<App />)
