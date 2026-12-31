import { agentNames, approvalKinds, type Agent, type ApprovalRecord } from './types.ts'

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
  firstStep?: number
  lines?: string
  file: 'present' | 'absent' | 'unknown'
}
// Paths are project-relative at the time of the change. No source text goes into stored history.
export type FileTrace = {
  beforePath: string | null
  afterPath: string
  baseline: 'new' | 'captured' | 'removed' | 'unknown'
  firstStep?: number
  step?: number
  lines?: string
  ranges?: [number, number][]
}
export function traceLine(f: FileTrace) {
  const source = {
    new: '신규',
    captured: '작업 전 내용 수집',
    removed: '삭제 줄로 비교',
    unknown: '작업 전 내용 미수집',
  }[f.baseline]
  const step = f.step
    ? (f.firstStep && f.firstStep !== f.step ? '첫 변경 #' + f.firstStep + ' · 마지막 변경 #' : '변경 #') +
      f.step
    : ''
  const ranges = f.ranges
    ?.slice(0, 3)
    .map(([a, b]) => (a === b ? a : a + '–' + b))
    .join(', ')
  return [
    '작업 전 ' + (f.beforePath ?? '없음') + ' → 작업 후 ' + f.afterPath,
    source,
    step,
    f.lines,
    ranges && '변경 구간 ' + ranges + '행' + (f.ranges!.length > 3 ? ' 등' : ''),
  ]
    .filter(Boolean)
    .join(' · ')
}

export type CommandEvidence = {
  step: number
  command: string
  outcome: string
  counts: string[]
  incomplete?: boolean
  noEmit?: 'passed' | 'invoked'
  vite?: { outputs: string[] }
  skipPlatform?: 'win32'
  ignored?: { excluded: number; allowed: number }
  sslVerify?: { action: 'read' | 'set'; urlScoped: boolean; scope?: string; enabled?: boolean }
  pushMain?: string
  restartWaiting?: boolean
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
  agent?: Agent
  coverage?: {
    steps: number
    filteredCommands: number
    trimmedChecks: number
    trimmedApprovals: number
    filteredFiles: boolean
  }
  changes: ChangeEvidence[]
  checks: CommandEvidence[]
  approvals: (Pick<ApprovalRecord, 'kind' | 'result'> & { command?: string; step?: number })[]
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

function commandDetails(c: CommandEvidence) {
  const tls = c.sslVerify
  return [
    c.incomplete && '범위 또는 길이 제한으로 세부 결과 미확인',
    c.noEmit &&
      'tsc --noEmit · ' + (c.noEmit === 'passed' ? '타입 검사 통과' : '옵션 확인, 개별 결과 미확인'),
    c.vite && 'Vite 빌드 완료 · ' + (c.vite.outputs.join(', ') || '출력 경로 미수집'),
    c.skipPlatform === 'win32' && '테스트 출력에 Windows 제외 조건 명시',
    c.ignored && '비교 결과 제외 ' + c.ignored.excluded + '개 · 포함 ' + c.ignored.allowed + '개',
    tls &&
      [
        tls.action === 'set' ? '설정 요청' : c.combined ? '복합 출력에서 관찰' : '유효 설정 조회',
        tls.urlScoped ? 'URL별' : '저장소',
        tls.scope,
        tls.enabled === undefined ? '값 미확인' : String(tls.enabled),
      ]
        .filter(Boolean)
        .join(' '),
    c.pushMain &&
      'origin main · ' +
        (c.pushMain === 'requested'
          ? '요청'
          : c.pushMain === 'unchanged'
            ? '변경 없음'
            : '반영 ' + c.pushMain),
    c.restartWaiting && '유휴 시 재시작 대기 확인',
  ]
    .filter(Boolean)
    .join(' · ')
}

export function evidenceLines(record: ReviewEvidence) {
  const scope = record.coverage
  const approvals = { accepted: '직접 승인', declined: '직접 거절', delegated: '대리 승인', blocked: '차단' }
  const states = { present: '파일 있음', absent: '파일 없음', unknown: '존재 미확인' }
  const releases = { draft: '초안', published: '게시', prerelease: '사전 공개', unknown: '게시 미확인' }
  return [
    ...(scope?.steps
      ? [
          (record.agent ? agentNames[record.agent] + ' · ' : '') +
            '완료 이벤트 ' +
            scope.steps +
            '건 · #은 이 업무에서 명령·파일 변경·도구 호출이 끝난 순서입니다.',
        ]
      : []),
    ...record.changes.map((c) =>
      [
        c.step && '#' + c.step,
        changeLabels[c.kind],
        c.from ? c.from + ' → ' + c.path : c.path,
        c.lines,
        states[c.file],
      ]
        .filter(Boolean)
        .join(' · ')
    ),
    ...record.checks.map((c) =>
      [
        '#' + c.step + ' ' + (c.command === 'Git commit' ? 'Git 커밋 조회' : c.command),
        c.outcome
          .replace('completed', '완료')
          .replace('failed', '실패')
          .replace('declined', '거절')
          .replace('cancelled', '취소')
          .replace('exit ', '종료 코드 ') || '종료 상태 미확인',
        c.counts.map(displayCount).join(', '),
        commandDetails(c),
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
    ...(record.approvals.length
      ? [
          '승인 판단은 Maestro가 받은 추가 권한 요청에 대한 응답입니다. 실행 결과는 같은 번호의 명령에서 확인하세요.',
        ]
      : []),
    ...record.approvals.map((a) =>
      [a.step && '#' + a.step, approvals[a.result], approvalKinds[a.kind], a.command]
        .filter(Boolean)
        .join(' · ')
    ),
    ...(record.partial
      ? [
          [
            scope?.filteredCommands && '요약 제외 명령 ' + scope.filteredCommands + '건',
            scope?.trimmedChecks && '기록 한도 초과 실행 ' + scope.trimmedChecks + '건',
            scope?.trimmedApprovals && '한도 초과 승인 ' + scope.trimmedApprovals + '건',
            scope?.filteredFiles && '일부 경로 생략',
            '검토 요약에 없는 정보는 원본 기록에서 따로 확인해야 합니다.',
          ]
            .filter(Boolean)
            .join(' · '),
        ]
      : []),
  ]
}
