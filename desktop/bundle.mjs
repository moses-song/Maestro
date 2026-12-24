import { build as vite } from 'vite'
import { build } from 'esbuild'
import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { folders } from '../test/demo-folders.ts'

const app = process.argv[2]
if (!app) throw new Error('Missing output directory')
await vite({ build: { outDir: join(app, 'dist'), emptyOutDir: false } })
await build({
  entryPoints: { index: 'server/index.ts', preview: 'test/preview.ts' },
  outdir: join(app, 'server'),
  outExtension: { '.js': '.mjs' },
  platform: 'node',
  target: 'node24',
  format: 'esm',
  bundle: true,
  banner: { js: "import {createRequire as __req} from 'node:module'; const require=__req(import.meta.url);" },
  legalComments: 'eof',
})
for (const file of [
  'server/windows-shell.ps1',
  'skills/maestro-orchestrator/SKILL.md',
  'skills/maestro-cleanup/SKILL.md',
  'skills/maestro-cleanup/scripts/cleanup.ts',
]) {
  mkdirSync(join(app, file, '..'), { recursive: true })
  copyFileSync(file, join(app, file))
}
copyFileSync('desktop/welcome.html', join(app, 'welcome.html'))
for (const name of folders) {
  const dir = join(app, 'examples', name)
  mkdirSync(dir, { recursive: true })
  copyFileSync('desktop/example.txt', join(dir, '주간일정.txt'))
}
const notices = []
for (const [folder, pkg] of Object.entries(JSON.parse(readFileSync('package-lock.json')).packages)) {
  if (!folder || pkg.dev || folder === 'node_modules/pretendard') continue // font license in dist
  const files = readdirSync(folder).filter((name) => /^(licen[cs]e|notice)(\.|$)/i.test(name))
  if (!files.length) throw new Error('License missing for ' + folder)
  notices.push(folder.split('node_modules/').pop() + ' ' + pkg.version)
  for (const name of files) notices.push(readFileSync(join(folder, name), 'utf8'))
}
mkdirSync(join(app, 'licenses'), { recursive: true })
writeFileSync(join(app, 'licenses', 'dependencies.txt'), notices.join('\n\n'))
