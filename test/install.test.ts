import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { windowsCodex } from '../server/codex.ts'
import { desktopCommand } from '../server/file-actions.ts'

test('Windows finds a native CLI or an npm install in a path with spaces without running a shell', (t) => {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'maestro 새 PC '))
  t.after(() => temp.remove())
  const dir = temp.path
  const bin = join(dir, 'node_modules', '@openai', 'codex', 'bin')
  mkdirSync(bin, { recursive: true })
  const entry = join(bin, 'codex.js')
  writeFileSync(entry, '')
  assert.equal(windowsCodex(['.', '', dir]), undefined)
  writeFileSync(join(dir, 'codex.cmd'), '')
  assert.deepEqual(windowsCodex([dir]), { command: process.execPath, args: [entry] })
  const native = join(dir, 'codex.exe')
  writeFileSync(native, '')
  assert.deepEqual(windowsCodex([dir]), { command: native, args: [] })
})

test('macOS and Linux use the correct file manager, preserve arguments and never run scripts', () => {
  const folder = join(tmpdir(), '한글 & spaces')
  const file = { path: join(folder, 'file $(1).md'), directory: false }
  const code = { ...file, path: join(folder, 'check.sh') }
  assert.deepEqual(desktopCommand(file, 'reveal', 'darwin'), {
    file: '/usr/bin/open',
    args: ['-R', file.path],
  })
  assert.deepEqual(desktopCommand(code, 'open', 'darwin').args, ['-e', code.path])
  assert.deepEqual(desktopCommand(file, 'reveal', 'linux'), { file: 'xdg-open', args: [folder] })
  assert.deepEqual(desktopCommand(file, 'open', 'linux').args, [file.path])
  assert.throws(() => desktopCommand(code, 'open', 'linux'))
  assert.throws(() => desktopCommand(file, 'choose', 'darwin'))
  assert.throws(() => desktopCommand({ ...file, path: join(folder, 'unsafe.desktop') }, 'open', 'linux'))
})
