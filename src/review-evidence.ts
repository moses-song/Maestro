import { approvalKinds, type ApprovalRecord } from './types.ts'

export const changeLabels = {
  add: '생성',
  update: '수정',
  move: '이동',
  delete: '삭제',
  write: '작성',
  diff: '변경',
  linked: '결과 링크',
}
export type ChangeEvidence = {
  path: string
  kind: keyof typeof changeLabels
  from?: string
  step?: number
  lines?: string
  file: 'present' | 'absent' | 'unknown'
}
export type CommandEvidence = {
  step: number
  command: string
  outcome: string
  counts: string[]
  query?: string
  ancestor?: { commit: string; tip: string; included: boolean }
  remoteRefs?: string[]
  commit?: { sha: string; parents: string[] }
  release?: {
    tag: string
    state: 'draft' | 'published' | 'prerelease' | 'unknown'
    date?: string
    uploaded?: number
  }
  ci?: { id: string; sha: string; status: string }
}
export type ReviewEvidence = {
  changes: ChangeEvidence[]
  checks: CommandEvidence[]
  approvals: (Pick<ApprovalRecord, 'kind' | 'result'> & { command?: string })[]
  partial: boolean
}

// Shared by the local review card and the report. Never render raw tool output.
const countLabels: Record<string, string> = {
  tests: '전체',
  suites: '테스트 묶음',
  pass: '통과',
  fail: '실패',
  cancelled: '취소',
  skipped: '건너뜀',
  todo: '예정',
}
function displayCount(count: string) {
  const [key, value] = count.split(' ')
  return countLabels[key]?.length ? countLabels[key] + ' ' + value : count
}
export function evidenceLines(record: ReviewEvidence) {
  const approvals = { accepted: '직접 승인', declined: '직접 거절', delegated: '대리 승인', blocked: '차단' }
  const states = { present: '파일 있음', absent: '파일 없음', unknown: '존재 미확인' }
  const releases = { draft: '초안', published: '게시', prerelease: '사전 공개', unknown: '게시 미확인' }
  return [
    ...record.changes.map((c) =>
      [changeLabels[c.kind], c.from ? c.from + ' → ' + c.path : c.path, c.lines, states[c.file]]
        .filter(Boolean)
        .join(' · ')
    ),
    ...record.checks.map((c) =>
      [
        '#' + c.step + ' ' + c.command,
        c.outcome
          .replace('completed', '완료')
          .replace('failed', '실패')
          .replace('declined', '거절')
          .replace('cancelled', '취소')
          .replace('exit ', '종료 코드 ') || '종료 상태 미확인',
        c.counts.map(displayCount).join(', '),
        c.remoteRefs?.join(', '),
        c.ancestor &&
          c.ancestor.commit +
            ' → ' +
            c.ancestor.tip +
            (c.ancestor.included ? ' 이력에 포함' : ' 이력에 없음'),
        c.commit && c.commit.sha + ' (부모 ' + c.commit.parents.length + '개)',
        c.release &&
          [
            c.release.tag,
            releases[c.release.state],
            c.release.date,
            c.release.uploaded != null ? '파일 ' + c.release.uploaded + '개' : '',
          ]
            .filter(Boolean)
            .join(' '),
        c.ci && 'run ' + c.ci.id + ' ' + c.ci.sha + ' ' + c.ci.status,
      ]
        .filter(Boolean)
        .join(' · ')
    ),
    ...record.approvals.map((a) =>
      [approvals[a.result], approvalKinds[a.kind], a.command].filter(Boolean).join(' · ')
    ),
    ...(record.partial ? ['일부 경로 또는 실행 기록은 보호 규칙이나 길이 제한으로 생략했습니다.'] : []),
  ]
}
