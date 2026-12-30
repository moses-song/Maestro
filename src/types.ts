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
  ungrounded: [
    '근거가 부족한 생성 내용',
    '요청한 결과물의 핵심 수치·인용·결론을 근거 없이 사실로 단정한 경우',
  ],
  impact: ['되돌리기 어려운 작업', '삭제·배포·승인 범위 밖의 외부 전송·유료 실행 등 영향이 큰 경우'],
  privacy: ['민감정보 포함', '개인정보·비밀키·사내 제한 자료가 노출될 수 있는 경우'],
  validation: ['필수 검증', '요청한 결과와 필수 테스트를 확인하고, 실패·누락과 근거 부족을 구분'],
} as const
export type Rule = keyof typeof rules
export const ruleKeys = Object.keys(rules) as Rule[]
export const verificationLabels = {
  planned: '확인 예정',
  passed: '통과',
  failed: '실패',
  missing: '결과 누락',
  unverified: '확인 자료 부족',
} as const
export type Verification = {
  proof?: 'general' | 'pull' | 'merge' | 'release' | 'ci'
  target?: string
  criterion: string
  state: keyof typeof verificationLabels
  evidence: string
}
export type Finding = {
  code: Rule | 'unverified' | 'check' | 'blocked' | 'question' | 'save'
  excerpt?: string
  line?: number
  detail: string
  question: string
  options: string[]
  skipped?: boolean
}
export const skippable = (f: Finding) => f.code === 'unverified' || f.code === 'ungrounded'
export type Assessment = {
  verification: Verification[]
  summary: string
  basis: 'grounded' | 'generated' | 'uncertain' | 'na'
  sources: string[]
  findings: Finding[]
}
export type Settings = {
  approvalMode?: ApprovalMode
  parallel: number
  review: 'always' | 'changes' | 'rules'
  skill: boolean
  checks?: Rule[]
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
  memoryLimit: 88,
  autoMemory: true,
  syncSeconds: 4,
  policyVersion: 2,
}
export type Prompt = Options & {
  text: string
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
  basis?: Assessment['basis']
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
  reviewTransferAvailable?: boolean
  reviewEvidenceAvailable?: boolean
  gitReviewAvailable?: boolean
  scopedGitApprovalAvailable?: boolean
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
