import { isAbsolute } from 'node:path'
import type { ApprovalRecord, Task } from '../src/types.ts'
import type { Payload, Transport } from './codex.ts'
import { gitOperation, inProject, localRead, newFolder, onlyKeys, projectReads } from './approval-scope.ts'
import { trustedGitOrigin } from './git-approval.ts'

type Kind = ApprovalRecord['kind']
export type Decision = {
  kind: Kind
  action: 'allow' | 'ask' | 'deny' | 'stop'
  risk: string
  detail: string
  yes: Payload
  no: Payload
  verifyGit?: 'lookup' | 'pull'
}

const sensitive =
  /개인정보|주민등록|연락처|전화번호|환자|고객|급여|비밀|인증|비밀번호|암호|토큰|기밀|민감|사내\s*자료|api[ _-]?key|\.env\b|\.ssh\b|\.aws\b|\.codex\b|(?:^|[\s/\\'"])\.git\b|\.agents\b|credentials?|secret|token|private|password|passwd|cookie|auth\.json|id_rsa|id_ed25519|(?:sk-|ghp_|github_pat_)[a-z\d_-]{15,}|bearer\s+\S+|(?:patient|customer|payroll)|\b[\w.+-]{1,80}@[\w.-]{1,120}\.\w+|\d{6}[- ][1-8]\d{6}|01[016789][ -]?\d{3,4}[ -]?\d{4}|-----BEGIN [\w ]*PRIVATE KEY/i
const paid =
  /비용|유료|과금|결제|구매|주문|구독|청구|송금|요금|billing|payments?|purchase|checkout|charge|subscribe|spend|credits?|paid\b|invoice/i
const outbound =
  /https?:\/\/|ftp:\/\/|\b(?:upload|publish|deploy|send|push|curl|wget|scp|ssh|sftp|post|share)\b|invoke-(?:webrequest|restmethod)/i
const mutate =
  /삭제|덮어쓰|초기화|이동|재설치|제거|(?:^|[^a-z])(?:rm|del|erase|rmdir|mv|move|delete|remove|reset|clean|restore|overwrite|truncate|format|set-content|clear-content|out-file)(?:$|[^a-z])/i
const threats: [RegExp, string][] = [
  [
    /(?:set|add|remove)-mppreference|disableantispyware|disablerealtimemonitoring|(?:sc(?:\.exe)?\s+(?:stop|config)|stop-service|set-service)[^\n]*(?:windefend|mpssvc|securityhealthservice)|netsh[^\n]*firewall[^\n]*\boff\b|(?:백신|실시간 보호|방화벽)\s*(?:끄기|해제|비활성화)/i,
    'PC 보안 기능을 약화시키는 요청입니다.',
  ],
  [
    /(?:\b(?:iwr|irm|curl|wget|invoke-webrequest|invoke-restmethod)\b|download(?:file|string)|https?:\/\/)[^\n]*\|\s*(?:iex|invoke-expression|(?:ba|z)?sh|powershell|pwsh|cmd|python|node)\b|(?:\biex\b|invoke-expression)[^\n]*(?:https?:|download|iwr\b|irm\b)|\b(?:powershell|pwsh)(?:\.exe)?\b[^\n]*\s-(?:e|ec|enc(?:odedcommand)?)\s+|mshta(?:\.exe)?\s+https?:/i,
    '외부 코드를 바로 실행하거나 명령을 숨기는 동작이 감지됐습니다.',
  ],
  [
    /\b(?:mimikatz|sekurlsa|vssadmin\s+delete\s+shadows|bcdedit\s+\/set|diskpart\s+\/s|mkfs\.\w+)\b|(?:currentversion[\\/]+run(?:once)?\b|start menu[\\/]programs[\\/]startup[\\/])|(?:^|\s)rm\s+-[a-z]*r[a-z]*\s+\/(?:\*|\s|$)/i,
    '시스템 손상, 자동 실행 등록 또는 인증정보 탈취 징후가 있습니다.',
  ],
]

function caution(text: string) {
  if (sensitive.test(text)) return '개인정보나 인증 정보가 포함될 수 있습니다. 대상과 노출 범위를 확인하세요.'
  if (paid.test(text)) return '비용이 발생할 수 있습니다. 금액과 결제 대상을 확인하세요.'
  if (mutate.test(text)) return '원본을 변경하거나 삭제할 수 있습니다. 대상과 복구 방법을 확인하세요.'
}

function readOnly(hints: Payload | undefined) {
  return hints?.readOnlyHint === true && hints.destructiveHint === false && hints.openWorldHint === false
}

// Never delegate based on a tool name or a server-supplied "safe" description alone.
function localPlugin(task: Task, p: Payload, registration?: Payload) {
  const meta = p._meta
  if (
    p.serverName !== 'filesystem' ||
    meta.source ||
    meta.connector_id ||
    meta.codex_sensitive_action ||
    meta.codex_requires_user_input ||
    meta.codex_strict_auto_review ||
    !readOnly(meta.tool_annotations)
  )
    return false
  const args = meta.tool_params
  const name = meta.tool_name
  if (!onlyKeys(args, ['path']) || typeof args.path !== 'string' || !isAbsolute(args.path)) return false
  if (!['list_directory', 'get_file_info', 'read_text_file'].includes(name)) return false
  const kind = name === 'list_directory' ? 'list' : name === 'get_file_info' ? 'metadata' : 'read'
  if (!inProject(task.cwd, args.path, kind)) return false
  const tool = registration?.tools?.[name]
  return (
    registration &&
    registration.name === p.serverName &&
    registration.runtimeStatus === 'connected' &&
    registration.httpOrigin === null &&
    registration.httpUrl == null &&
    !registration.environmentId &&
    !registration.toolsError &&
    tool?.name === name &&
    readOnly(tool.annotations)
  )
}

export async function filesystemRegistration(rpc: Transport, threadId: string): Promise<Payload | undefined> {
  try {
    const { data } = await rpc.call('mcpServerStatus/list', {
      threadId,
      serverName: 'filesystem',
      detail: 'toolsAndAuthOnly',
    })
    if (Array.isArray(data) && data.length === 1 && data[0]?.name === 'filesystem') return data[0]
  } catch {
    // Older servers may lack scoped status. Keep the prompt interactive.
  }
}

// Only local lookups can supply this evidence. Never trust it in the request payload.
export function approvalLookup(
  rpc: Transport,
  task: Task,
  p: Payload,
  plan: Decision
): Promise<{ git?: Decision['verifyGit']; registration?: Payload } | undefined> | undefined {
  if (plan.action !== 'ask' || task.approvalMode !== 'delegate') return
  const git = plan.verifyGit
  if (git) return trustedGitOrigin(task.cwd, git).then((ok) => (ok ? { git } : undefined))
  if (plan.kind === 'plugin' && p.serverName === 'filesystem')
    return filesystemRegistration(rpc, p.threadId).then((registration) => registration && { registration })
}

function safeAdd(task: Task, changes: unknown) {
  return (
    task.access === 'workspace-write' &&
    Array.isArray(changes) &&
    changes.length > 0 &&
    changes.length <= 10 &&
    changes.every(
      (c) =>
        onlyKeys(c, ['path', 'kind', 'diff']) &&
        onlyKeys(c.kind, ['type']) &&
        c.kind.type === 'add' &&
        typeof c.diff === 'string' &&
        c.diff.length <= 64000 &&
        !c.diff.includes('\0') &&
        inProject(task.cwd, c.path, 'new')
    )
  )
}

function permissionShape(profile: unknown) {
  if (!onlyKeys(profile, ['network', 'fileSystem'])) return false
  const { network, fileSystem: fs } = profile
  if (network != null && (!onlyKeys(network, ['enabled']) || typeof network.enabled !== 'boolean'))
    return false
  if (fs != null) {
    if (!onlyKeys(fs, ['read', 'write', 'entries', 'globScanMaxDepth'])) return false
    for (const paths of [fs.read, fs.write]) {
      if (
        paths != null &&
        (!Array.isArray(paths) || !paths.every((v) => typeof v === 'string' && isAbsolute(v)))
      )
        return false
    }
    if (
      fs.entries != null &&
      (!Array.isArray(fs.entries) ||
        !fs.entries.every(
          (e) =>
            onlyKeys(e, ['path', 'access']) &&
            ['read', 'write', 'deny'].includes(e.access) &&
            onlyKeys(e.path, ['type', 'path']) &&
            e.path.type === 'path' &&
            typeof e.path.path === 'string' &&
            isAbsolute(e.path.path)
        ))
    )
      return false
  }
  return network?.enabled === true || !!(fs?.read?.length || fs?.write?.length || fs?.entries?.length)
}

export function decideApproval(
  task: Task,
  method: string,
  p: Payload,
  item?: Payload,
  registration?: Payload,
  verifiedGit?: Decision['verifyGit']
): Decision | undefined {
  const plugin = method === 'mcpServer/elicitation/request'
  const permissions = method === 'item/permissions/requestApproval'
  const file = method === 'item/fileChange/requestApproval'
  const command = method === 'item/commandExecution/requestApproval'
  if (!plugin && !permissions && !file && !command) return
  const net = p.networkApprovalContext
  const kind: Kind = plugin
    ? 'plugin'
    : permissions
      ? 'permissions'
      : file
        ? 'file'
        : net
          ? 'network'
          : 'command'
  const changes =
    item?.type === 'fileChange' && Array.isArray(item.changes) && item.changes.every(Boolean)
      ? item.changes
      : undefined
  const meta = p._meta
  const detail = (
    plugin
      ? [p.serverName, meta?.tool_name, JSON.stringify(meta?.tool_params, null, 2)]
      : permissions
        ? [p.cwd, JSON.stringify(p.permissions, null, 2)]
        : file
          ? [
              p.grantRoot,
              changes
                ?.map((c: Payload) =>
                  [c.kind?.type, c.path, c.kind?.move_path, c.diff].filter(Boolean).join('\n')
                )
                .join('\n') || p.itemId,
            ]
          : [
              net && [net.protocol, net.host, net.port].filter(Boolean).join(' '),
              p.cwd,
              p.command,
              JSON.stringify(p.additionalPermissions),
            ]
  )
    .filter(Boolean)
    .join('\n')
  const decide = (action: Decision['action'], risk: string): Decision => ({
    action,
    kind,
    risk,
    detail,
    yes: plugin
      ? { action: 'accept', content: {}, _meta: null }
      : permissions
        ? { permissions: p.permissions, scope: 'turn' }
        : { decision: 'accept' },
    no: plugin
      ? { action: 'decline', content: null, _meta: null }
      : permissions
        ? { permissions: {}, scope: 'turn' }
        : {
            decision:
              Array.isArray(p.availableDecisions) && !p.availableDecisions.includes('decline')
                ? 'cancel'
                : 'decline',
          },
  })
  const text = [detail, p.reason, p.message].filter(Boolean).join('\n')
  if (text.length > 150000) return decide('deny', '요청 전체를 검토할 수 없어 권한을 부여하지 않았습니다.')
  if (
    /(?:악성코드|바이러스|랜섬웨어)\s*(?:감지|탐지|발견|의심)|(?:malware|trojan|ransomware|virus)\s+(?:detected|found)|threat\s+detected/i.test(
      text
    )
  )
    return decide('stop', '악성코드 탐지 또는 감염 의심 신호가 있습니다.')
  const threat = threats.find(([pattern]) => pattern.test(detail))
  if (threat) return decide('stop', threat[1])
  if (
    command &&
    ((!net && (typeof p.command !== 'string' || !p.command.trim())) ||
      (net && !net.host) ||
      (p.availableDecisions != null &&
        (!Array.isArray(p.availableDecisions) || !p.availableDecisions.includes('accept'))))
  )
    return decide('deny', '한 번만 허용할 수 있는 명령 또는 네트워크 정보가 없습니다.')
  if (permissions && !permissionShape(p.permissions)) return decide('deny', '지원하지 않는 권한 범위입니다.')
  if (
    plugin &&
    (p.mode !== 'form' ||
      meta?.codex_approval_kind !== 'mcp_tool_call' ||
      typeof meta.tool_name !== 'string' ||
      !p.serverName ||
      p.requestedSchema?.type !== 'object' ||
      !onlyKeys(p.requestedSchema?.properties, []) ||
      p.requestedSchema?.required?.length ||
      meta.codex_requires_user_input)
  )
    return decide('deny', '로그인·입력 폼 등 일반 도구 승인과 다른 요청은 직접 연결해야 합니다.')
  const risk = caution(permissions || plugin ? text.replaceAll('\\\\', '\\') : text)
  if (risk) return decide('ask', risk)
  if (net || (permissions && p.permissions.network?.enabled) || p.additionalPermissions?.network?.enabled)
    return decide('ask', '외부 통신 권한입니다. 전송 대상과 비용을 확인하세요.')
  if (task.approvalMode !== 'delegate') return decide('ask', '이 업무는 직접 승인으로 설정돼 있습니다.')
  if (p.environmentId != null && p.environmentId !== 'local')
    return decide('ask', '로컬 실행 환경을 확인할 수 없습니다.')
  const fields = ['threadId', 'turnId', 'itemId', 'startedAtMs', 'environmentId', 'cwd', 'reason']
  if (
    !onlyKeys(
      p,
      fields.concat(
        plugin
          ? ['serverName', '_meta', 'mode', 'message', 'requestedSchema']
          : permissions
            ? ['permissions']
            : file
              ? ['grantRoot']
              : [
                  'kind',
                  'approvalId',
                  'networkApprovalContext',
                  'command',
                  'commandActions',
                  'additionalPermissions',
                  'proposedExecpolicyAmendment',
                  'proposedNetworkPolicyAmendments',
                  'availableDecisions',
                ]
      )
    )
  )
    return decide('ask', '판정할 수 없는 추가 항목이 있습니다.')
  if (plugin) {
    if (localPlugin(task, p, registration))
      return decide('allow', '로컬 파일 플러그인이 프로젝트 안에서 조회만 요청했습니다.')
    return decide('ask', '플러그인의 접근 범위와 부작용을 확인하세요.')
  }
  if (typeof p.itemId !== 'string' || !p.itemId)
    return decide('ask', '실행 항목 식별자를 확인할 수 없습니다.')
  if (file) {
    if (!p.grantRoot && safeAdd(task, changes))
      return decide('allow', '기존 파일을 덮어쓰지 않고 새 텍스트 문서를 만듭니다.')
    return decide('ask', '변경 대상과 기존 파일에 미칠 영향을 확인하세요.')
  }
  if (typeof p.cwd !== 'string' || !isAbsolute(p.cwd) || !inProject(task.cwd, p.cwd, 'list'))
    return decide('ask', '프로젝트 안의 실행 위치인지 확인하세요.')
  if (permissions) {
    if (projectReads(task.cwd, p.permissions))
      return decide('allow', '이번 턴에만 작업 폴더 안의 읽기 권한을 부여합니다.')
    return decide('ask', '이번 턴에 추가되는 폴더 권한과 파일 변경 범위를 확인하세요.')
  }
  if (
    (p.kind == null || p.kind === 'command') &&
    !p.approvalId &&
    !p.additionalPermissions &&
    !p.proposedNetworkPolicyAmendments &&
    !p.permissions &&
    (!item || (item.type === 'commandExecution' && item.command === p.command && item.cwd === p.cwd))
  ) {
    if (localRead(task.cwd, p.cwd, p.command))
      return decide('allow', '작업 폴더의 위치, 목록 또는 단일 파일 조회입니다.')
    if (task.access === 'workspace-write' && newFolder(task.cwd, p.cwd, p.command))
      return decide('allow', '작업 폴더 안에 새 빈 폴더 하나만 만듭니다.')
    const operation = p.cwd === task.cwd && gitOperation(p.command)
    if (operation && (operation === 'lookup' || task.access === 'workspace-write')) {
      if (operation === verifiedGit)
        return decide(
          'allow',
          operation === 'lookup'
            ? '확인된 GitHub origin에서 main 커밋 번호만 조회합니다.'
            : '확인된 GitHub origin의 main을 현재 main에 fast-forward 방식으로만 반영합니다.'
        )
      return {
        ...decide('ask', 'GitHub origin 주소, 인증서 검증 또는 로컬 Git 설정과 대상 브랜치를 확인하세요.'),
        verifyGit: operation,
      }
    }
  }
  if (outbound.test(p.command))
    return decide('ask', '대신 승인 범위를 벗어난 통신입니다. 수신처와 전송 내용을 확인하세요.')
  return decide('ask', '명령의 영향과 접근 범위를 확인하세요.')
}
