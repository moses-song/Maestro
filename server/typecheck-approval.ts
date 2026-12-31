import { createHash } from 'node:crypto'
import { lstat, open, readFile, readdir, realpath } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { inProject, literalBody } from './approval-scope.ts'

// Match a complete invocation. A substring such as "--noEmit" or a retry
// explanation is never evidence that an arbitrary node program is safe.
export function typecheckPlan(command: string) {
  if (process.platform !== 'win32') return
  const body = literalBody(command, true)
  if (!body) return
  const lines = body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  const work = /^\$work *= *\[IO\.Path\]::GetFullPath\('(Maestro[\\/]+[\p{L}\p{N}_ -]+[\\/]+work)'\)$/iu.exec(
    lines[0]
  )
  const prev = /^\$prev *= *\[IO\.Path\]::GetFullPath\('(Maestro[\\/]+[\p{L}\p{N}_ -]+[\\/]+work)'\)$/iu.exec(
    lines[5]
  )
  const runtime = /^\$runtime *= *Join-Path +\$prev +'([a-z\d_-][a-z\d_.-]*[\\/]+node\.exe)'$/i.exec(lines[6])
  if (
    !work ||
    !prev ||
    !runtime ||
    lines.length !== 9 ||
    !/^\$env:TEMP *= *\$work$/i.test(lines[1]) ||
    !/^\$env:TMP *= *\$work$/i.test(lines[2]) ||
    !/^\$env:NODE_DISABLE_COMPILE_CACHE *= *'1'$/i.test(lines[3]) ||
    !/^\$OutputEncoding *= *\[Text\.UTF8Encoding\]::new\(\$false\)$/i.test(lines[4]) ||
    !/^if *\(\(Get-AuthenticodeSignature +-FilePath +\$runtime\)\.Status +-ne +'Valid'\) *\{ *throw +'runtime signature' *\}$/i.test(
      lines[7]
    ) ||
    !/^& +\$runtime +node_modules\/typescript\/bin\/tsc +--noEmit$/.test(lines[8])
  )
    return
  return { work: work[1], node: join(prev[1], runtime[1]) }
}

// Node 24.24.0 win-x64 from the desktop bundle. Compiler hashes are from the
// TypeScript 5.9.3 tarball checked against package-lock.json, not from the job.
const nodeDigest = '48d1892809ac34d21aed7b21b3fbf6d6a4273b34a6637215e02f2d8fcefcb38e'
const compiler = {
  'package.json': '822ef7ca6452205657b6288b066481ecf508bfbf43455d715cf7d3ec457561e6',
  'bin/tsc': '8d5fa5bd883fec0979fc2004f1fe1d99aef40570155d550eadc0b03b55513bf0',
  'lib/tsc.js': '2cffde0b8c6760dfb0b5b0382bbb7e00ba6a8b2d981b9205b256a700a481d983',
  'lib/_tsc.js': 'e8f349eabd48486bdb2bf9dc1a00c89d58297270c54b745838879e2859194419',
}

async function matches(path: string, expected: string, limit: number) {
  if ((await realpath(path)) !== path) return false
  const stat = await lstat(path)
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) return false
  const file = await open(path, 'r')
  try {
    const digest = createHash('sha256')
    const bytes = Buffer.alloc(128 * 1024)
    let count = 0
    for (;;) {
      const { bytesRead } = await file.read(bytes)
      if (!bytesRead) break
      count += bytesRead
      if (count > stat.size) return false
      digest.update(bytes.subarray(0, bytesRead))
    }
    return (
      count === stat.size && (await file.stat()).mtimeMs === stat.mtimeMs && digest.digest('hex') === expected
    )
  } finally {
    await file.close()
  }
}

export async function trustedTypecheck(root: string, command: string) {
  const plan = typecheckPlan(command)
  if (
    !plan ||
    process.env.NODE_OPTIONS ||
    process.env.NODE_PATH ||
    !inProject(root, plan.work, 'list') ||
    !inProject(root, plan.node, 'metadata') ||
    !inProject(root, 'tsconfig.json', 'read')
  )
    return false
  try {
    const config = JSON.parse(await readFile(join(root, 'tsconfig.json'), 'utf8'))
    const opts = config.compilerOptions
    // Incremental builds can write a .tsbuildinfo even with --noEmit.
    if (
      !opts ||
      config.extends ||
      config.references ||
      opts.composite ||
      opts.incremental ||
      opts.tsBuildInfoFile ||
      opts.generateTrace ||
      opts.generateCpuProfile ||
      opts.plugins ||
      !Array.isArray(config.include) ||
      !config.include.every(
        (name: unknown) => typeof name === 'string' && /^[\w/-]+$/.test(name) && inProject(root, name, 'list')
      )
    )
      return false
    const runtime = resolve(root, plan.node)
    if ((await readdir(dirname(runtime))).length !== 1) return false
    const folder = join(root, 'node_modules', 'typescript')
    for (const [name, digest] of Object.entries(compiler)) {
      if (!(await matches(join(folder, name), digest, 10 * 1024 * 1024))) return false
    }
    return await matches(runtime, nodeDigest, 160 * 1024 * 1024)
  } catch {
    return false
  }
}
