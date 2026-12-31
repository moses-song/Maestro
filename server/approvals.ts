import { isAbsolute } from 'node:path'
import type { ApprovalRecord, Prompt, Task } from '../src/types.ts'
import type { Payload, Transport } from './codex.ts'
import { gitOperation, inProject, projectQuery, newFolder, onlyKeys, projectReads } from './approval-scope.ts'
import { fileApproval } from './edit-approval.ts'
import { trustedGitOperation } from './git-approval.ts'
import { operationReview } from './operation-review.ts'
import { typecheckPlan, trustedTypecheck } from './typecheck-approval.ts'

type Kind = ApprovalRecord['kind']
export type Decision = {
  kind: Kind
  action: 'allow' | 'ask' | 'deny'
  risk: string
  detail: string
  yes: Payload
  no: Payload
  verifyGit?: 'lookup' | 'pull' | 'localGit'
  verifyTypecheck?: boolean
}

export const credentialTools = new Set(['mimikatz', 'sekurlsa'])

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
):
  | Promise<{ git?: Decision['verifyGit']; registration?: Payload; typecheck?: string } | undefined>
  | undefined {
  if (plan.action !== 'ask' || task.approvalMode !== 'delegate') return
  const git = plan.verifyGit
  if (git) return trustedGitOperation(task.cwd, git).then((ok) => (ok ? { git } : undefined))
  if (plan.verifyTypecheck) {
    const command = p.command
    return trustedTypecheck(task.cwd, command).then((ok) => (ok ? { typecheck: command } : undefined))
  }
  if (plan.kind === 'plugin' && p.serverName === 'filesystem')
    return filesystemRegistration(rpc, p.threadId).then((registration) => registration && { registration })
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
  task: Task & Pick<Prompt, 'editScope'>,
  method: string,
  p: Payload,
  item?: Payload,
  registration?: Payload,
  verifiedGit?: Decision['verifyGit'],
  verifiedTypecheck?: string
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
                  [c.kind?.type, c.path, c.kind?.movePath ?? c.kind?.move_path, c.diff]
                    .filter(Boolean)
                    .join('\n')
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
  const review = operationReview(command ? p.command : undefined, plugin ? meta : undefined, credentialTools)
  if (review) return decide('ask', review)
  if (net || (permissions && p.permissions.network?.enabled) || p.additionalPermissions?.network?.enabled)
    return decide('ask', '외부 통신 권한입니다. 전송 대상과 내용을 확인하세요.')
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
    if (p.grantRoot != null || (p.cwd != null && p.cwd !== task.cwd))
      return decide('ask', '개별 파일 외에 요청한 폴더 권한이나 실행 위치를 확인하세요.')
    if (!changes || (item?.id != null && item.id !== p.itemId))
      return decide('ask', '이 요청과 일치하는 파일 변경 내용을 확인할 수 없습니다.')
    const reason = fileApproval(task, changes, task.editScope)
    if (reason) return decide('allow', reason)
    return decide(
      'ask',
      task.access !== 'workspace-write'
        ? '읽기 전용 업무에서 파일 변경을 요청했습니다.'
        : !task.editScope && changes.some((c: Payload) => c.kind?.type === 'update')
          ? '이번 업무 지시에서 기존 파일 수정 요청을 확인하지 못했습니다.'
          : !task.editScope &&
              changes.some((c: Payload) => c.kind?.type === 'add' && !/\.(md|txt)$/i.test(c.path))
            ? '현재 지시에서 프로젝트 소스 파일을 추가할 수정 범위를 확인하지 못했습니다.'
            : '수정 지시 범위 밖이거나 이동·삭제, 보호 대상 등 직접 확인할 파일 변경이 있습니다.'
    )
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
    (p.additionalPermissions == null || onlyKeys(p.additionalPermissions, [])) &&
    (p.proposedNetworkPolicyAmendments == null ||
      (Array.isArray(p.proposedNetworkPolicyAmendments) && !p.proposedNetworkPolicyAmendments.length)) &&
    !p.permissions &&
    (!item || (item.type === 'commandExecution' && item.command === p.command && item.cwd === p.cwd))
  ) {
    if (task.access === 'workspace-write' && p.cwd === task.cwd && typecheckPlan(p.command)) {
      if (verifiedTypecheck === p.command)
        return decide(
          'allow',
          '프로젝트의 Node와 TypeScript 실행 파일을 대조했습니다. 출력 없는 타입 검사만 허용합니다.'
        )
      return {
        ...decide('ask', '타입 검사에 사용할 실행 파일이나 프로젝트 설정이 확인된 범위와 일치하지 않습니다.'),
        verifyTypecheck: true,
      }
    }
    const query = projectQuery(task.cwd, p.cwd, p.command)
    if (query === 'restricted')
      return decide(
        'ask',
        '조회 대상 중 작업 폴더 안의 일반 파일·폴더로 확인할 수 없는 경로나 보호 대상이 있습니다.'
      )
    if (query === 'dashboard')
      return decide('allow', '로컬 Maestro 상태와 현재 프로젝트의 업무 정보, 허용된 파일·경로만 조회합니다.')
    if (query === 'local')
      return decide('allow', '허용된 파일·폴더, Maestro 스킬 또는 개발 환경 정보만 조회합니다.')
    if (query === 'localGit') {
      if (verifiedGit === 'localGit')
        return decide('allow', '저장소 설정과 각 명령을 확인한 로컬 Git·파일 조회입니다.')
      return {
        ...decide(
          'ask',
          '로컬 Git 조회 중 별도 프로그램이 실행되지 않는지 저장소 설정을 확인할 수 없습니다.'
        ),
        verifyGit: query,
      }
    }
    if (task.access === 'workspace-write' && newFolder(task.cwd, p.cwd, p.command))
      return decide('allow', '작업 폴더 안에 하위 폴더만 만듭니다.')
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
  return decide(
    'ask',
    '명령에 자동 승인 범위 밖의 동작이나 권한이 있습니다. 실제 실행 내용과 대상을 확인하세요.'
  )
}
