// No project dependencies are needed to bootstrap a fresh ZIP or clone.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const project = fileURLToPath(new URL('../', import.meta.url))
process.chdir(project)
const major = Number(process.versions.node.split('.')[0])
if (major < 24 || !process.env.npm_execpath) {
  console.error('Node.js 24 이상과 npm이 필요합니다. 설치 후 npm run setup을 실행하세요.')
  process.exit(1)
}

function npm(...args) {
  const run = spawnSync(process.execPath, [process.env.npm_execpath, ...args], {
    stdio: 'inherit',
    cwd: project,
    windowsHide: true,
  })
  if (run.error) throw run.error
  if (run.status !== 0) process.exit(run.status ?? 1)
}
function fingerprint(paths, seed) {
  const hash = createHash('sha256').update(seed)
  for (const path of paths) {
    hash.update('\0' + path + '\0').update(readFileSync(path))
  }
  return hash.digest('hex')
}
function matches(file, value) {
  return existsSync(file) && readFileSync(file, 'utf8') === value
}
function files(dir) {
  const entries = readdirSync(dir, { recursive: true, withFileTypes: true })
  return entries
    .filter((e) => e.isFile())
    .map((e) => resolve(e.parentPath, e.name))
    .sort()
}
const dependencies = fingerprint(
  ['package.json', 'package-lock.json'],
  [major, process.platform, process.arch].join('/')
)
const installStamp = 'node_modules/.maestro-install'
const tools = [
  'vite/bin/vite.js',
  'typescript/bin/tsc',
  'react/package.json',
  'mdast-util-from-markdown/package.json',
  '@tiptap/core/package.json',
]
if (!matches(installStamp, dependencies) || !tools.every((f) => existsSync('node_modules/' + f))) {
  console.log('Maestro에 필요한 패키지를 준비합니다.')
  npm('ci', '--include=dev', '--include=optional', '--ignore-scripts', '--no-fund', '--no-audit')
  writeFileSync(installStamp, dependencies)
}
const buildStamp = 'dist/.maestro-build'
const source = fingerprint(
  [
    'index.html',
    'tsconfig.json',
    'vite.config.ts',
    ...files('src'),
    ...files('public'),
    ...files('server'),
    ...files('skills'),
  ],
  dependencies
)
if (
  !matches(buildStamp, source) ||
  !existsSync('dist/index.html') ||
  !existsSync('dist/assets') ||
  [...readFileSync('dist/index.html', 'utf8').matchAll(/["']\/(assets\/[^"']+)["']/g)].some(
    ([, file]) => !existsSync('dist/' + file)
  )
) {
  console.log('대시보드를 빌드합니다.')
  npm('run', 'build')
  writeFileSync(buildStamp, source)
}
console.log('Maestro 준비 완료')
