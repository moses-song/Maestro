import { resolve } from 'node:path'
import type { Prompt, Task } from '../src/types.ts'
import { inProject, onlyKeys, ordinaryContent } from './approval-scope.ts'

type Scope = Prompt['editScope']

// Use the current user's instructions before attaching review questions, quoted
// material and assistant messages. Recalculate on steering, never from an RPC reason.
export function requestedEdits(text: string, previous?: Scope): Scope {
  const request = text
    .split(/^\[(?:참고용 이전 업무|참조 자료)/m, 1)[0]
    .replace(/^\[검토 질문(?: · 참고용)?\]\r?\n[\s\S]*?^\[사용자 (?:결정|답변 및 추가 지시)\]/gm, '')
    .replace(/^(?:\x60{3}|~~~)[\s\S]*?(?:^(?:\x60{3}|~~~)|$(?![\s\S]))/gm, '')
    .replace(/^[ \t]*(?:>|[+] |@@|예시\s*[:：]|example:).*$/gim, '')
    .replace(/^.*?→\s*/gm, '')
    .trim()
  const stop =
    /(?:수정|편집|변경|교체|바꾸|건드리|고치|작성|적용|작업|구현|반영)(?:은|는|을|를|도)?\s*(?:하?지\s*(?:마|말|않)|금지|없이|중단|보류)|(?:조회|분석|확인|검토|설명|제안|읽기|계획)만|읽기\s*전용|\b(?:do not|don't|never|no edits?|read.only|only (?:read|review|explain))\b/i
  if (stop.test(request)) return
  const ko =
    /(?:(?:수정|변경|편집|업데이트|반영|구현|개선|추가|적용|교체|리팩[터토]링|패치)(?:을|를)?\s*(?:해라?|하라|하세요|바랍니다|부탁(?:해|합니다|드립니다)?)|바꿔|고쳐|고치세요)(?:\s*(?:줘요?|주(?:세요|십시오)|놔|둬))?(?:[.!。,\s]|$)/
  const en = /^\s*(?:please\s+)?(?:edit|modify|update|fix|change|patch|implement|refactor|revise)\s+\S/i
  const directive = request
    .split(/\r?\n/)
    .some(
      (line) =>
        !/[?？]|예시|인용|예를\s*들어|(?:해라?|해줘|바꿔|고쳐)\s+(?:등의|같은|라는|라고)/.test(line) &&
        (ko.test(line) || en.test(line))
    )
  if (!directive) return previous
  // Quoted paths may contain spaces. Sentence-ending punctuation is not part of a filename.
  const names: string[] = []
  const paths =
    /(["'\x60])([^"'\x60\r\n]+\.[a-z][a-z0-9]{0,11})\1|(?:^|[\s(,])([^\s"'<>(),\x60]+\.[a-z][a-z0-9]{0,11})(?![a-z0-9_-])/gim
  for (const match of request.matchAll(paths)) names.push(match[2] || match[3])
  return names.length ? names : (previous ?? 'project')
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
  for (const c of changes) {
    if (
      !onlyKeys(c, ['path', 'kind', 'diff']) ||
      typeof c.path !== 'string' ||
      typeof c.diff !== 'string' ||
      c.diff.length > 64000
    )
      return
    if (onlyKeys(c.kind, ['type']) && c.kind.type === 'add') {
      if (!ordinaryContent(c.diff) || !inProject(task.cwd, c.path, 'new')) return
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
    const additions = (c.diff as string)
      .split(/\r?\n/)
      .filter((line) => line.startsWith('+') && !line.startsWith('+++ '))
      .map((line) => line.slice(1))
      .join('\n')
    if (!additions.trim() || !ordinaryContent(additions)) return
    edited = true
  }
  return edited
    ? '이번 업무에서 요청한 작업 폴더 안의 파일 수정을 한 번 허용합니다.'
    : '기존 파일을 덮어쓰지 않고 새 텍스트 문서를 만듭니다.'
}
