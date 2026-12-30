import { execFile } from 'node:child_process'
import { lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const ordinaryLocal =
  /^(?:core\.(?:repositoryformatversion|filemode|bare|logallrefupdates|symlinks|ignorecase|autocrlf|precomposeunicode)|remote\.origin\.(?:url|fetch)|branch\..+\.(?:remote|merge|vscode-merge-base)|user\.(?:name|email))$/i
const customExecution =
  /^(?:core\.(?:hookspath|fsmonitor|gitproxy|sshcommand)|remote\.origin\.(?:uploadpack|vcs|proxy)|url\..+\.insteadof|fetch\.recursesubmodules|submodule\..+|merge\..+\.driver|http\.(?:.*\.)?extraheader|filter\.(?!lfs\.).+\.(?:clean|smudge|process))$/i

// Look up metadata only, without running the proposed command or contacting origin.
// Never pass repository config, remote URLs or Git error output into task records.
export async function trustedGitOrigin(root: string, operation: 'pull' | 'lookup') {
  const git = async (...args: string[]) =>
    (
      await run('git', ['-C', root, ...args], { windowsHide: true, timeout: 1500, maxBuffer: 65536 })
    ).stdout.trimEnd()

  try {
    if (
      ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_SSL_NO_VERIFY'].some(
        (key) => process.env[key] != null
      )
    )
      return false
    const dir = join(root, '.git')
    if (!(await lstat(dir)).isDirectory() || !(await lstat(join(dir, 'config'))).isFile()) return false
    const url = await git('remote', 'get-url', '--all', 'origin')
    if (!/^https:\/\/github\.com\/[a-z\d][a-z\d-]{0,38}\/[\w-][\w.-]{0,110}$/i.test(url)) return false

    const keys = await git('config', '--show-scope', '--name-only', '--list')
    for (const line of keys.split(/\r?\n/)) {
      const [scope, key] = line.split('\t')
      if (!key || customExecution.test(key)) return false
      if (scope === 'local' && !ordinaryLocal.test(key) && key !== 'http.' + url + '.sslverify') return false
    }
    const verify = await git('config', '--type=bool', '--get-urlmatch', 'http.sslVerify', url).catch((e) =>
      e.code === 1 && !e.stderr ? 'true' : 'unknown'
    )
    if (verify !== 'true') return false
    if (operation === 'lookup') return true

    const hooks = join(dir, 'hooks')
    if (
      !(await lstat(hooks)).isDirectory() ||
      (await readdir(hooks)).some((name) => !name.endsWith('.sample'))
    )
      return false
    if ((await git('symbolic-ref', '--quiet', 'HEAD')) !== 'refs/heads/main') return false
    return (await git('config', '--get-all', 'remote.origin.fetch')) === '+refs/heads/*:refs/remotes/origin/*'
  } catch {
    return false
  }
}
