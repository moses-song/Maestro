import { randomUUID } from 'node:crypto'
import { mkdirSync, existsSync, writeFileSync, readFileSync, realpathSync, lstatSync } from 'node:fs'
import { join } from 'node:path'
import { capture, runPath, selectedCleanup } from '../skills/maestro-cleanup/scripts/cleanup.ts'
import { check } from './policy.ts'
import { evidenceLines, traceLine } from '../src/review-evidence.ts'
import {
  agentNames,
  verificationLabels,
  type Task,
  type Prompt,
  type Work,
  type ReportFile,
} from '../src/types.ts'

export function newWork(task: Task, job: Prompt, now = Date.now()): Work {
  const time = new Date(now)
  const local = new Date(time.getTime() - time.getTimezoneOffset() * 60000)
    .toISOString()
    .slice(0, 19)
    .replace('T', '_')
    .replaceAll(':', '')
  const label =
    Array.from(
      task.title
        .normalize('NFC')
        .replace(/[\\/:*?"<>|\x00-\x1f]+/g, ' ')
        .trim()
        .replace(/\s+/g, '_')
    )
      .slice(0, 45)
      .join('') || '업무'
  return {
    requestedAt: now,
    folder: local + '_' + label + '_' + randomUUID().replaceAll('-', '').slice(0, 12),
    prompt: job.text,
  }
}
export function scratch(t: Task) {
  const base = runPath(t.cwd, t.work!.folder, true)
  const path = join(base, 'work')
  mkdirSync(path, { mode: 0o700 })
  return path
}
export function freezeScratch(t: Task) {
  const w = t.work
  if (!w || w.files) return
  w.files = []
  if (existsSync(join(t.cwd, 'Maestro', w.folder))) w.files = capture(t.cwd, w.folder)
}
export function writeReport(t: Task) {
  const w = t.work
  check(w && w.answer && w.answer.trim(), '응답을 찾지 못해 결과를 저장하지 않았습니다.')
  const prior = t.reports?.find((r) => r.folder === w.folder)
  if (prior) return prior
  const folder = runPath(t.cwd, w.folder, true)
  freezeScratch(t)
  const file = join(folder, '결과요약.md')
  const evidence = w.reviewEvidence ? evidenceLines(w.reviewEvidence) : []
  const summary =
    w.summary?.trim() ||
    w.answer
      .replace(/\[\[(?:MAESTRO|RELAY):\w+\]\]\s*$/, '')
      .trim()
      .slice(0, 1500) ||
    '결과 본문 확인'
  const text = [
    '# ' + t.title,
    '',
    '- 요청 시각 ' + new Date(w.requestedAt).toLocaleString('ko-KR'),
    '- 완료 시각 ' + new Date().toLocaleString('ko-KR'),
    '- 담당 ' + agentNames[t.agent || 'codex'] + ' · ' + t.model,
    '- 검토 ' + (t.verified ? '사용자 확인' : '자동 완료') + (w.checkedBy ? ' · ' + w.checkedBy : ''),
    '',
    '## 요청',
    '',
    w.prompt,
    '',
    '## 요약',
    '',
    summary,
    ...(w.fileLog?.length
      ? [
          '',
          '## 작업 전후 경로',
          '',
          '프로젝트 상대 경로입니다. 같은 경로는 기존 파일을 수정한 경우입니다.',
          '',
          ...w.fileLog.map((f) => '    ' + traceLine(f)),
        ]
      : []),
    ...(w.verification?.length
      ? [
          '',
          '## 파일 변경 검증',
          '',
          ...w.verification.map(
            (row) =>
              '- **' +
              verificationLabels[row.state] +
              '** · ' +
              row.criterion +
              (row.evidence ? ' — ' + row.evidence : '')
          ),
        ]
      : []),
    ...(evidence.length ? ['', '## 검토 근거', '', ...evidence.map((line) => '    ' + line)] : []),
    ...(w.sources?.length ? ['', '## 근거', '', ...w.sources.map((s) => '- ' + s)] : []),
    ...(t.findings?.length
      ? [
          '',
          '## 확인한 항목',
          '',
          ...t.findings.map(
            (f) => '- ' + f.detail + (f.skipped ? '\n  - 사용자가 근거 확인 없이 넘어감' : '')
          ),
        ]
      : []),
    '',
    '## 결과',
    '',
    w.answer.replace(/\[\[(?:MAESTRO|RELAY):\w+\]\]\s*$/, '').trim(),
    '',
  ].join('\n')
  writeFileSync(file, text, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
  const report: ReportFile = {
    folder: w.folder,
    path: file,
    created: Date.now(),
    files: w.files || [],
    summary,
  }
  t.reports = [report, ...(t.reports || [])]
  return report
}
export function readReport(t: Task, r: ReportFile) {
  const path = join(runPath(t.cwd, r.folder), '결과요약.md')
  const stat = lstatSync(path)
  check(
    stat.isFile() &&
      !stat.isSymbolicLink() &&
      stat.nlink === 1 &&
      realpathSync.native(path) === path &&
      stat.size < 2_000_000,
    '결과 파일을 열 수 없습니다.'
  )
  return readFileSync(path, 'utf8')
}
export function previewFiles(t: Task, r: ReportFile) {
  if (!r.files.length) return []
  const ids = new Set(capture(t.cwd, r.folder).map((f) => f.id))
  return r.files.filter((f) => ids.has(f.id))
}
export function cleanFiles(t: Task, r: ReportFile, ids: string[]) {
  selectedCleanup(t.cwd, r.folder, r.files, ids)
  r.files = r.files.filter((f) => !ids.includes(f.id))
}
