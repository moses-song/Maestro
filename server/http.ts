import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { existsSync, readFileSync } from 'node:fs'
import { extname, join } from 'node:path'
import type { Board } from './board.ts'
import { launchFile, nativeAction } from './file-actions.ts'
import type { BoardState } from '../src/types.ts'
import { desktop } from './desktop.ts'

export type Host = {
  board?: Board
  launch?: typeof launchFile
  account?: (p: Record<string, any>) => Promise<void>
  locked?: () => boolean
  memory?: () => Promise<{ message: string }>
  snapshot: () => BoardState
  reconnect: () => Promise<void>
  stop?: () => void
}
const mime: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.woff2': 'font/woff2',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
}
async function body(req: IncomingMessage) {
  let size = 0
  const buffers: Buffer[] = []
  for await (const part of req) {
    size += part.length
    if (size > 300000) throw new Error('요청 크기를 줄여주세요.')
    buffers.push(part)
  }
  return JSON.parse(Buffer.concat(buffers).toString())
}

export function dashboard(host: Host, root: string) {
  const clients = new Set<ServerResponse>()
  let refresh = false
  const changes = new Set<string>()
  let timer: NodeJS.Timeout | undefined
  const heartbeat = setInterval(() => {
    for (const res of clients) res.write(': ping\n\n')
  }, 15000)
  heartbeat.unref()
  function notify(id?: string) {
    if (!clients.size) return
    if (id) changes.add(id)
    else refresh = true
    if (!timer)
      timer = setTimeout(() => {
        const msg = 'data: ' + JSON.stringify({ refresh, ids: [...changes] }) + '\n\n'
        for (const client of clients) client.write(msg)
        changes.clear()
        refresh = false
        timer = undefined
      }, 180)
  }
  const server = createServer(async (req, res) => {
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; connect-src 'self'; img-src 'self' data:; font-src 'self'; style-src 'self' 'unsafe-inline'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'"
    )
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    res.setHeader('Cache-Control', 'no-store')
    const deny = (code: number) => {
      res.writeHead(code)
      res.end()
    }
    const json = (object: unknown, code = 200) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(object))
    }
    const addr = server.address()
    if (!addr || typeof addr === 'string') return deny(503)
    const hostname = req.headers.host
    if (![`127.0.0.1:${addr.port}`, `localhost:${addr.port}`].includes(hostname || '')) return deny(403)
    const origin = 'http://' + hostname
    if (req.headers.origin && req.headers.origin !== origin) return deny(403)
    try {
      const url = new URL(req.url || '/', origin)
      const path = url.pathname
      if (url.origin !== origin) return deny(403)
      if (path === '/events' && req.method === 'GET') {
        if (req.headers['sec-fetch-site'] === 'cross-site') return deny(403)
        res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'keep-alive' })
        res.write('retry: 3000\ndata: {"refresh":true,"ids":[]}\n\n')
        clients.add(res)
        res.on('close', () => clients.delete(res))
        return
      }
      if (path.startsWith('/api/')) {
        // Existing open dashboard tabs keep their previous header until refreshed.
        if ((req.headers['x-maestro'] ?? req.headers['x-relay']) !== '1') return deny(403)
        const board = host.board
        if (req.method === 'GET') {
          const id = url.searchParams.get('id') || ''
          if (path === '/api/state')
            return json({
              ...host.snapshot(),
              desktop,
              platform: process.platform,
              fileLinks: true,
              fileActions: true,
            })
          if (board && path === '/api/report')
            return json(board.report(id, url.searchParams.get('folder') || ''))
          if (board && path === '/api/history') {
            const task = board.get(id)
            const page = await board.history(id, url.searchParams.get('cursor') || undefined)
            if (board !== host.board) return deny(409)
            return json({ ...page, data: board.results.describe(task, page.data) })
          }
          if (board && path === '/api/live') {
            const live = board.live(id)
            return json({ ...live, messages: board.results.describe(board.get(id), live.messages) })
          }
          return deny(404)
        }
        if (
          req.method !== 'POST' ||
          req.headers.origin !== origin ||
          req.headers['content-type'] !== 'application/json'
        )
          return deny(403)
        const p = await body(req)
        if (
          path === '/api/stop' &&
          host.stop &&
          !req.headers['sec-fetch-site'] &&
          p.action === 'stop-maestro'
        ) {
          if (
            host
              .snapshot()
              .tasks.some((t) => t.needsInput || t.status === 'running' || t.status === 'waiting')
          ) {
            return json({ error: '진행 또는 대기 중인 업무를 먼저 확인하세요.' }, 409)
          }
          res.on('finish', host.stop)
          return json({ ok: true })
        }
        const scope = host.snapshot().scope
        if (
          path !== '/api/sync' &&
          (board !== host.board || (scope && req.headers['x-maestro-scope'] !== scope))
        )
          return json({ error: '계정이 바뀌었습니다. 화면을 새로고침하세요.' }, 409)
        if (path === '/api/account' && host.account) {
          await host.account(p)
          return json({ ok: true })
        }
        if (path === '/api/memory' && host.memory) return json(await host.memory())
        if (path === '/api/sync') {
          if (host.locked?.()) return json({ ok: true })
          if (!board?.snapshot().connected) await host.reconnect()
          else await board.sync()
          return json({ ok: true })
        }
        if (!board) return json({ error: '로그인을 확인하세요.' }, 503)
        if (host.locked?.() && !['/api/resolve', '/api/cancel'].includes(path))
          return json({ error: '연결 변경 중입니다. 잠시 후 다시 시도하세요.' }, 409)

        switch (path) {
          case '/api/file-preview':
            return json(board.results.preview(board.get(p.id), p))
          case '/api/explorer':
          case '/api/file-action': {
            const action = path === '/api/explorer' ? 'reveal' : p.action
            const target = board.results.target(board.get(p.id), p)
            nativeAction(target, action)
            return json(await (host.launch || launchFile)(target, action))
          }
          case '/api/handoff':
            return json({ id: await board.handoff(p) })
          case '/api/cleanup/preview':
            return json(board.report(p.id, p.folder, true))
          case '/api/cleanup':
            board.cleanup(p)
            break
          case '/api/project':
            return json({ cwd: board.addProject(p.cwd) })
          case '/api/project-rename':
            board.renameProject(p.cwd, p.name)
            break
          case '/api/project-remove':
            board.removeProject(p.cwd)
            break
          case '/api/task-rename':
            board.renameTask(p.id, p.name)
            break
          case '/api/task-remove':
            board.removeTask(p.id)
            break
          case '/api/task-restore':
            board.restoreTask(p.id)
            break
          case '/api/send':
            return json({ id: board.enqueue(p) })
          case '/api/retry-writer':
            return json({ id: board.retryWriter(p) })
          case '/api/settings':
            board.configure(p)
            break
          case '/api/review':
            await board.review(p.id, p.done === true)
            break
          case '/api/skip-finding':
            await board.skipFinding(p)
            break
          case '/api/cancel':
            await board.cancel(p.id)
            break
          case '/api/task-options':
            board.setOptions(p)
            break
          case '/api/reserve':
            board.reserve(p)
            break
          case '/api/unreserve':
            board.unreserve(p)
            break
          case '/api/steer':
            await board.steer(p.id, p.text, p.requestId)
            break
          case '/api/resolve':
            board.resolve(p)
            break
          default:
            return deny(404)
        }
        return json({ ok: true })
      }
      if (req.method !== 'GET') return deny(405)
      const file = path === '/' ? 'index.html' : path.slice(1)
      if (!/^(?:index\.html|maestro\.svg|assets\/[A-Za-z0-9_-]+\.(?:css|js|woff2|svg|png))$/.test(file))
        return deny(404)
      const full = join(root, file)
      if (!existsSync(full)) return deny(404)
      res.setHeader('Content-Type', mime[extname(file)])
      if (file.startsWith('assets/')) res.setHeader('Cache-Control', 'private, max-age=31536000, immutable')
      res.end(readFileSync(full))
    } catch (err) {
      json({ error: err instanceof Error ? err.message : '요청을 처리하지 못했습니다.' }, 400)
    }
  })
  server.on('close', () => clearInterval(heartbeat))
  return { server, notify, hasClients: () => clients.size > 0 }
}
