import { useEffect, useState, useRef, useLayoutEffect, useCallback, memo, type ReactNode } from 'react'
import Markdown, { defaultUrlTransform } from 'react-markdown'
import { FileTools, FileList, FileMenu, InlineFile, fileFor } from './FileLinks.tsx'
import gfm from 'remark-gfm'
import {
  ArrowUp,
  Bug,
  Check,
  CheckCheck,
  ChevronDown,
  ClipboardCheck,
  Copy as CopyGlyph,
  FileDiff,
  FileCheck2,
  UsersRound,
  History as HistoryIcon,
  LoaderCircle,
  MessageSquareText,
  Square,
  Terminal,
  UserRound,
  X,
} from 'lucide-react'
import {
  agentNames,
  approvalKinds,
  type Approval,
  type BoardState,
  type History,
  type Live,
  type Message,
  type Task,
  type Prompt,
  type Options,
} from './types.ts'
import { Roles, Attach } from './Controls.tsx'
import { Results, Findings } from './Results.tsx'
import {
  ago,
  api,
  Badge,
  dt,
  errorOf,
  FolderIcon,
  folderName,
  Modal,
  ModelFields,
  pickOptions,
  modelName,
  efforts,
  usePending,
  type Report,
} from './common.tsx'

const RichText = memo(({ text, files }: { text: string; files?: Message['files'] }) => (
  <div className="rich">
    <Markdown
      remarkPlugins={[gfm]}
      urlTransform={(url) => (fileFor(files, url) ? url : defaultUrlTransform(url))}
      components={{
        a: ({ href, children }) => {
          const file = fileFor(files, href)
          if (file) return <InlineFile file={file}>{children}</InlineFile>
          return href && /^https?:\/\//i.test(href) ? (
            <a href={href} rel="noopener noreferrer" target="_blank">
              {children}
            </a>
          ) : (
            <code>{children}</code>
          )
        },
        img: ({ src, alt }) => {
          const file = fileFor(files, typeof src === 'string' ? src : undefined)
          return file ? (
            <InlineFile file={file}>{alt || file.path}</InlineFile>
          ) : (
            <span>[이미지 · {alt || '첨부 파일'}]</span>
          )
        },
        table: ({ children }) => (
          <div className="table-over">
            <table>{children}</table>
          </div>
        ),
      }}
    >
      {text.replace(/\[\[(?:MAESTRO|RELAY):(INPUT|BLOCKED)\]\]\s*$/, '')}
    </Markdown>
  </div>
))

function Copy({ text }: { text: string }) {
  const [ok, setOk] = useState(false)
  return (
    <button
      title="복사"
      className="icon mini"
      onClick={async () => {
        await navigator.clipboard.writeText(text)
        setOk(true)
        setTimeout(() => setOk(false), 1500)
      }}
    >
      {ok ? <Check size={14} /> : <CopyIcon />}
    </button>
  )
}
function CopyIcon() {
  return <CopyGlyph size={14} />
}
export function MessageRow({ m, author }: { m: Message; author: string }) {
  if (m.role === 'action' || m.role === 'change')
    return (
      <div className="change-entry">
        <FileList files={m.files} />
        <details className="activity">
          <summary>
            {m.role === 'action' ? <Terminal size={15} /> : <FileDiff size={15} />}
            <span>{m.role === 'change' && m.files?.length ? '변경 내역 보기' : m.text}</span>
            <ChevronDown size={15} />
          </summary>
          <pre>{m.detail}</pre>
        </details>
      </div>
    )
  if (m.role === 'progress')
    return (
      <div className="progress-line">
        <span />
        {m.text}
      </div>
    )
  const agent = m.role === 'agent'
  return (
    <article className={agent ? 'answer' : 'question'}>
      <div className="byline">
        {agent ? (
          <span className="codex-dot">
            <Terminal size={14} />
          </span>
        ) : (
          <UserRound size={15} />
        )}
        {agent ? author : '나'}
        {m.time && <time title={dt(m.time)}>{ago(m.time)}</time>}
        <Copy text={m.text} />
      </div>
      {agent ? (
        <>
          <RichText text={m.text} files={m.files} />
          <FileList files={m.files} />
        </>
      ) : (
        <div className="prompt-text">{m.text}</div>
      )}
    </article>
  )
}
function Request({
  request,
  submit,
  disabled,
}: {
  request: Approval
  submit: (payload: object) => void
  disabled: boolean
}) {
  const [answers, set] = useState<Record<string, string>>({})
  return (
    <div className="approval">
      <strong>
        {request.kind === 'questions' ? '답변 요청' : approvalKinds[request.kind] + ' · 직접 확인'}
      </strong>
      {request.risk && <p className="approval-risk">{request.risk}</p>}
      {request.reason && <p>요청 설명 · {request.reason}</p>}
      {request.detail && <pre>{request.detail}</pre>}
      {request.kind === 'questions' ? (
        <>
          {request.questions?.map((q) => (
            <div key={q.id} className="field">
              <span>{q.question}</span>
              <div className="chips">
                {q.options?.map((opt) => (
                  <button
                    title={opt.description}
                    key={opt.label}
                    className={answers[q.id] === opt.label ? 'primary' : 'secondary'}
                    onClick={() => set({ ...answers, [q.id]: opt.label })}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
              <input
                aria-label={q.header}
                value={answers[q.id] || ''}
                onChange={(e) => set({ ...answers, [q.id]: e.target.value })}
                placeholder="답변 입력"
              />
            </div>
          ))}
          <button
            disabled={disabled || request.questions?.some((q) => !answers[q.id]?.trim())}
            className="primary"
            onClick={() => submit({ answers })}
          >
            답변 보내기
          </button>
        </>
      ) : (
        <div className="chips">
          <button disabled={disabled} className="secondary" onClick={() => submit({ decision: 'decline' })}>
            <X size={15} />
            거절
          </button>
          <button disabled={disabled} className="primary" onClick={() => submit({ decision: 'accept' })}>
            <Check size={15} />
            {request.kind === 'permissions' ? '이번 턴만 허용' : '이번만 허용'}
          </button>
        </div>
      )}
    </div>
  )
}

function merge(base: Message[], more: Message[]) {
  const map = new Map<string, Message>()
  for (const m of [...base, ...more]) map.set(m.turnId + '-' + m.id, m)
  return [...map.values()]
}
const empty: Live = { messages: [], approvals: [], diff: '' }
export function Detail({
  state,
  t,
  close,
  report,
  updated,
  tick,
  open,
  account,
}: {
  state: BoardState
  t: Task
  close: () => void
  report: Report
  updated: () => Promise<void>
  tick: number
  open: (id: string) => void
  account: () => void
}) {
  const { id } = t
  const [options, setOptions] = useState(() => pickOptions(state.models, t))
  const [text, setText] = useState(() => sessionStorage.getItem('draft-' + id) || '')
  const [team, setTeam] = useState(false)
  const [steerId, setSteerId] = useState('')
  const [saveError, setSaveError] = useState('')
  const [saving, setSaving] = useState(false)
  const saves = useRef(Promise.resolve())
  function changeOptions(value: Options) {
    setSteerId('')
    setOptions(value)
    if ((value.agent || 'codex') !== (t.agent || 'codex')) return
    setSaving(true)
    setSaveError('')
    const current = saves.current
      .then(async () => {
        await api('task-options', { id, ...value })
      })
      .catch((e) => {
        if (current === saves.current) setSaveError(errorOf(e))
      })
    saves.current = current
    void current.then(() => {
      if (current === saves.current) setSaving(false)
    })
  }
  const [files, setFiles] = useState<NonNullable<Prompt['attachments']>>([])
  const handoff = (t.agent || 'codex') !== (options.agent || 'codex')
  const author = agentNames[t.agent || 'codex']
  const [history, setHistory] = useState<History>({ data: [], more: null })
  const [live, setLive] = useState<Live>(empty)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [tab, setTab] = useState<'chat' | 'files' | 'activity' | 'reports'>('chat')
  const scroller = useRef<HTMLDivElement>(null)
  const composer = useRef<HTMLTextAreaElement>(null)
  const follow = useRef(true)
  const older = useRef(0)
  const { pending, perform, error } = usePending(report)
  const running = t.status === 'running' || !!t.needsInput
  const canSteer = running && t.started && t.agent !== 'claude' && !t.checking && !t.needsInput
  const before = t.work?.stage === 'before'
  const awaitingReply = before || t.findings?.some((f) => f.code === 'question' || f.code === 'blocked')
  const waiting = t.status === 'waiting'
  const held = t.status === 'stopped' && t.writerBlocked && t.queued && t.requestId
  const active = running || waiting
  const steering = !!(canSteer && steerId && steerId === t.requestId)
  const reserving = active && !steering
  const currentOptions = pickOptions(state.models, { ...t, preferred: undefined })
  const canSend =
    !!text.trim() &&
    !pending &&
    !saving &&
    state.connected &&
    (steering ||
      (!(handoff && (before || active)) &&
        state.models.some((m) => m.id === options.model) &&
        (!reserving || (!t.next && !!t.requestId))))
  const load = useCallback(
    async (cursor?: string) => {
      setLoading(true)
      setLoadError('')
      try {
        const page = await api<History>(
          `history?id=${id}` + (cursor ? '&cursor=' + encodeURIComponent(cursor) : '')
        )
        if (cursor) older.current = scroller.current?.scrollHeight || 0
        setHistory((prev) => (cursor ? { data: merge(page.data, prev.data), more: page.more } : page))
      } catch (e) {
        setLoadError(errorOf(e))
      } finally {
        setLoading(false)
      }
    },
    [id]
  )
  useEffect(() => {
    void load()
  }, [load, t.threadId, t.updated, t.status, t.lastTurn, running])
  useEffect(() => {
    if (!running) {
      setLive(empty)
      return
    }
    let valid = true
    void api<Live>('live?id=' + id)
      .then((data) => {
        if (valid) setLive(data)
      })
      .catch(() => {})
    return () => {
      valid = false
    }
  }, [id, running, t.needsInput, tick])
  useEffect(() => {
    if (text) sessionStorage.setItem('draft-' + id, text)
    else sessionStorage.removeItem('draft-' + id)
  }, [id, text])
  useLayoutEffect(() => {
    const el = scroller.current
    if (!el) return
    if (tab === 'reports') {
      el.scrollTop = 0
      return
    }
    if (older.current) {
      el.scrollTop += el.scrollHeight - older.current
      older.current = 0
    } else if (follow.current) el.scrollTop = el.scrollHeight
  }, [history, live, tab, loading, running, t.status])
  const all = merge(history.data, live.messages)
  const visible = all.filter((m) =>
    tab === 'chat'
      ? ['user', 'agent', 'progress'].includes(m.role)
      : tab === 'files'
        ? m.role === 'change'
        : m.role === 'action'
  )
  const action = (method: string, params: object = {}, then?: () => void) =>
    void perform(async () => {
      await api(method, { id, ...params })
      then?.()
      await updated()
    })
  const send = () => {
    if (!canSend) return
    if (handoff && !active) {
      void perform(async () => {
        const result = await api<{ id: string }>('handoff', { id, text, attachments: files, ...options })
        sessionStorage.removeItem('draft-' + id)
        await updated()
        open(result.id)
      })
      return
    }
    action(
      steering ? 'steer' : reserving ? 'reserve' : 'send',
      steering
        ? { text, requestId: t.requestId }
        : { text, ...options, attachments: files, requestId: t.requestId },
      () => {
        setSteerId('')
        setTeam(false)
        setFiles([])
        setText('')
        follow.current = true
        setTab('chat')
      }
    )
  }
  const tabs: Array<['chat' | 'files' | 'activity' | 'reports', ReactNode, string]> = [
    ['chat', <MessageSquareText size={15} />, '대화'],
    ['files', <FileDiff size={15} />, '파일 변경'],
    ['activity', <HistoryIcon size={15} />, '실행 기록'],
    ['reports', <FileCheck2 size={15} />, '결과·정리'],
  ]
  return (
    <FileTools task={t} platform={state.platform}>
      <Modal title="업무 상세" wide onClose={close}>
        <div className="task-head">
          <div className="task-meta">
            <FolderIcon cwd={t.cwd} />
            <span title={t.cwd}>{folderName(t.cwd)}</span>
            <Badge task={t} />
            <small>
              {author}
              {t.reviewer ? ' → ' + agentNames[t.reviewer.agent] : ''}
              {active &&
                t.approvalMode &&
                (t.approvalMode === 'delegate' ? ' · 나 대신 승인' : ' · 직접 승인')}
            </small>
          </div>
          <h2 title={t.title}>{t.title}</h2>
          {!!t.continuedFrom?.length && (
            <div className="continuation-note">
              Codex 원본은 그대로 두고, 이전 대화 기록을 이어받은 Maestro 세션에서 진행합니다.
            </div>
          )}
          <div className="head-path">
            <span title={t.cwd}>{t.cwd}</span>
            <Copy text={t.cwd} />
            <FileMenu target={{ kind: 'project' }} className="explore-button" />
          </div>
        </div>
        <div className="tabs">
          {tabs.map(([k, icon, label]) => (
            <button
              className={tab === k ? 'active' : ''}
              key={k}
              onClick={() => {
                follow.current = true
                setTab(k)
              }}
            >
              {icon}
              {label}
            </button>
          ))}
        </div>
        <div
          className="conversation"
          ref={scroller}
          onScroll={(e) => {
            const el = e.currentTarget
            follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 85
          }}
        >
          {tab === 'reports' ? (
            <Results
              task={t}
              updated={updated}
              report={report}
              files={all
                .slice()
                .reverse()
                .flatMap((m) => m.files || [])}
            />
          ) : (
            <>
              {history.more && (
                <button
                  className="secondary earlier"
                  disabled={loading}
                  onClick={() => void load(history.more!)}
                >
                  이전 기록 불러오기
                </button>
              )}
              {loading && <LoaderCircle className="spin centered" size={18} />}
              {!!loadError && !running && (
                <div className="inline-error">
                  {loadError}{' '}
                  <button className="text-btn" onClick={() => void load()}>
                    다시 시도
                  </button>
                </div>
              )}
              {!loading &&
                !visible.length &&
                !loadError &&
                !t.queued &&
                !running &&
                !(tab === 'activity' && t.approvalLog?.length) && (
                  <div className="muted centered">
                    {tab === 'files'
                      ? '불러온 기록에 파일 변경이 없습니다.'
                      : tab === 'activity'
                        ? '불러온 기록에 명령 실행이 없습니다.'
                        : '표시할 대화가 없습니다.'}
                  </div>
                )}
              {visible.map((m) => (
                <MessageRow key={m.turnId + m.id} m={m} author={author} />
              ))}
              {tab === 'activity' && !!t.approvalLog?.length && (
                <details className="approval-log" open>
                  <summary>승인 기록 · 최근 {t.approvalLog.length}건</summary>
                  {t.approvalLog.map(({ at, kind, result, reason }, i) => (
                    <div key={at + '-' + i}>
                      <strong className={result}>
                        {
                          {
                            delegated: '대리 승인',
                            accepted: '직접 승인',
                            declined: '직접 거절',
                            blocked: '차단',
                          }[result]
                        }
                      </strong>
                      <span>
                        {approvalKinds[kind]} · {reason}
                      </span>
                      <time>{dt(at)}</time>
                    </div>
                  ))}
                </details>
              )}
              {tab === 'files' && live.diff && (
                <details className="activity">
                  <summary>이번 작업 전체 변경 내역</summary>
                  <pre>{live.diff}</pre>
                </details>
              )}
              {tab === 'chat' && t.queued && !t.started && (
                <div className="pending-message">
                  <b>
                    {waiting
                      ? '대기 중인 지시'
                      : running
                        ? '보내는 중'
                        : before
                          ? '확인할 지시'
                          : '보류된 지시'}
                  </b>
                  <p>{t.queued.text}</p>
                  {t.queued.after && (
                    <span>선행 업무 · {state.tasks.find((a) => a.id === t.queued?.after)?.title}</span>
                  )}
                  {t.status === 'stopped' && (
                    <>
                      {held && (
                        <span>
                          {modelName(t.queued.model)} ·{' '}
                          {efforts[t.queued.effort] || t.queued.effort || '기본'} ·{' '}
                          {t.queued.access === 'read-only' ? '읽기 전용' : '폴더 수정'} · 첨부{' '}
                          {t.queued.attachments?.length || 0}개
                        </span>
                      )}
                      <div className="chips held-actions">
                        {held && (
                          <button
                            type="button"
                            className="primary"
                            disabled={
                              pending || saving || !state.connected || !!text.trim() || !!files.length
                            }
                            onClick={() =>
                              action('retry-writer', { requestId: t.requestId }, () => {
                                follow.current = true
                                setTab('chat')
                              })
                            }
                          >
                            보류된 지시 다시 보내기
                          </button>
                        )}
                        <button
                          type="button"
                          className="text-btn"
                          disabled={pending || !!text.trim() || !!files.length}
                          onClick={() => {
                            const {
                              text,
                              attachments,
                              model,
                              effort,
                              access,
                              agent,
                              reviewer,
                              approvalMode,
                            } = t.queued!
                            setText(text)
                            setFiles(attachments || [])
                            if (held) changeOptions({ model, effort, access, agent, reviewer, approvalMode })
                            composer.current?.focus()
                          }}
                        >
                          {held ? '불러와 수정' : '입력창에 복사'}
                        </button>
                      </div>
                    </>
                  )}
                </div>
              )}
              {running && !t.needsInput && (
                <div className="working">
                  <LoaderCircle size={15} className="spin" />
                  {t.info}
                </div>
              )}
              {tab === 'chat' && (
                <Findings
                  t={t}
                  choose={(s) => {
                    setText((v) => (v ? v + '\n' + s : s))
                    composer.current?.focus()
                  }}
                />
              )}
            </>
          )}
        </div>
        <div className="sheet-bottom">
          {live.approvals.map((req) => (
            <Request
              key={req.id}
              request={req}
              disabled={pending}
              submit={(params) => action('resolve', { request: req.id, ...params })}
            />
          ))}
          {held ? (
            <div className="continuation-note" role="status">
              <strong>{t.info}</strong>
              다시 보낼 때 원본이 계속 잠겨 있으면 마지막 완료 기록을 새 Codex 세션에 이어받습니다.
            </div>
          ) : (
            t.status === 'stopped' && (
              <div className="inline-error">
                <Bug size={15} />
                {t.info}
              </div>
            )
          )}
          <div className="task-actions">
            <span>
              {held
                ? '대화 탭에서 보류된 지시를 확인하세요.'
                : t.status === 'stopped'
                  ? '기록 확인 후 다시 요청할 수 있습니다.'
                  : t.info || 'Codex 세션'}
            </span>
            {running || waiting ? (
              <button className="stop secondary" disabled={pending} onClick={() => action('cancel')}>
                <Square size={13} />
                {waiting ? '대기 취소' : '중단'}
              </button>
            ) : t.status === 'review' && awaitingReply ? (
              <button className="secondary stop" disabled={pending} onClick={() => action('cancel')}>
                {before ? '실행 취소' : '응답 대기 취소'}
              </button>
            ) : t.status === 'review' ? (
              <>
                <button className="secondary" onClick={() => composer.current?.focus()}>
                  수정 요청
                </button>
                <button
                  className="primary"
                  disabled={pending}
                  onClick={() =>
                    action('review', { done: true }, () => {
                      report('검토를 완료했습니다.')
                      close()
                    })
                  }
                >
                  <CheckCheck size={16} />
                  검토 완료
                </button>
              </>
            ) : (
              <button
                className="secondary"
                disabled={pending}
                onClick={() => action('review', { done: false })}
              >
                <ClipboardCheck size={15} />
                검토함으로
              </button>
            )}
          </div>
          {error && <div className="inline-error">{error}</div>}
          {t.next && (
            <div className="reservation">
              <div>
                <strong>
                  {t.next.paused
                    ? '다음 요청 보류'
                    : t.status === 'review'
                      ? '검토 완료 후 실행'
                      : '다음 요청 예약됨'}
                </strong>
                <span>
                  {modelName(t.next.job.model)} · {efforts[t.next.job.effort] || t.next.job.effort || '기본'}{' '}
                  · {t.next.job.access === 'read-only' ? '읽기 전용' : '폴더 수정'}
                  {t.next.job.approvalMode &&
                    (t.next.job.approvalMode === 'delegate' ? ' · 나 대신 승인' : ' · 직접 승인')}
                </span>
              </div>
              <p>{t.next.job.text}</p>
              <div>
                {!!t.next.job.attachments?.length && <small>첨부 {t.next.job.attachments.length}개</small>}
                <button
                  type="button"
                  className="text-btn"
                  disabled={pending || !!text.trim() || !!files.length}
                  title="예약을 취소하고 입력란에 불러옵니다"
                  onClick={() => {
                    const next = t.next!
                    action('unreserve', { key: next.key }, () => {
                      const { text, attachments, model, effort, access, agent, reviewer, approvalMode } =
                        next.job
                      setText(text)
                      setFiles(attachments || [])
                      changeOptions({ model, effort, access, agent, reviewer, approvalMode })
                      composer.current?.focus()
                    })
                  }}
                >
                  불러와 수정
                </button>
                <button
                  type="button"
                  className="text-btn"
                  disabled={pending}
                  onClick={() => action('unreserve', { key: t.next!.key })}
                >
                  예약 취소
                </button>
              </div>
            </div>
          )}
          {saveError && <div className="inline-error">설정 저장 실패 · {saveError}</div>}
          <div className="compose">
            {active && (
              <div className="turn-choice">
                <button type="button" aria-pressed={!steering} onClick={() => setSteerId('')}>
                  다음 요청 예약
                </button>
                {canSteer && (
                  <button
                    type="button"
                    aria-pressed={steering}
                    disabled={!!files.length}
                    onClick={() => {
                      setSteerId(t.requestId || '')
                      setTeam(false)
                    }}
                  >
                    현재 작업에 추가
                  </button>
                )}
                <span>
                  {steering
                    ? '설정을 바꾸면 다음 요청에 적용됩니다.'
                    : t.next
                      ? '예약을 수정하거나 취소할 수 있습니다.'
                      : t.needsInput
                        ? '위의 요청에 응답하고 현재 업무가 완료되면 실행합니다.'
                        : '현재 업무 완료 후 선택한 설정으로 실행합니다.'}
                </span>
              </div>
            )}
            {team && !steering && (
              <div className="team">
                <Roles
                  state={state}
                  options={options}
                  set={changeOptions}
                  compact
                  fixedAgent={active}
                  account={account}
                />
                <Attach files={files} set={setFiles} />
              </div>
            )}
            {handoff && !active && (
              <p className="explain warning">
                {before ? (
                  '실행 전 검토는 원래 담당자로 답변해 주세요.'
                ) : (
                  <>
                    마지막 결과의 앞 10,000자와 새 지시를 {agentNames[options.agent || 'codex']}에 보내 새
                    업무로 시작합니다.
                  </>
                )}
              </p>
            )}
            {!team &&
              !steering &&
              options.reviewer &&
              options.reviewer.agent !== (options.agent || 'codex') && (
                <p className="explain warning">
                  {agentNames[options.reviewer.agent]}에도 요청·첨부·결과·작업 내역 일부가 전달됩니다.
                </p>
              )}
            <textarea
              rows={2}
              ref={composer}
              value={text}
              maxLength={32000}
              disabled={!state.connected || pending}
              placeholder={
                steering
                  ? '진행 중인 작업에 추가 지시 보내기'
                  : reserving
                    ? '다음 요청을 작성한 뒤 예약하세요'
                    : before
                      ? '질문에 답하면 원래 요청과 함께 다시 확인합니다.'
                      : t.status === 'review'
                        ? '수정할 내용이나 추가 질문을 입력하세요'
                        : agentNames[options.agent || 'codex'] + '에 메시지 보내기'
              }
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                  e.preventDefault()
                  send()
                }
              }}
            />
            <div className="compose-bottom">
              {!steering && (
                <button
                  className="icon team-toggle"
                  title="에이전트 · 검토 담당 · 참조 파일"
                  aria-label="에이전트 및 첨부"
                  aria-pressed={team}
                  onClick={() => setTeam(!team)}
                >
                  <UsersRound size={17} />
                  {files.length || ''}
                </button>
              )}
              <ModelFields
                state={state}
                options={steering ? currentOptions : options}
                set={changeOptions}
                disabled={pending}
              />
              {saving && <LoaderCircle size={14} className="spin" aria-label="설정 저장 중" />}
              <button
                className={'primary send' + (reserving ? ' schedule' : '')}
                aria-label={
                  reserving ? '다음 요청 예약하기' : steering ? '현재 작업에 추가하기' : '메시지 보내기'
                }
                disabled={!canSend}
                onClick={send}
              >
                {reserving ? '예약' : <ArrowUp size={19} />}
              </button>
            </div>
          </div>
        </div>
      </Modal>
    </FileTools>
  )
}
