import { createServer } from 'node:http'
import { once } from 'node:events'
export async function listen(t, handler) {
  const server = createServer(handler).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  return `http://127.0.0.1:${server.address().port}`
}
export async function json(req) {
  let data = ''
  for await (const chunk of req) data += chunk
  return JSON.parse(data)
}
