import { useState } from 'react'
import { PromptEditor } from './PromptEditor.tsx'
import { ArrowUp, FolderPlus } from 'lucide-react'
import { Roles, Attach } from './Controls.tsx'
import type { BoardState, Prompt, Task } from './types.ts'
import {
  api,
  dialogFocus,
  folderName,
  Modal,
  ModelFields,
  pickOptions,
  projectName,
  usePending,
  type Report,
} from './common.tsx'

type FormProps = {
  account: () => void
  state: BoardState
  report: Report
  close: () => void
  updated: () => Promise<void>
  selectProject: (cwd: string) => void
  project: string
  selectTask: (id: string) => void
}
export function RenameForm({
  state,
  cwd,
  report,
  close,
  updated,
}: Pick<FormProps, 'state' | 'report' | 'close' | 'updated'> & { cwd: string }) {
  const [name, setName] = useState(state.aliases?.[cwd] || '')
  const { pending, perform, error } = usePending(report)
  return (
    <Modal title="프로젝트 이름 변경" onClose={close}>
      <form
        className="form"
        onSubmit={(e) => {
          e.preventDefault()
          void perform(async () => {
            await api('project-rename', { cwd, name })
            await updated()
            report(name.trim() ? '프로젝트 이름을 변경했습니다.' : '기본 폴더명으로 되돌렸습니다.')
            close()
          })
        }}
      >
        <label className="field">
          <span>표시 이름</span>
          <input
            ref={dialogFocus}
            maxLength={60}
            value={name}
            placeholder={folderName(cwd)}
            onFocus={(e) => e.target.select()}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <div className="field-hint">
          Maestro에 표시되는 이름만 바뀝니다. 비워 두면 기본 폴더명을 사용합니다.
        </div>
        {error && (
          <div role="alert" className="inline-error">
            {error}
          </div>
        )}
        <footer>
          <button type="button" className="secondary" onClick={close}>
            취소
          </button>
          <button className="primary" disabled={pending}>
            저장
          </button>
        </footer>
      </form>
    </Modal>
  )
}
export function RenameTaskForm({
  task,
  report,
  close,
  updated,
}: Pick<FormProps, 'report' | 'close' | 'updated'> & { task: Task }) {
  const original = task.originalTitle || task.title
  const [name, setName] = useState(task.title)
  const { pending, perform, error } = usePending(report)
  return (
    <Modal title="업무 이름 변경" onClose={close}>
      <form
        className="form"
        onSubmit={(e) => {
          e.preventDefault()
          void perform(async () => {
            await api('task-rename', { id: task.id, name })
            await updated()
            report(name.trim() ? '업무 이름을 변경했습니다.' : '원래 이름으로 되돌렸습니다.')
            close()
          })
        }}
      >
        <label className="field">
          <span>표시 이름</span>
          <input
            ref={dialogFocus}
            maxLength={120}
            value={name}
            placeholder={original}
            onFocus={(e) => e.target.select()}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <div className="field-hint">
          Maestro에 표시되는 이름만 바뀝니다. 비워 두면 원래 이름을 사용합니다.
        </div>
        {error && (
          <div role="alert" className="inline-error">
            {error}
          </div>
        )}
        <footer>
          <button type="button" className="secondary" onClick={close}>
            취소
          </button>
          <button className="primary" disabled={pending}>
            저장
          </button>
        </footer>
      </form>
    </Modal>
  )
}
export function HiddenTasks({
  state,
  report,
  close,
  updated,
}: Pick<FormProps, 'state' | 'report' | 'close' | 'updated'>) {
  const { pending, perform, error } = usePending(report)
  const tasks = state.hiddenTasks || []
  return (
    <Modal title="숨긴 업무" onClose={close}>
      <div className="hidden-list">
        <p>목록에서 제거한 업무입니다. 업무 내용과 원본 대화는 그대로 있습니다.</p>
        {tasks.map((t) => (
          <div key={t.id}>
            <span title={t.title}>
              {t.title}
              <small>{projectName(t.cwd, state)}</small>
            </span>
            <button
              type="button"
              className="secondary"
              aria-label={t.title + ' 복원'}
              disabled={pending || !state.connected}
              onClick={() =>
                void perform(async () => {
                  await api('task-restore', { id: t.id })
                  await updated()
                })
              }
            >
              복원
            </button>
          </div>
        ))}
        {!tasks.length && <p>숨긴 업무가 없습니다.</p>}
        {error && (
          <div role="alert" className="inline-error">
            {error}
          </div>
        )}
      </div>
    </Modal>
  )
}
export function CreateForm({
  state,
  account,
  report,
  close,
  updated,
  project,
  selectProject,
  selectTask,
  onlyProject,
}: FormProps & { onlyProject: boolean }) {
  // The portable app's working directory contains the program itself.
  const folders = state.desktop ? state.projects : [...new Set([...state.projects, state.home])]
  const initial = project || (state.desktop ? folders[0] : state.home) || ''
  const [folder, setFolder] = useState(onlyProject ? '' : initial)
  const [adding, setAdding] = useState(onlyProject || !initial)
  const [title, setTitle] = useState('')
  const [text, setText] = useState('')
  const [options, setOptions] = useState(() => pickOptions(state.models))
  const [files, setFiles] = useState<NonNullable<Prompt['attachments']>>([])
  const [after, setAfter] = useState('')
  const { pending, perform, error } = usePending(report)
  function submit() {
    void perform(async () => {
      if (onlyProject) {
        const { cwd } = await api<{ cwd: string }>('project', { cwd: folder })
        await updated()
        selectProject(cwd)
        report('프로젝트를 추가했습니다.')
      } else {
        const { id } = await api<{ id: string }>('send', {
          cwd: folder,
          title: title.trim(),
          text,
          after,
          attachments: files,
          ...options,
        })
        await updated()
        selectTask(id)
      }
      close()
    })
  }
  return (
    <Modal title={onlyProject ? '프로젝트 추가' : '새 업무'} onClose={close}>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          submit()
        }}
        className="form"
      >
        <label className="field">
          <span>프로젝트 폴더</span>
          {adding ? (
            <input
              required
              autoFocus
              ref={dialogFocus}
              placeholder={state.desktop ? '프로젝트 폴더 경로를 붙여넣으세요' : state.home}
              value={folder}
              onChange={(e) => setFolder(e.target.value)}
            />
          ) : (
            <select
              value={folder}
              onChange={(e) => {
                if (e.target.value) setFolder(e.target.value)
                else {
                  setAdding(true)
                  setFolder('')
                }
              }}
            >
              {folders.map((c) => (
                <option key={c} value={c}>
                  {state.demo
                    ? projectName(c, state, folders)
                    : state.aliases?.[c]
                      ? `${state.aliases[c]} · ${c}`
                      : c}
                </option>
              ))}
              {!state.demo && <option value="">＋ 다른 폴더 경로 입력</option>}
            </select>
          )}
        </label>
        {adding && (
          <div className="field-hint">
            이 PC에 있는 폴더의 전체 경로를 입력하세요.
            {!onlyProject && initial && (
              <button
                type="button"
                className="text-btn"
                onClick={() => {
                  setAdding(false)
                  setFolder(initial)
                }}
              >
                목록에서 선택
              </button>
            )}
          </div>
        )}
        {!onlyProject && (
          <>
            <label className="field">
              <span>
                업무명 <small>선택</small>
              </span>
              <input
                value={title}
                maxLength={120}
                placeholder="비워 두면 지시문으로 제목을 만듭니다"
                onChange={(e) => setTitle(e.target.value)}
              />
            </label>
            <div className="field">
              <PromptEditor
                id="task-prompt"
                label="업무 지시"
                required
                ref={dialogFocus}
                maxLength={32000}
                rows={5}
                placeholder="맡길 업무와 확인할 결과를 적어 주세요. Markdown이나 엑셀 표를 붙여 넣을 수 있어요."
                value={text}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing)
                    e.currentTarget.form?.requestSubmit()
                }}
                onValue={setText}
              />
            </div>
            <div className="field">
              <Attach files={files} set={setFiles} />
              <span>담당 에이전트</span>
              <Roles state={state} options={options} set={setOptions} account={account} />
              <span>
                모델 · 추론 · 권한
                {state.approvalPolicyAvailable && options.agent !== 'claude' ? ' · 승인' : ''}
              </span>
              <ModelFields state={state} options={options} set={setOptions} />
              {state.approvalPolicyAvailable && options.agent !== 'claude' && (
                <p className="explain">
                  {(options.approvalMode ?? state.settings.approvalMode) === 'delegate'
                    ? 'Codex 추가 요청 중 확인된 조회와 새 폴더·텍스트 문서 생성만 대신 승인합니다. 비용·개인정보·외부 전송은 직접 확인합니다.'
                    : 'Codex가 보내는 추가 승인 요청을 직접 검토합니다.'}{' '}
                  PC 위협 징후는 차단합니다.
                </p>
              )}
            </div>
            <label className="field">
              <span>
                선행 업무 <small>선택</small>
              </span>
              <select value={after} onChange={(e) => setAfter(e.target.value)}>
                <option value="">없음 · 실행 가능한 순서에 시작</option>
                {state.tasks
                  .filter((t) => t.status !== 'done')
                  .map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.title}
                    </option>
                  ))}
              </select>
            </label>
            <p className="explain">
              완료 보고서는 읽기 전용 요청도 선택한 프로젝트의 Maestro 폴더에 저장됩니다.
            </p>
            {after && <div className="field-hint">선행 업무가 완료로 처리된 후 자동으로 시작합니다.</div>}
          </>
        )}
        {error && (
          <div role="alert" className="inline-error">
            {error}
          </div>
        )}
        <footer>
          <button type="button" className="secondary" onClick={close}>
            취소
          </button>
          <button
            className="primary"
            disabled={
              pending ||
              !folder.trim() ||
              (!onlyProject && (!text.trim() || !state.models.some((m) => m.id === options.model)))
            }
          >
            {onlyProject ? (
              <>
                <FolderPlus size={16} />
                추가
              </>
            ) : (
              <>
                <ArrowUp size={17} />
                업무 보내기
              </>
            )}
          </button>
        </footer>
      </form>
    </Modal>
  )
}
