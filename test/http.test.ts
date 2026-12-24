import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { request } from 'node:http'
import { dashboard } from '../server/http.ts'
import { fake, job } from './fixture.ts'

test('local API checks request origin, host, content type, and only serves build assets', async (ctx) => {
  const { board } = fake()
  await board.connect()
  const { server } = dashboard(
    { board, snapshot: () => board.snapshot(), reconnect: async () => {} },
    resolve('dist')
  )
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  ctx.after(() => {
    server.close()
  })
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  const url = 'http://127.0.0.1:' + addr.port
  const headers = { 'x-maestro': '1', 'content-type': 'application/json', origin: url }
  assert.equal((await fetch(url + '/api/state')).status, 403)
  assert.equal((await fetch(url + '/api/state', { headers })).status, 200)
  assert.equal((await fetch(url + '/.local/state.json')).status, 404)
  assert.equal((await fetch(url + '/server/index.ts')).status, 404)
  const badHost = await new Promise((resolve) => {
    const req = request(url + '/api/state', { headers: { ...headers, host: 'example.org' } }, (res) => {
      res.resume()
      resolve(res.statusCode)
    })
    req.end()
  })
  assert.equal(badHost, 403)
  const send = (h: Record<string, string>) =>
    fetch(url + '/api/send', { method: 'POST', headers: h, body: JSON.stringify(job) })
  assert.equal((await send({ ...headers, origin: 'https://example.org' })).status, 403)
  assert.equal((await send({ ...headers, 'content-type': 'text/plain' })).status, 403)
  assert.equal((await send({ ...headers, origin: '' })).status, 403)
  assert.equal((await send(headers)).status, 200)
  assert.equal(board.snapshot().tasks.length, 1)
})
