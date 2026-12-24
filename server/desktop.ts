import type { Server } from 'node:http'
import { createInterface } from 'node:readline'

export const desktop = process.env.MAESTRO_DESKTOP === '1'

// Only the parent window has the pipe. No browser endpoint can switch modes or
// shut down another copy. Listen on an OS-assigned loopback port in desktop mode.
export function ready(server: Server, busy: () => boolean, stop: () => void) {
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No listening port')
  const url = 'http://127.0.0.1:' + address.port + '/'
  if (desktop) {
    const channel = createInterface({ input: process.stdin, crlfDelay: Infinity })
    channel.on('line', (line) => {
      if (line !== 'close') return
      if (busy()) console.log('MAESTRO_BUSY')
      else stop()
    })
    channel.on('close', () => {
      if (!busy()) return stop()
      const timer = setInterval(() => {
        if (!busy()) {
          clearInterval(timer)
          stop()
        }
      }, 1500)
      timer.unref()
    })
    console.log('MAESTRO_READY ' + address.port)
  }
  return url
}
