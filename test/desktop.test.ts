import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { mkdirSync, mkdtempDisposableSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { folders } from './demo-folders.ts'

test(
  'desktop preview waits for a live, isolated port and exits on its parent command',
  { timeout: 18000 },
  async (t) => {
    const temp = mkdtempDisposableSync(join(tmpdir(), 'Maestro 체험 '))
    const packaged = process.env.MAESTRO_PACKAGE_TEST
    const cwd = packaged ? resolve(packaged, 'app') : temp.path
    if (!packaged) {
      mkdirSync(join(cwd, 'dist'))
      writeFileSync(join(cwd, 'dist', 'index.html'), '<title>Maestro</title>')
      // An alias can appear when the OS uses a short or redirected path for TEMP.
      const data = join(cwd, 'samples')
      for (const name of folders) mkdirSync(join(data, name), { recursive: true })
      symlinkSync(data, join(cwd, 'examples'), 'junction')
    }
    const child = spawn(
      packaged ? join(cwd, 'node.exe') : process.execPath,
      [packaged ? 'server/preview.mjs' : resolve('test/preview.ts')],
      {
        cwd,
        windowsHide: true,
        timeout: 14000,
        env: {
          ...process.env,
          MAESTRO_DESKTOP: '1',
          MAESTRO_DATA_DIR: temp.path,
          PORT: '1',
          CODEX_HOME: temp.path,
          CODEX_BIN: join(temp.path, 'unavailable'),
          CLAUDE_BIN: join(temp.path, 'unavailable'),
        },
      }
    )
    const closed = once(child, 'close')
    t.after(async () => {
      if (child.exitCode === null) child.kill()
      await closed
      temp.remove()
    })
    const lines = createInterface({ input: child.stdout })
    let errors = ''
    child.stderr.on('data', (s) => {
      errors += s
    })
    const first = await lines[Symbol.asyncIterator]().next()
    const port = /^MAESTRO_READY (\d+)$/.exec(first.value || '')?.[1]
    assert.ok(port, errors || 'No desktop ready notification')
    const url = 'http://127.0.0.1:' + port
    const page = await fetch(url)
    assert.equal(page.status, 200)
    assert.match(await page.text(), /Maestro/i)
    const headers = { 'x-maestro': '1' }
    const state = await (await fetch(url + '/api/state', { headers })).json()
    assert.equal(state.desktop, true)
    assert.equal(state.demo, true)
    assert.equal(state.tasks.length, 31)
    assert.equal(state.projects.length, folders.length)
    assert.deepEqual(
      state.projects.sort(),
      folders.map((name) => realpathSync.native(join(cwd, 'examples', name))).sort()
    )
    assert.ok(state.tasks.some((task: { status: string }) => task.status === 'review'))
    const items = await (await fetch(url + '/api/history?id=test2', { headers })).json()
    assert.ok(JSON.stringify(items).includes('주간일정.txt'))
    const sent = await fetch(url + '/api/send', {
      method: 'POST',
      headers: { ...headers, origin: url, 'content-type': 'application/json' },
      body: JSON.stringify({
        text: '체험 요청',
        cwd: join(cwd, 'examples', folders[0]),
        agent: 'claude',
        model: 'sonnet',
        effort: 'medium',
        access: 'workspace-write',
      }),
    })
    assert.equal(sent.status, 200)
    const { id } = await sent.json()
    const history = await (await fetch(url + '/api/history?id=' + id, { headers })).json()
    assert.match(JSON.stringify(history), /체험용 답변/)
    child.stdin.write('close\n')
    assert.equal((await closed)[0], 0, errors)
    await assert.rejects(fetch(url))
  }
)
