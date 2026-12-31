import { spawn } from 'node:child_process'
import { openSync, closeSync, mkdirSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
const base = resolve(import.meta.dirname, '..')
const port = process.env.MAESTRO_PORT || '4317'
if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) throw new Error('Invalid MAESTRO_PORT')
const origin = 'http://127.0.0.1:' + port
const headers = { 'X-Maestro': '1', 'Content-Type': 'application/json', origin }
async function readState() {
  const r = await fetch(origin + '/api/state', { headers, signal: AbortSignal.timeout(2000) }).catch(
    () => null
  )
  if (!r) return null
  const state = await r.json().catch(() => null)
  if (typeof state?.settings?.parallel !== 'number' || !Array.isArray(state?.tasks) || !state.home)
    throw new Error('Port ' + port + ' is in use by another service.')
  if (resolve(state.home) !== base)
    throw new Error(
      'Another copy of Maestro is running on port ' + port + '. Stop it in its own folder first.'
    )
  return state
}
async function isRunning() {
  return !!(await readState())
}
async function start() {
  if (await isRunning()) return
  if (!existsSync(resolve(base, 'dist', 'index.html')))
    throw new Error('Build missing. Run npm run build first.')
  mkdirSync(resolve(base, '.local'), { recursive: true })
  const log = openSync(resolve(base, '.local', 'maestro.log'), 'a')
  const child = spawn(process.execPath, [resolve(base, 'server/index.ts')], {
    cwd: base,
    env: { ...process.env, PORT: port },
    windowsHide: true,
    detached: true,
    stdio: ['ignore', log, log],
  })
  child.unref()
  closeSync(log)
  for (let i = 0; i < 40; i++) {
    await sleep(250)
    if (await isRunning()) return
    if (child.exitCode != null) break
  }
  throw new Error('Could not start Maestro. Check .local/maestro.log')
}
async function restartWhenIdle(
  feature:
    | 'fileActions'
    | 'approvalPolicyAvailable'
    | 'reviewEvidenceAvailable'
    | 'gitReviewAvailable'
    | 'scopedGitApprovalAvailable'
    | 'fileReviewAvailable'
    | 'scopedEditsAvailable'
    | 'scopedRepairsAvailable'
    | 'fileRecheckAvailable'
    | 'fileTraceAvailable'
    | 'customRulesAvailable'
    | 'scopedChecksAvailable'
    | 'scopedReadsAvailable'
    | 'focusedReviewAvailable'
    | 'reviewTraceAvailable'
) {
  const original = await readState()
  if (!original || !original.scope || !original.connected || resolve(original.home) !== base)
    throw new Error('The dashboard in this workspace is not ready.')
  const deadline =
    Date.now() + (feature === 'fileActions' || feature === 'approvalPolicyAvailable' ? 30 : 360) * 60_000
  console.log('Waiting for this dashboard to finish its work.')
  while (Date.now() < deadline) {
    const state = await readState()
    if (!state || state.scope !== original.scope || resolve(state.home) !== base)
      throw new Error('Dashboard or account changed. Update skipped.')
    if (state[feature] === true) {
      console.log('Update already available:', feature)
      return
    }
    if (
      state.connected &&
      !state.connecting &&
      (!state.login || state.login.error) &&
      !state.tasks.some(
        (t: { status: string; needsInput?: boolean }) =>
          t.needsInput || t.status === 'running' || t.status === 'waiting'
      )
    ) {
      // The server does a second atomic busy check before accepting the stop request.
      const reply = await fetch(origin + '/api/stop', {
        method: 'POST',
        headers,
        body: JSON.stringify({ action: 'stop-maestro' }),
      })
      if (reply.ok) {
        await reply.text()
        await sleep(500)
        await start()
        for (let i = 0; i < 45; i++) {
          await sleep(1000)
          const current = await readState()
          if (current?.[feature] && current.connected && current.scope === original.scope) {
            console.log('Maestro 서버가 자동으로 재시작되었습니다.', new Date().toISOString())
            console.log('Updated Maestro is ready:', feature)
            return
          }
        }
        throw new Error('Check the dashboard connection after the restart.')
      }
      if (reply.status !== 409) throw new Error('Restart was declined.')
    }
    await sleep(2000)
  }
  console.log('Dashboard stayed busy. No running work was interrupted.')
}
try {
  if (process.argv[2] === 'apply-scoped-checks') {
    await restartWhenIdle('scopedChecksAvailable')
  } else if (process.argv[2] === 'apply-custom-rules') {
    await restartWhenIdle('customRulesAvailable')
  } else if (process.argv[2] === 'apply-file-trace') {
    await restartWhenIdle('fileTraceAvailable')
  } else if (process.argv[2] === 'apply-file-recheck') {
    await restartWhenIdle('fileRecheckAvailable')
  } else if (process.argv[2] === 'apply-scoped-repairs') {
    await restartWhenIdle('scopedRepairsAvailable')
  } else if (process.argv[2] === 'apply-scoped-edits') {
    await restartWhenIdle('scopedEditsAvailable')
  } else if (process.argv[2] === 'apply-file-review') {
    await restartWhenIdle('fileReviewAvailable')
  } else if (process.argv[2] === 'apply-scoped-reads') {
    await restartWhenIdle('scopedReadsAvailable')
  } else if (process.argv[2] === 'apply-focused-review') {
    await restartWhenIdle('focusedReviewAvailable')
  } else if (process.argv[2] === 'apply-review-trace') {
    await restartWhenIdle('reviewTraceAvailable')
  } else if (process.argv[2] === 'apply-scoped-git') {
    await restartWhenIdle('scopedGitApprovalAvailable')
  } else if (process.argv[2] === 'apply-git-review') {
    await restartWhenIdle('gitReviewAvailable')
  } else if (process.argv[2] === 'apply-file-actions') {
    await restartWhenIdle('fileActions')
  } else if (process.argv[2] === 'apply-approvals') {
    await restartWhenIdle('approvalPolicyAvailable')
  } else if (process.argv[2] === 'apply-review') {
    await restartWhenIdle('reviewEvidenceAvailable')
  } else if (process.argv[2] === 'start') {
    await start()
    console.log('Maestro is running at ' + origin)
  } else if (process.argv[2] === 'stop') {
    if (await isRunning()) {
      const r = await fetch(origin + '/api/stop', {
        method: 'POST',
        headers,
        body: JSON.stringify({ action: 'stop-maestro' }),
      })
      if (!r.ok) throw new Error((await r.json()).error || 'Stop failed')
    }
    console.log('Maestro stopped.')
  } else throw new Error('Use start or stop')
} catch (e) {
  console.error(e instanceof Error ? e.message : e)
  process.exitCode = 1
}
