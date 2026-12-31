import { useState } from 'react'
import { evidenceLines, traceLine } from './review-evidence.ts'
import { FileCheck2, Trash2, ClipboardCopy, AlertTriangle, CheckCircle2 } from 'lucide-react'
import { api, dt, usePending, type Report } from './common.tsx'
import { bytes } from './Controls.tsx'
import { FileMenu, FileList } from './FileLinks.tsx'
import type { ResultLink } from './types.ts'
import { RichText } from './PromptEditor.tsx'
import {
  ruleTitle,
  rules,
  skippable,
  verificationLabels,
  type Rule,
  type ReportFile,
  type Task,
  type ScratchFile,
} from './types.ts'

function Saved({
  item,
  t,
  report,
  updated,
}: {
  item: ReportFile
  t: Task
  report: Report
  updated: () => Promise<void>
}) {
  const { perform, pending, error } = usePending(report)
  const [text, setText] = useState('')
  const [preview, setPreview] = useState<{ files: ScratchFile[]; token: string }>()
  const [selected, setSelected] = useState<string[]>([])
  const [confirm, setConfirm] = useState(false)
  const [outcome, setOutcome] = useState('')
  const payload = { id: t.id, folder: item.folder }
  const chosen = preview?.files.filter((f) => selected.includes(f.id)) || []
  return (
    <section className="saved">
      <div className="heading-row">
        <FileCheck2 size={18} />
        <FileMenu className="inline-file" target={{ kind: 'report', folder: item.folder }}>
          <strong>결과요약.md</strong>
        </FileMenu>
        <time>{dt(item.created)}</time>
      </div>
      <div className="path-row">
        <code>{item.path}</code>
        <button
          className="icon"
          title="경로 복사"
          onClick={() => void navigator.clipboard.writeText(item.path)}
        >
          <ClipboardCopy size={15} />
        </button>
      </div>
      <p>{item.summary}</p>
      <div className="chips">
        <button
          className="secondary"
          disabled={pending}
          onClick={() =>
            text
              ? setText('')
              : void perform(async () =>
                  setText(
                    (
                      await api<{ text: string }>(
                        'report?id=' + t.id + '&folder=' + encodeURIComponent(item.folder)
                      )
                    ).text
                  )
                )
          }
        >
          {text ? '보고서 접기' : '보고서 열기'}
        </button>
        <FileMenu target={{ kind: 'report', folder: item.folder }} />
        {t.status === 'done' && (
          <button
            className="secondary"
            disabled={pending}
            onClick={() =>
              void perform(async () => {
                setOutcome('')
                setConfirm(false)
                setSelected([])
                setPreview(await api('cleanup/preview', payload))
              })
            }
          >
            <Trash2 size={15} />
            부산물 정리 {item.count || ''}
          </button>
        )}
      </div>
      {text && <pre>{text}</pre>}
      {preview && (
        <div className="cleanup">
          <b>Maestro 부산물 정리</b>
          <p>
            업무 전용 work 폴더에서 완료 이후 바뀌지 않은 파일만 표시합니다. 원본과 최종 보고서는 유지됩니다.
          </p>
          {!preview.files.length && <p>삭제 가능한 임시 파일이 없습니다.</p>}
          {preview.files.map((f) => (
            <label key={f.id}>
              <input
                disabled={confirm}
                type="checkbox"
                checked={selected.includes(f.id)}
                onChange={(e) =>
                  setSelected(e.target.checked ? [...selected, f.id] : selected.filter((v) => v !== f.id))
                }
              />
              <span>{f.name}</span>
              <small>{bytes(f.size)}</small>
            </label>
          ))}
          {confirm && (
            <div className="inline-error">
              <AlertTriangle size={16} />
              선택한 파일 {chosen.length}개({bytes(chosen.reduce((s, f) => s + f.size, 0))})를 영구
              삭제합니다. 복구할 수 없습니다.
            </div>
          )}
          <div className="chips">
            <button className="secondary" disabled={pending} onClick={() => setPreview(undefined)}>
              닫기
            </button>
            {!!preview.files.length && (
              <button
                className="secondary stop"
                disabled={!selected.length || pending}
                onClick={() =>
                  confirm
                    ? void perform(async () => {
                        await api('cleanup', {
                          ...payload,
                          files: selected,
                          token: preview.token,
                          confirm: true,
                        })
                        setPreview(undefined)
                        setOutcome(selected.length + '개 파일을 정리했습니다.')
                        await updated()
                      })
                    : setConfirm(true)
                }
              >
                {confirm ? '영구 삭제 확인' : '선택한 ' + chosen.length + '개 삭제'}
              </button>
            )}
          </div>
        </div>
      )}
      {error && <div className="inline-error">{error}</div>}
      {outcome && <p role="status">{outcome}</p>}
    </section>
  )
}
export function Results({
  task,
  files,
  updated,
  report,
}: {
  task: Task
  files: ResultLink[]
  updated: () => Promise<void>
  report: Report
}) {
  const { perform, pending, error } = usePending(report)
  const canSave = task.status === 'done' && !task.work
  return (
    <div className="reports">
      <FileList files={files} title="대화 및 변경 파일" />
      {canSave && (
        <section className="saved">
          <p>
            기존 대화에서 마지막 요청과 응답을 가져와 프로젝트의 Maestro 폴더에 저장합니다. 추가 모델 호출은
            없습니다.
          </p>
          <button
            className="secondary"
            disabled={pending}
            onClick={() =>
              void perform(async () => {
                await api('review', { id: task.id, done: true })
                await updated()
              })
            }
          >
            <FileCheck2 size={16} />이 결과 확인 및 저장
          </button>
          {error && <div className="inline-error">{error}</div>}
        </section>
      )}
      {!canSave && !files.length && !task.reports?.length && (
        <div className="empty">
          <FileCheck2 size={28} />
          <b>저장된 보고서가 없습니다.</b>
          <p>Maestro에서 완료한 업무의 요약이 여기에 표시됩니다.</p>
        </div>
      )}
      {task.reports?.map((item) => (
        <Saved key={item.folder} item={item} t={task} updated={updated} report={report} />
      ))}
    </div>
  )
}
export function Findings({
  t,
  choose,
  skip,
  disabled,
}: {
  t: Task
  choose: (s: string) => void
  skip: (index: number) => void
  disabled: boolean
}) {
  const reviewing = t.status === 'review' && !t.needsInput
  const rows = t.work?.verification || []
  const packet = t.work?.reviewEvidence
  const evidence = packet ? evidenceLines(packet) : []
  const log = t.work?.fileLog || []
  if (!reviewing && !rows.length && !evidence.length && !log.length) return null
  return (
    <div className="findings">
      {!!rows.length && (
        <details className="verification" open={reviewing || rows.some((r) => r.state === 'planned')}>
          <summary>
            {ruleTitle('validation')} ·{' '}
            {rows.every((r) => r.state === 'planned')
              ? rows.length + '개 예정'
              : rows.filter((r) => r.state === 'passed').length + '/' + rows.length + ' 통과'}
          </summary>
          {rows.map((row, i) => (
            <div key={i}>
              <span className={row.state}>{verificationLabels[row.state]}</span>
              <div>
                <b>{row.criterion}</b>
                {row.evidence && <p>{row.evidence}</p>}
              </div>
            </div>
          ))}
        </details>
      )}
      {!!log.length && (
        <details className="verification review-record">
          <summary>작업 전후 경로 · 파일 {log.length}개</summary>
          <ul>
            {log.map((file) => (
              <li key={file.afterPath}>{traceLine(file)}</li>
            ))}
          </ul>
        </details>
      )}
      {packet && !!evidence.length && (
        <details className="verification review-record">
          <summary>
            검토 근거 · 파일 {packet.changes.length}건 · 실행 요약 {packet.checks.length}건 · 권한 응답{' '}
            {packet.approvals.length}건
          </summary>
          <p>
            이번 업무의 실행 기록입니다. 파일 검증에는 생성·수정된 파일의 전후 내용과 업무 지시를 사용합니다.
            실행 요약과 권한 응답은 참고용입니다.
          </p>
          <ul>
            {evidence.map((line, i) => (
              <li key={i}>{line}</li>
            ))}
          </ul>
        </details>
      )}
      {reviewing && t.work?.checkedBy && (
        <div className="heading-row">
          <CheckCircle2 size={15} />
          검토 · {t.work.checkedBy}
        </div>
      )}
      {reviewing &&
        t.findings?.map((f, i) => (
          <div className="finding" key={i}>
            <strong>
              {f.code === 'unverified'
                ? ruleTitle('validation') + ' · ' + verificationLabels.unverified
                : f.code === 'check'
                  ? '자동 판정 확인'
                  : f.code === 'custom'
                    ? '사용자 기준 · ' + f.ruleName
                    : f.code in rules
                      ? ruleTitle(f.code as Rule)
                      : t.info}
            </strong>
            <RichText text={f.detail} />
            {f.question && !f.skipped && <b>{f.question}</b>}
            {f.skipped && <p>추가 확인을 건너뛰었습니다.</p>}
            <div className="chips">
              {(f.skipped ? [] : f.options).map((option, k) => (
                <button key={k} className="secondary" onClick={() => choose(f.question + ' → ' + option)}>
                  {option}
                </button>
              ))}
              {t.work?.stage === 'after' && !f.skipped && skippable(f) && (
                <button className="secondary" disabled={disabled} onClick={() => skip(i)}>
                  추가 확인 건너뛰기
                </button>
              )}
            </div>
          </div>
        ))}
    </div>
  )
}
