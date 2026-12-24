import { Codex, threadQuery, type Payload } from '../server/codex.ts'

const server = new Codex()
try {
  await server.open()
  const { account, requiresOpenaiAuth } = await server.call('account/read', { refreshToken: false })
  console.log('Auth:', account?.type || (requiresOpenaiAuth ? 'missing' : 'optional'))
  const { data: models } = await server.call('model/list', {})
  console.log('Models:', models.map((x: Payload) => x.model).join(', '))
  const { data: threads, nextCursor } = await server.call('thread/list', threadQuery)
  console.log(
    'First page:',
    threads.length,
    'more:',
    !!nextCursor,
    'folders:',
    new Set(threads.map((t: Payload) => t.cwd)).size
  )
  const groups = new Map<string, number>()
  for (const { source, status, historyMode } of threads) {
    const key = [typeof source === 'string' ? source : 'other', status.type, historyMode].join('/')
    groups.set(key, (groups.get(key) || 0) + 1)
  }
  console.log(Object.fromEntries(groups))
  if (threads.length) {
    for (const mode of new Set(threads.map((t: Payload) => t.historyMode))) {
      const threadId = threads.find((t: Payload) => t.historyMode === mode).id
      const turns = await server.call('thread/turns/list', {
        threadId,
        limit: 1,
        itemsView: 'notLoaded',
        sortDirection: 'desc',
      })
      const items = await server.call('thread/items/list', { threadId, limit: 10, sortDirection: 'desc' })
      console.log(
        mode,
        'latest turn:',
        turns.data[0]?.status,
        'items:',
        items.data.map((x: Payload) => x.item.type)
      )
    }
  }
} finally {
  server.close()
}
