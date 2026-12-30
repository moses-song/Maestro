import type { Payload } from './codex.ts'

// Parse literal invocations for explanations only. A match can request review,
// never grant permission. Compound or dynamic commands still use the normal
// permission checks in approvals.ts.
function words(text: string) {
  const args: string[] = []
  const token = /(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s"';&|<>()]+))(?:[ \t]+|$)/y
  while (token.lastIndex < text.length) {
    const part = token.exec(text)
    if (!part || args.length >= 256) return []
    args.push(part[1] ?? part[2] ?? part[3])
  }
  return args
}

function invocation(command: unknown) {
  if (typeof command !== 'string' || command.length > 16000) return []
  const raw = command.trim()
  const ps =
    /^(?:"[^"]*\\(?:pwsh|powershell)\.exe"|(?:pwsh|powershell)(?:\.exe)?)\s+(?:(?:-NoLogo|-NoProfile|-NonInteractive)\s+)*-(?:Command|c)\s+(.+)$/i.exec(
      raw
    )
  const shell = /^\/(?:usr\/)?bin\/(?:ba|z)?sh -c (.+)$/.exec(raw)
  let line = ps?.[1] ?? shell?.[1] ?? raw
  if (ps || shell) {
    line = line.replace(/^(['"])(.*)\1$/, '$2').replaceAll("'\"'\"'", "'")
  }
  const args = words(line.trim().replace(/^&\s+/, ''))
  if (args.length)
    args[0] = args[0]
      .split(/[\\/]/)
      .at(-1)!
      .toLowerCase()
      .replace(/\.(exe|cmd)$/, '')
  return args
}

const billable = new Map([
  ['aws ec2 run-instances', 'AWS EC2 인스턴스 생성·가동'],
  ['aws ec2 start-instances', 'AWS EC2 인스턴스 시작'],
  ['aws ec2 create-volume', 'AWS EBS 볼륨 생성'],
  ['aws rds create-db-instance', 'AWS RDS 인스턴스 생성'],
  ['aws rds start-db-instance', 'AWS RDS 인스턴스 시작'],
  ['aws eks create-cluster', 'AWS EKS 클러스터 생성'],
  ['aws sagemaker create-training-job', 'AWS SageMaker 학습 시작'],
  ['gcloud compute instances create', 'Google Cloud VM 생성'],
  ['gcloud compute instances start', 'Google Cloud VM 시작'],
  ['az vm create', 'Azure VM 생성'],
  ['az vm start', 'Azure VM 시작'],
  ['stripe charges create', 'Stripe 결제'],
  ['stripe payment_intents confirm', 'Stripe 결제 확정'],
  ['stripe subscriptions create', 'Stripe 구독 생성'],
  ['stripe invoices pay', 'Stripe 청구서 결제'],
])
const awsOptions = new Set([
  '--profile',
  '--region',
  '--output',
  '--endpoint-url',
  '--cli-read-timeout',
  '--cli-connect-timeout',
  '--query',
  '--ca-bundle',
])
const previewFlags = new Set([
  '--help',
  '-h',
  '--version',
  '--generate-cli-skeleton',
  '--dry-run',
  '--validate-only',
])

function paidCommand(args: string[]) {
  const [program, ...params] = args
  if (params.some((arg) => previewFlags.has(arg.split('=')[0]) && !arg.endsWith('=false'))) return
  if (program === 'aws') {
    while (params[0]?.startsWith('--')) {
      const [key, value] = params.shift()!.split('=')
      if (awsOptions.has(key) && value === undefined) params.shift()
    }
    if (params[2] === 'help') return
  }
  const width = program === 'gcloud' ? 3 : 2
  return billable.get([program, ...params.slice(0, width)].join(' '))
}

function paidTool(meta: Payload) {
  const params = meta.tool_params
  if (
    params?.DryRun === true ||
    params?.dry_run === true ||
    params?.dryRun === true ||
    params?.validateOnly === true
  )
    return
  const name = meta.tool_name.toLowerCase().replaceAll('-', '_')
  for (const [key, description] of billable) {
    if (key.replaceAll(' ', '_').replaceAll('-', '_') === name) return description
  }
  if (name === 'call_aws' && typeof params?.cli_command === 'string')
    return paidCommand(invocation(params.cli_command))
}

const extractionTools = new Set([
  'dump_credentials',
  'extract_credentials',
  'dump_browser_passwords',
  'secretsdump.py',
])
function credentialAccess(args: string[], names: ReadonlySet<string>) {
  const tool = args[0]?.toLowerCase().replaceAll('-', '_')
  if (!tool) return false
  if (names.has(tool.split('::')[0]) || extractionTools.has(tool)) return true
  if (['python', 'python3', 'py'].includes(tool)) {
    const script = args[1]?.split(/[\\/]/).at(-1)?.toLowerCase()
    return !!script && extractionTools.has(script)
  }
  return false
}

export function operationReview(
  command: unknown,
  meta: Payload | undefined,
  credentialTools: ReadonlySet<string>
) {
  const args = meta ? [meta.tool_name] : invocation(command)
  if (credentialAccess(args, credentialTools))
    return '인증정보 추출 도구 실행 요청입니다. 대상과 필요성을 직접 확인하세요.'
  const action = meta ? paidTool(meta) : paidCommand(args)
  if (action) return action + ' 요청입니다. 실행 전 추가 비용과 대상을 확인하세요.'
}
