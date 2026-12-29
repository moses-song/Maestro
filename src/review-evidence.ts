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
  update?: {
    result: 'fast-forward' | 'up-to-date' | 'merged' | 'rebased' | 'conflict' | 'failed' | 'unknown'
    from?: string
    to?: string
    filesChanged?: number
  }
  status?: {
    state: 'clean' | 'changes' | 'conflict' | 'unknown'
    branch?: string
    codes?: Record<string, number>
    conflicts?: number
  }
  localRefs?: Record<string, string>
  range?: { revisions: string; commits: number }
  combined?: boolean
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
const updates = {
  'fast-forward': 'Fast-forward',
  'up-to-date': 'Already up to date',
  merged: '병합 완료',
  rebased: '리베이스 완료',
  conflict: '충돌 발생',
  failed: '실행 실패',
  unknown: '갱신 결과 미확인',
}
const statuses = {
  clean: '작업 트리 깨끗함',
  changes: '로컬 변경 있음',
  conflict: '미해결 충돌 있음',
  unknown: '상태 미확인',
}

export function gitDetails(c: CommandEvidence) {
  const { update, status } = c
  return [
    update && updates[update.result],
    update?.from && update.to && update.from + ' → ' + update.to,
    update?.filesChanged != null && '변경 파일 ' + update.filesChanged + '개',
    status?.branch && '## ' + status.branch,
    status && statuses[status.state],
    status?.codes &&
      Object.entries(status.codes)
        .map(([code, n]) => code.replaceAll(' ', '·') + ' ' + n + '건')
        .join(', '),
    status?.conflicts != null && '미해결 충돌 ' + status.conflicts + '건',
    c.localRefs &&
      Object.entries(c.localRefs)
        .map(([name, sha]) => name + ' ' + sha.slice(0, 12))
        .join(', '),
    c.range && c.range.revisions + ' 커밋 ' + c.range.commits + '개',
    c.combined && '복합 조회에서 추출',
  ]
    .filter(Boolean)
    .join(' · ')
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
        gitDetails(c),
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
