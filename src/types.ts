export type Status = 'history' | 'running' | 'waiting' | 'review' | 'done' | 'stopped'
export type Access = 'read-only' | 'workspace-write'
export type ApprovalMode = 'delegate' | 'manual'
export type Agent = 'codex' | 'claude'
export const agentNames = { codex: 'Codex', claude: 'Claude Code' }
export type Model = {
  id: string
  name: string
  efforts: string[]
  effort: string
  primary: boolean
  agent?: Agent
}
export type Choice = { agent: Agent; model: string; effort: string }
export type Options = {
  agent?: Agent
  model: string
  effort: string
  access: Access
  approvalMode?: ApprovalMode
  reviewer?: Choice
}
export const rules = {
  goal: ['목적이 불분명함', '의도한 대상·산출물·완료 기준을 확인해야 하는 경우'],
  alternatives: ['방향 선택 필요', '양립할 수 없는 방법 중 하나를 고르거나 모두 비교해야 하는 경우'],
  conflict: ['자료 충돌·최신본 불명', '프로젝트나 첨부 파일의 수치·버전·출처가 서로 다른 경우'],
  cost: ['추가 비용 발생', '유료 자원 생성·가동, 결제 등 실행하면 추가 과금되는 작업을 시작하기 전'],
  validation: [
    '파일 변경 검증',
    '생성·수정된 파일의 전후 비교표를 바탕으로 프로젝트 문맥과 업무 지시가 반영됐는지 확인',
  ],
} as const
export type Rule = keyof typeof rules
export type CustomRule = { title: string; condition: string; enabled: boolean }
export const customRuleLimits = { count: 10, title: 40, condition: 400 }
export const ruleKeys = Object.keys(rules) as Rule[]
export const minimalChecks: Rule[] = ['cost', 'validation']
export const orderedRules = (enabled: readonly Rule[] = ruleKeys) =>
  ruleKeys.filter((key) => enabled.includes(key))
export const ruleTitle = (key: Rule) => ruleKeys.indexOf(key) + 1 + '. ' + rules[key][0]
export const verificationLabels = {
  planned: '확인 예정',
  passed: '통과',
  failed: '지시 불일치',
  missing: '반영 누락',
  unverified: '비교 확인 필요',
} as const
export const fileRepair = {
  question: (criterion: string) => criterion + ' 항목을 보완하고 다시 확인할까요?',
  option: '보완 후 재검증',
} as const
export const recheckOption = '해당 파일만 다시 비교'
export type RecheckFile = {
  path: string
  kind: 'add' | 'update'
  reason: string
  trace?: import('./review-evidence.ts').FileTrace
}
export type Verification = {
  criterion: string
  state: keyof typeof verificationLabels
  evidence: string
}
export type Finding = {
  code: Rule | 'custom' | 'unverified' | 'check' | 'blocked' | 'question' | 'save'
  ruleName?: string
  detail: string
  question: string
  options: string[]
  skipped?: boolean
}
export const skippable = (f: Finding) => f.code === 'unverified'
export type Assessment = {
  verification: Verification[]
  summary: string
  sources: string[]
  findings: Finding[]
}
export type Settings = {
  approvalMode?: ApprovalMode
  parallel: number
  review: 'always' | 'changes' | 'rules'
  skill: boolean
  checks?: Rule[]
  customRules?: CustomRule[]
  memoryLimit?: number
  autoMemory?: boolean
  syncSeconds?: number
  policyVersion?: number
}
export const defaults: Required<Settings> = {
  approvalMode: 'delegate',
  parallel: 2,
  review: 'rules',
  skill: true,
  checks: ruleKeys,
  customRules: [],
  memoryLimit: 88,
  autoMemory: true,
  syncSeconds: 4,
  policyVersion: 4,
}
export type Prompt = Options & {
  text: string
  editScope?: 'project' | string[]
  recheck?: { only: boolean; targets: RecheckFile[] }
  after?: string
  attachments?: { name: string; text: string }[]
}
export type ScratchFile = { name: string; size: number; stamp: number; id: string }
export type ReportFile = {
  folder: string
  path: string
  created: number
  files: ScratchFile[]
  summary: string
  count?: number
}
export type Work = {
  previousEvidence?: import('./review-evidence.ts').ReviewEvidence
  reviewEvidence?: import('./review-evidence.ts').ReviewEvidence
  fileLog?: import('./review-evidence.ts').FileTrace[]
  verification?: Verification[]
  folder: string
  requestedAt: number
  prompt: string
  answer?: string
  summary?: string
  sources?: string[]
  files?: ScratchFile[]
  stage?: 'before' | 'after'
  checkedBy?: string
  context?: string
}
export type Task = {
  id: string
  title: string
  cwd: string
  threadId?: string
  continuedFrom?: { threadId: string; lastTurn: string; updatedAt: number }[]
  writerBlocked?: boolean
  discarded?: string[]
  windows?: boolean
  status: Status
  model: string
  effort: string
  updated: number
  created: number
  managed: boolean
  access?: Access
  approvalMode?: ApprovalMode
  approvalLog?: ApprovalRecord[]
  stepRefs?: [turnId: string, itemId: string, step: number][]
  info?: string
  queued?: Prompt
  requestId?: string
  preferred?: Options
  next?: { key: string; job: Prompt; requestedAt: number; paused?: boolean }
  started?: boolean
  needsInput?: boolean
  attention?: boolean
  lastTurn?: string
  verified?: boolean
  agent?: Agent
  reviewer?: Choice
  findings?: Finding[]
  work?: Work
  reports?: ReportFile[]
  messages?: Message[]
  checking?: boolean
  // 화면에 보낼 때만 채운다. 별칭을 쓰는 업무의 원래 이름.
  originalTitle?: string
}
export const approvalKinds = {
  command: '명령 실행',
  network: '네트워크 연결',
  file: '파일 변경',
  permissions: '추가 권한',
  plugin: '플러그인',
}
export type ApprovalRecord = {
  at: number
  kind: keyof typeof approvalKinds
  result: 'delegated' | 'blocked' | 'accepted' | 'declined'
  reason: string
}
export type Approval = {
  id: string
  kind: ApprovalRecord['kind'] | 'questions'
  risk?: string
  reason: string
  detail: string
  questions?: {
    id: string
    header: string
    question: string
    options?: { label: string; description: string }[]
  }[]
}
export type ResultLink = { source: string; path: string }
export type FilePreview = { path: string; text?: string; image?: string; reason?: string }
export type Message = {
  step?: number
  paths?: string[]
  files?: ResultLink[]
  id: string
  role: 'user' | 'agent' | 'progress' | 'action' | 'change'
  text: string
  time?: number
  detail?: string
  turnId: string
}
export type History = { data: Message[]; more: string | null }
export type Live = { messages: Message[]; approvals: Approval[]; diff: string }
export type Account = { installed: boolean; signedIn: boolean; label: string; description?: string }
export type Accounts = Record<Agent, Account>
export type MemoryInfo = {
  percent: number
  free: number
  total: number
  bridge: number
  node: number
  pressure: boolean
  last?: string
  sampled: number
}
export type BoardState = {
  fileReviewAvailable?: boolean
  scopedEditsAvailable?: boolean
  scopedRepairsAvailable?: boolean
  fileRecheckAvailable?: boolean
  fileTraceAvailable?: boolean
  customRulesAvailable?: boolean
  scopedChecksAvailable?: boolean
  reviewTransferAvailable?: boolean
  reviewEvidenceAvailable?: boolean
  gitReviewAvailable?: boolean
  scopedGitApprovalAvailable?: boolean
  scopedReadsAvailable?: boolean
  focusedReviewAvailable?: boolean
  reviewTraceAvailable?: boolean
  approvalPolicyAvailable?: boolean
  desktop?: boolean
  demo?: boolean
  platform?: string
  connected: boolean
  connecting: boolean
  error: string
  synced: number
  tasks: Task[]
  hiddenTasks?: { id: string; title: string; cwd: string; updated: number }[]
  projects: string[]
  aliases?: Record<string, string>
  home: string
  settings: Settings
  models: Model[]
  now: number
  accounts?: Accounts
  login?: { agent: Agent; url?: string; error?: string }
  memory?: MemoryInfo
  scope?: string
}
