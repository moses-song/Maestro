import { stripVTControlCharacters } from 'node:util'
import type { CommandEvidence } from '../src/review-evidence.ts'
import { worktreeObservation } from './git-worktree.ts'

// Parse only a standalone read, never agent prose, a command pipeline that
// can replace the result, or a JSON fragment embedded in arbitrary logs.
const hash = /^[a-f0-9]{40}$/i
const version = /^v\d{1,6}\.\d{1,6}\.\d{1,6}$/
const repo = /^[\w.-]{1,100}\/[\w.-]{1,100}$/
type Operation = 'refs' | 'commit' | 'release' | 'ci' | 'history'
export function unwrapCommand(raw: string) {
  if (raw.length > 4096) return
  const shell =
    /^(?:"[A-Za-z]:[\\/][^";|\r\n]*[\\/](?:pwsh|powershell)\.exe"|(?:[A-Za-z]:[\\/][\w.\\/-]*[\\/])?(?:pwsh|powershell)(?:\.exe)?)\s+(?:(?:-NoProfile|-NonInteractive)\s+)*-Command\s+([\s\S]+)$/i.exec(
      raw.trim()
    )
  let cmd = (shell?.[1] || raw).trim()
  if (shell && /^(['"])[\s\S]*\1$/.test(cmd)) cmd = cmd.slice(1, -1)
  const posix = /^(?:\/(?:usr\/)?bin\/)?(?:bash|zsh|sh) -l?c (['"])([\s\S]*)\1$/.exec(cmd)
  if (posix) cmd = posix[2]
  if (shell) cmd = cmd.replaceAll('\\"', '"')
  return cmd
}
function readCommand(
  cmd: string
): { operation: Operation; target?: string; repository?: string; tip?: string } | undefined {
  if (cmd.length > 1500 || /[\r\n;&<>$\x60]/.test(cmd)) return
  const history = /^git(?:\.exe)? merge-base --is-ancestor ([a-f0-9]{40}) ([a-f0-9]{40})$/i.exec(cmd)
  if (history)
    return { operation: 'history', target: history[1].toLowerCase(), tip: history[2].toLowerCase() }
  if (
    /^git(?:\.exe)? ls-remote (?:--refs )?origin(?: refs\/(?:heads\/main|tags\/v\d+\.\d+\.\d+))*$/i.test(cmd)
  )
    return {
      operation: 'refs',
      target: cmd.includes('refs/tags/') && !cmd.includes('refs/heads/main') ? 'tags' : undefined,
    }
  if (
    /^git(?:\.exe)? (?:log -1|show -s) --(?:pretty=)?format[=:]['"]?%H %P['"]?(?: (?:HEAD|main|[0-9a-f]{7,40}))?$/i.test(
      cmd
    )
  )
    return { operation: 'commit' as const }
  const view = /^gh(?:\.exe)? (release|run) view (v\d+\.\d+\.\d+|\d+) --json [a-zA-Z,]+$/.exec(cmd)
  if (view) return { operation: view[1] === 'run' ? ('ci' as const) : ('release' as const), target: view[2] }
  const api =
    /^(?:gh(?:\.exe)? api \/?|(?:Invoke-RestMethod(?: -Uri)?|curl(?:\.exe)?(?: -[fsSL]+)?) ['"]?https:\/\/api\.github\.com\/)repos\/([\w.-]+\/[\w.-]+)\/(releases\/tags|actions\/runs|commits)\/([\w.-]+)['"]?(?: \| ConvertTo-Json(?: -Depth [1-9]\d?)?(?: -Compress)?)?$/i.exec(
      cmd
    )
  if (!api || !repo.test(api[1])) return
  const operation: Operation = api[2] === 'commits' ? 'commit' : api[2] === 'actions/runs' ? 'ci' : 'release'
  return { operation, target: api[3], repository: api[1] }
}

const names = {
  refs: 'git ls-remote',
  commit: 'Git commit',
  release: 'GitHub release',
  ci: 'GitHub Actions',
  history: 'git merge-base',
}
export function gitObservation(
  raw: string,
  output: string,
  ok: boolean,
  exitCode?: number,
  truncated = false
): Partial<CommandEvidence> | undefined {
  const cmd = unwrapCommand(raw)
  if (!cmd) return
  const local = worktreeObservation(cmd, output, ok, exitCode, truncated)
  if (local) return local
  const read = readCommand(cmd)
  if (!read) return
  const { operation, target, repository } = read
  const command = names[operation]
  if (operation === 'history') {
    if (!target || !read.tip || (!ok && exitCode !== 1)) return { command }
    return { command, ancestor: { commit: target.slice(0, 12), tip: read.tip.slice(0, 12), included: ok } }
  }
  const query =
    operation === 'refs'
      ? target
      : target &&
          (operation === 'release' ? version.test(target) : operation === 'ci' && /^\d{1,18}$/.test(target))
        ? target
        : undefined
  if (!ok || output.length > 128000) return { command, query }
  const text = stripVTControlCharacters(output).trim()
  if (operation === 'refs') {
    const refs: string[] = []
    for (const line of text.split(/\r?\n/)) {
      const ref = /^([0-9a-f]{40})\s+refs\/(heads\/main|tags\/v\d+\.\d+\.\d+)$/.exec(line)
      if (ref && ref[2].length < 48) refs.push(ref[2] + ' ' + ref[1].slice(0, 12))
    }
    return { command, query, remoteRefs: refs.slice(0, 6) }
  }
  if (operation === 'commit' && !target) {
    const [sha, ...parents] = text.split(' ')
    if (hash.test(sha) && parents.length <= 8 && parents.every((s) => hash.test(s)))
      return { command, commit: { sha: sha.slice(0, 12), parents: parents.map((p) => p.slice(0, 12)) } }
    return { command }
  }
  if (!text.startsWith('{')) return { command, query }
  try {
    const data = JSON.parse(text)
    const url = data.html_url ?? data.url
    if (repository && (!url || !String(url).startsWith('https://github.com/' + repository + '/')))
      return { command, query }
    if (operation === 'commit') {
      if (
        !hash.test(data.sha) ||
        !data.sha.startsWith(target) ||
        !Array.isArray(data.parents) ||
        data.parents.length > 8
      )
        return { command }
      const parents = data.parents.map((p: { sha: string }) => p.sha)
      if (parents.every((p: unknown) => typeof p === 'string' && hash.test(p)))
        return {
          command,
          commit: { sha: data.sha.slice(0, 12), parents: parents.map((p: string) => p.slice(0, 12)) },
        }
    }
    if (operation === 'release') {
      const tag = data.tag_name ?? data.tagName
      if (typeof tag !== 'string' || tag !== target || !version.test(tag)) return { command, query }
      const published = data.published_at ?? data.publishedAt
      const date =
        typeof published === 'string' &&
        /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(published) &&
        Number.isFinite(Date.parse(published))
          ? published.slice(0, 10)
          : undefined
      const draft = data.draft ?? data.isDraft,
        pre = data.prerelease ?? data.isPrerelease
      const state =
        draft === true
          ? 'draft'
          : !date || draft !== false
            ? 'unknown'
            : pre === true
              ? 'prerelease'
              : pre === false
                ? 'published'
                : 'unknown'
      const uploaded = Array.isArray(data.assets)
        ? data.assets.filter((a: { state?: string }) => a?.state === 'uploaded').length
        : undefined
      return { command, release: { tag, state, date, uploaded } }
    }
    if (operation === 'ci') {
      const id = String(data.id ?? data.databaseId),
        sha = data.head_sha ?? data.headSha
      if (!/^\d{1,18}$/.test(id) || id !== target || typeof sha !== 'string' || !hash.test(sha))
        return { command, query }
      const status =
        data.status === 'completed' &&
        ['success', 'failure', 'cancelled', 'timed_out', 'skipped'].includes(data.conclusion)
          ? data.conclusion
          : 'unconfirmed'
      return { command, ci: { id, sha: sha.slice(0, 12), status } }
    }
  } catch {
    /* truncated or unrecognized output is not proof */
  }
  return { command, query }
}

// A successful command is not equivalent to an actual release. Only
// corroborate an explicitly requested operation on the current turn.
export function verifyOperation(
  proof: 'merge' | 'release' | 'ci',
  target: string,
  checks: CommandEvidence[]
) {
  if (proof === 'merge') {
    if (!/^[\da-f]{12,40}$/i.test(target)) return
    const sha = target.slice(0, 12).toLowerCase()
    const local = checks.findLast((c) => c.commit?.sha === sha)
    const remote = checks.findLast((c) => c.command === 'git ls-remote' && c.query !== 'tags')
    const tip = remote?.remoteRefs?.find((s) => s.startsWith('heads/main '))?.split(' ')[1]
    const history = checks.findLast((c) => c.ancestor?.commit === sha && c.ancestor.tip === tip)
    if (
      local?.commit &&
      local.commit.parents.length >= 2 &&
      new Set(local.commit.parents).size >= 2 &&
      remote &&
      !checks.some((entry) => entry.pushMain && entry.step > remote.step) &&
      tip &&
      (tip === sha || history?.ancestor?.included)
    )
      return (
        '실행 #' +
        local.step +
        ' · 부모 ' +
        local.commit.parents.length +
        '개, #' +
        remote.step +
        ' · 원격 main ' +
        tip +
        (tip === sha ? '' : ' · #' + history!.step + ' 이력에 ' + sha + ' 포함')
      )
    return
  }
  if (proof === 'release') {
    const row = checks.findLast(
      (c) => c.release?.tag === target || (c.command === 'GitHub release' && c.query === target)
    )
    if (row?.release?.state === 'published')
      return '실행 #' + row.step + ' · GitHub ' + target + ' 게시 ' + row.release.date
    return
  }
  const row = checks.findLast(
    (c) => c.ci?.id === target || (c.command === 'GitHub Actions' && c.query === target)
  )
  if (row?.ci?.status === 'success')
    return '실행 #' + row.step + ' · GitHub Actions ' + target + ' 성공 ' + row.ci.sha
}
