import { resolve } from 'node:path'
import { fileRepair, type Prompt, type Task } from '../src/types.ts'
import { inProject, onlyKeys, ordinaryContent } from './approval-scope.ts'

type Scope = Prompt['editScope']

// Keep only user text. In particular, a review question, a pasted patch or the
// tool's retry reason cannot authorize an edit.
function instructions(text: string) {
  return text
    .split(/^\[(?:참고용 이전 업무|참조 자료)/m, 1)[0]
    .replace(/^\[검토 질문(?: · 참고용)?\]\r?\n[\s\S]*?^\[사용자 (?:결정|답변 및 추가 지시)\]/gm, '')
    .replace(/^[ \t]*(?:\x60{3}|~~~)[\s\S]*?(?:^[ \t]*(?:\x60{3}|~~~)|$(?![\s\S]))/gm, '')
    .replace(/^[ \t]*(?:>|[+] |@@|예시\s*[:：]|example:).*$/gim, '')
    .trim()
}

// A pasted approval card is evidence, not a list of files the user wants
// edited. Keep the user's comments after the card, including follow-up
// directions on the same line as a question.
function withoutApprovalExamples(text: string) {
  return text
    .replace(
      /^(?:[a-z]:[\\/][^.\r\n]*\r?\n)?"[^"\r\n]*[\\/](?:pwsh|powershell)\.exe"[ \t]+-NoProfile[ \t]+-Command[ \t]+(?:'[^']*'|"(?:[^"\\]|\\[\s\S])*")+[ \t]*\r?$/gim,
      ''
    )
    .replace(
      /^(?:update|add|delete)\r?\n(?:[a-z]:[\\/]|\/)[^\r\n]*\r?\n[\s\S]*?(?=^[ \t]*(?:[-=]>|→|⇒|요청 설명 ·)|$(?![\s\S]))/gim,
      ''
    )
    .replace(/^[ \t]*요청 설명 ·[^\r\n]*$/gm, '')
}

// Only a decision for an outstanding validation row can supply a file name.
// The source list comes from Maestro's comparison table, never from reviewer prose.
export function requestedRepairs(task: Task | null, text: string) {
  if (task?.status !== 'review' || task.work?.stage !== 'after') return []
  const { sources, verification } = task.work
  const answers = new Set(
    instructions(text)
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
  )
  const choices =
    task.findings?.filter(
      (f) => f.code === 'validation' && !f.skipped && f.options.includes(fileRepair.option)
    ) || []
  if (!choices.length) return []
  // A quoted decision inside a question about the dashboard is not a selection.
  const selected = new Set(choices.map((f) => f.question + ' → ' + fileRepair.option))
  if ([...answers].some((line) => !selected.has(line) && /[?？]|예시|인용/.test(line))) return []
  const repairs: { path: string; evidence: string }[] = []
  for (const row of verification || []) {
    if (row.state !== 'failed' && row.state !== 'missing') continue
    const path = sources?.find((p) => row.criterion === '생성 · ' + p || row.criterion === '수정 · ' + p)
    if (!path) continue
    const answer = fileRepair.question(row.criterion) + ' → ' + fileRepair.option
    if (!selected.has(answer)) continue
    if (
      answers.has(answer) ||
      (choices.length === 1 && answers.size === 1 && answers.has(fileRepair.option))
    ) {
      repairs.push({ path, evidence: row.evidence })
    }
  }
  return repairs
}

const stop =
  /(?:수정|편집|변경|교체|바꾸|건드리|고치|작성|적용|작업|구현|반영|보완)(?:은|는|을|를|도)?\s*(?:하?지\s*(?:마|말|않)|금지|없이|중단|보류|그만)|(?:조회|분석|확인|검토|설명|제안|읽기|계획)만|읽기\s*전용|\b(?:do not|don't|never|no edits?|read.only|only (?:read|review|explain)|stop editing)\b/i
const ko =
  /(?:(?:수정|정정|변경|편집|보완|업데이트|반영|구현|개선|추가|적용|교체|리팩[터토]링|패치)(?:을|를)?\s*(?:해라?|하라|하세요|하도록\s*해|바랍니다|부탁(?:해|합니다|드립니다)?|(?:하고|한\s*(?:후|뒤))\s*(?:다시\s*)?(?:재?검증|확인)해)|바꿔|고쳐|고치세요)(?:\s*(?:줘요?|주(?:세요|십시오)|놔|둬))?(?:[.!。,\s]|$)/
const en = /^\s*(?:please\s+)?(?:edit|modify|update|fix|change|patch|implement|refactor|revise)\s+\S/i
const example = /[?？]|예를\s*들어|(?:해라?|해줘|바꿔|고쳐)\s*(?:등의|같은|라는|라고)/

// Preserve quoted file names but not instructions inside quotes. Absolute paths
// from Windows Explorer may have unquoted spaces in the workspace name.
function fileNames(clause: string) {
  const paths =
    /(["'\x60])([^"'\x60\r\n]+\.[a-z][a-z0-9]{0,11})\1|(?:^|[\s(,])((?:[a-z]:[\\/]|\/)[^"<>|?*\r\n,]*?\.[a-z][a-z0-9]{0,11}|[^\s"'<>(),\x60]+\.[a-z][a-z0-9]{0,11})(?![a-z0-9_-]|\.[a-z0-9])/gi
  return Array.from(clause.matchAll(paths), (m) => m[2] || m[3])
}

// A bare path can identify an edit target across a line break or before an
// arrow. Never retain a whole question or example as a path.
function barePath(line: string) {
  const value = line.trim().replace(/^[-*]\s+/, '')
  const [name] = fileNames(value)
  return name === value.replace(/^(["'\x60])(.+)\1$/, '$2') ? name : undefined
}

export function requestedEdits(text: string, previous?: Scope): Scope {
  const request = instructions(withoutApprovalExamples(text))
    .replace(/^(.*?)(?:→|⇒|[-=]>)[ \t]*/gm, (_, left: string) =>
      barePath(left) || !/[?？]/.test(left) ? left.trim() + ' ' : ''
    )
    .replace(/“([^”\n]*)”|‘([^’\n]*)’|(["'\x60])([^\n]*?)\3/g, (_, a, b, _quote, c) => {
      const value = a ?? b ?? c
      return /\.[a-z][a-z0-9]{0,11}$/i.test(value) ? '"' + value + '"' : ' '
    })
    .replace(/([?？])[ \t]+/g, '$1\n')
  const targets = new Set<string>()
  const excluded = new Set<string>()
  const listed: string[] = []
  let edit = false
  // A reference or prohibition on A is not a grant for A, nor a veto on a
  // separate instruction to edit B. Never widen a named request to the project.
  const boundary =
    /\r?\n|[.!;。]\s+|(?<=말고|참고해서|참조해서|참고하여|참조하여|참고하고|참조하고|참고해|읽기만 하고|읽고|기준으로|그대로 두고|참고|참조|참고용)(?:,\s*|\s+)|\s+and\s+(?=edit|modify|update|change|fix|read)|\s+(?=using\s+|with reference to\s+)/i
  for (const clause of request.split(boundary)) {
    const names = fileNames(clause)
    if (stop.test(clause)) {
      if (!names.length) return
      for (const name of names) excluded.add(name)
      continue
    }
    if (example.test(clause) || /(?:새|신규)\s*(?:파일|문서|폴더)(?:을|를|만)?\s*추가/.test(clause)) continue
    if (names.length) {
      const name = barePath(clause)
      if (name) listed.push(name)
    }
    const narrowing =
      previous &&
      names.length &&
      /만\s*$/.test(clause) &&
      (previous === 'project' || names.every((name) => previous.includes(name)))
    if (ko.test(clause) || en.test(clause) || narrowing) {
      edit = true
      for (const name of names) targets.add(name)
    }
  }
  if (!edit) return excluded.size ? undefined : previous
  if (!targets.size) for (const name of listed) targets.add(name)
  if (targets.size) {
    const allowed = [...targets].filter((name) => !excluded.has(name))
    return allowed.length ? allowed : undefined
  }
  if (excluded.size || fileNames(request).length) return
  return previous ?? 'project'
}

function matches(scope: Scope, root: string, path: string) {
  if (scope === 'project') return true
  const key = (name: string) => {
    const full = resolve(root, name)
    return process.platform === 'win32' ? full.toLowerCase() : full
  }
  return !!scope?.some((name) => key(name) === key(path))
}

export function fileApproval(task: Task, changes: unknown, scope: Scope) {
  if (task.access !== 'workspace-write' || !Array.isArray(changes) || !changes.length || changes.length > 32)
    return
  let edited = false
  let createdSource = false
  for (const c of changes) {
    if (
      !onlyKeys(c, ['path', 'kind', 'diff']) ||
      typeof c.path !== 'string' ||
      typeof c.diff !== 'string' ||
      c.diff.length > 64000
    )
      return
    if (onlyKeys(c.kind, ['type']) && c.kind.type === 'add') {
      if (Array.isArray(scope) && !matches(scope, task.cwd, c.path)) return
      if (!ordinaryContent(c.diff)) return
      if (!inProject(task.cwd, c.path, 'new')) {
        if (!matches(scope, task.cwd, c.path) || !c.diff.trim() || !inProject(task.cwd, c.path, 'newSource'))
          return
        createdSource = true
      }
      continue
    }
    if (
      !onlyKeys(c.kind, ['type', 'move_path', 'movePath']) ||
      c.kind.type !== 'update' ||
      c.kind.move_path != null ||
      c.kind.movePath != null ||
      !matches(scope, task.cwd, c.path) ||
      !inProject(task.cwd, c.path, 'edit')
    )
      return
    // The original is inspected locally. Only added lines introduce new values.
    const additions = (c.diff as string).split(/\r?\n/).filter((line) => line.startsWith('+'))
    if (!additions.some((line) => !line.startsWith('+++ ') && line.slice(1).trim())) return
    if (!ordinaryContent(additions.map((line) => line.slice(1)).join('\n'))) return
    edited = true
  }
  return createdSource
    ? '이번 수정 지시 범위에서 기존 파일을 덮어쓰지 않고 프로젝트 소스·테스트 파일을 추가합니다.'
    : edited
      ? '이번 업무에서 요청한 작업 폴더 안의 파일 수정을 한 번 허용합니다.'
      : '기존 파일을 덮어쓰지 않고 새 텍스트 문서를 만듭니다.'
}
