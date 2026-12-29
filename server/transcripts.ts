import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, open, readdir, rename, rm, stat } from 'node:fs/promises'
import { dirname } from 'node:path'

export const missing = (e: unknown) =>
  ['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException)?.code || '')

export async function names(path: string) {
  try {
    return await readdir(path)
  } catch (e) {
    if (missing(e)) return []
    throw e
  }
}
// 기록은 뒤에 덧붙는 방식이므로 늘어난 부분만 읽는다. 끝나지 않은 마지막 줄은 다음 차례에 읽는다.
export async function appended(path: string, offset: number, size: number) {
  const buffer = Buffer.alloc(Math.max(0, size - offset))
  const file = await open(path, 'r')
  let length = 0
  try {
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, offset + length)
      if (!bytesRead) break
      length += bytesRead
    }
  } finally {
    await file.close()
  }
  const end = buffer.subarray(0, length).lastIndexOf(10) + 1
  return { lines: buffer.toString('utf8', 0, end).split('\n'), offset: offset + end }
}
// 이미 있는 파일은 덮어쓰지 않는다. 복사가 끝난 뒤에만 기록 파일로 보이게 한다.
export async function copyOnce(source: string, target: string) {
  const temporary = target + '.' + randomUUID() + '.tmp'
  await mkdir(dirname(target), { recursive: true, mode: 0o700 })
  try {
    if (await stat(target).catch(() => null)) return
    await copyFile(source, temporary)
    await rename(temporary, target)
  } finally {
    await rm(temporary, { force: true })
  }
}
