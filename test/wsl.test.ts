import { test } from 'node:test'
import assert from 'node:assert/strict'
import { localPath, remembered, windowsPath } from '../server/wsl.ts'

test('converts Windows drive paths to the default WSL mount', () => {
  assert.equal(localPath('C:\\Users\\USER\\repo', true), '/mnt/c/Users/USER/repo')
  assert.equal(localPath('d:/작업 폴더/문서', true), '/mnt/d/작업 폴더/문서')
  assert.equal(localPath('C:\\', true), '/mnt/c/')
})
test('leaves other paths alone and does nothing outside WSL', () => {
  for (const path of ['/mnt/c/Users', '/root/project', 'C:', 'C:folder', '\\\\server\\share', 'src'])
    assert.equal(localPath(path, true), path)
  assert.equal(localPath('C:\\Users\\USER\\repo', false), 'C:\\Users\\USER\\repo')
})
test('converts mounted drive paths back to Windows', () => {
  assert.equal(windowsPath('/mnt/c/Users/USER/작업 폴더'), 'C:\\Users\\USER\\작업 폴더')
  for (const path of ['/root/project', '/mnt/data/project', '/mnt/c'])
    assert.equal(windowsPath(path), undefined)
})
test('callers asking at the same time share one lookup, and a failed lookup is retried', async () => {
  let calls = 0
  const find = remembered(async () => {
    calls++
    await new Promise((resolve) => setImmediate(resolve))
    return calls > 1 ? '/mnt/c/Users/USER' : undefined
  }, 0)
  assert.deepEqual(await Promise.all([find(), find()]), [undefined, undefined])
  assert.equal(calls, 1)
  assert.deepEqual(await Promise.all([find(), find()]), ['/mnt/c/Users/USER', '/mnt/c/Users/USER'])
  assert.equal(await find(), '/mnt/c/Users/USER')
})
