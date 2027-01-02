import { randomUUID, timingSafeEqual, createHash } from 'node:crypto'
import { RpcError } from './tasks.js'
import { assertPublic, httpURL } from './config.js'

export function json(res, status, data) {
  if (res.destroyed || res.writableEnded) return
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'A2A-Version': '1.0',
  })
  res.end(JSON.stringify(data))
}
export async function read(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > 1024 * 1024) {
      req.resume()
      throw new RpcError(-32600, 'Request too large')
    }
    chunks.push(chunk)
  }
  try {
    const body = chunks.length === 1 && Buffer.isBuffer(chunks[0]) ? chunks[0] : Buffer.concat(chunks, size)
    return JSON.parse(body.toString())
  } catch {
    throw new RpcError(-32700, 'Parse error')
  }
}
const sha256 = s => createHash('sha256').update(s).digest()
const pendingStates = new Set(['TASK_STATE_SUBMITTED', 'TASK_STATE_WORKING'])

export function authorized(header, secret) {
  if (typeof header !== 'string' || !secret) return false
  const token = /^Bearer ([!-~]+)$/i.exec(header)?.[1]
  return Boolean(token && timingSafeEqual(sha256(token), sha256(secret)))
}
export function endpoints(cfg, origin) {
  const base = httpURL(cfg.publicUrl || origin).href.replace(/\/+$/, '')
  return { cardUrl: `${base}/.well-known/agent-card.json`, rpcUrl: `${base}/a2a` }
}
export function card(cfg, origin, secrets = []) {
  const { rpcUrl: url } = endpoints(cfg, origin)
  const skills = cfg.skills.map((name, i) => ({ id: `skill-${i + 1}`, name, description: name, tags: [name] }))
  assertPublic([cfg.name, cfg.description, url, ...cfg.skills, ...skills.map(s => s.id)], secrets)
  return {
    name: cfg.name,
    description: cfg.description,
    url,
    version: '1.0.0',
    supportedInterfaces: [{ url, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
    capabilities: { streaming: true, pushNotifications: false },
    defaultInputModes: ['text/plain'],
    defaultOutputModes: ['text/plain'],
    securitySchemes: { bearer: { httpAuthSecurityScheme: { scheme: 'Bearer' } } },
    securityRequirements: [{ schemes: { bearer: { list: [] } } }],
    // Hermes a2a_discover still checks this field for its authentication label.
    security: [{ bearer: [] }],
    skills,
  }
}
const result = (id, value) => ({ jsonrpc: '2.0', id, result: value })
export const failure = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } })
export function sse(rec, id, res) {
  if (rec.finished && rec.task.status.state !== 'TASK_STATE_INPUT_REQUIRED')
    throw new RpcError(-32004, 'Task is terminal')
  if (rec.listeners.size >= rec.maxSubscribers) throw new RpcError(-32051, 'Subscriber limit reached')
  if (res.destroyed) return
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    'x-accel-buffering': 'no',
    'A2A-Version': '1.0',
  })
  let slow,
    closed = false
  const timer = setInterval(() => send(': keepalive\n\n'), 15000).unref()
  function drain() {
    clearTimeout(slow)
    slow = undefined
  }
  function cleanup() {
    closed = true
    clearInterval(timer)
    drain()
    rec.listeners.delete(notify)
    res.off('drain', drain)
    res.off('close', cleanup)
  }
  function disconnect() {
    cleanup()
    res.destroy()
  }
  function send(data) {
    if (closed || res.destroyed || res.writableEnded) return cleanup()
    if (res.writableLength > 512 * 1024) return disconnect()
    const chunk = typeof data === 'string' ? data : `data: ${JSON.stringify(result(id, data))}\n\n`
    try {
      if (!res.write(chunk) && !slow) {
        slow = setTimeout(disconnect, 10000).unref()
        res.once('drain', drain)
      }
    } catch {
      disconnect()
    }
  }
  function notify({ id: taskId, contextId, status, artifacts, metadata }) {
    for (const artifact of artifacts ?? [])
      send({ artifactUpdate: { taskId, contextId, artifact, lastChunk: true } })
    send({ statusUpdate: { taskId, contextId, status, metadata } })
    if (!closed && !pendingStates.has(status.state)) {
      clearInterval(timer)
      rec.listeners.delete(notify)
      res.end(': done\n\n', cleanup)
    }
  }
  rec.listeners.add(notify)
  res.once('close', cleanup)
  send({ task: rec.task })
}
function validate(ok) {
  if (!ok) throw new RpcError(-32602, 'Invalid params')
}
function list(tasks, p) {
  const size = p.pageSize ?? 50
  validate(Number.isInteger(size) && size > 0 && size <= 100)
  const after = p.statusTimestampAfter
  let since = 0
  if (after !== undefined) {
    validate(
      typeof after === 'string' &&
        /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(after),
    )
    since = Date.parse(after)
    validate(Number.isFinite(since))
  }
  let filter
  const getFilter = () => (filter ??= JSON.stringify([p.contextId, p.status, after, p.includeArtifacts]))
  let cursor
  if (p.pageToken !== undefined && p.pageToken !== '') {
    validate(typeof p.pageToken === 'string' && /^[\w-]{1,4096}$/.test(p.pageToken))
    let decoded
    try {
      decoded = JSON.parse(Buffer.from(p.pageToken, 'base64url').toString())
    } catch {
      validate(false)
    }
    validate(decoded?.filter === getFilter() && Number.isSafeInteger(decoded.order) && decoded.order > 0)
    validate(Number.isSafeInteger(decoded.time))
    cursor = decoded
  }
  let totalSize = 0
  const remaining = []
  for (const rec of tasks.records.values()) {
    const { task, order, updatedAt } = rec
    if (p.contextId && task.contextId !== p.contextId) continue
    if (p.status && task.status.state !== p.status) continue
    if (!Number.isFinite(updatedAt) || updatedAt < since) continue
    totalSize++
    if (cursor && (updatedAt > cursor.time || (updatedAt === cursor.time && order >= cursor.order))) continue
    remaining.push(rec)
  }
  remaining.sort((a, b) => b.updatedAt - a.updatedAt || b.order - a.order)
  const count = Math.min(size, remaining.length)
  const page = new Array(count)
  for (let i = 0; i < count; i++) {
    const { task } = remaining[i]
    if (p.includeArtifacts || task.artifacts === undefined) page[i] = task
    else {
      const { artifacts: _, ...rest } = task
      page[i] = rest
    }
  }
  return {
    tasks: page,
    totalSize,
    pageSize: size,
    nextPageToken:
      remaining.length > size
        ? Buffer.from(
            JSON.stringify({
              filter: getFilter(),
              time: remaining[size - 1].updatedAt,
              order: remaining[size - 1].order,
            }),
          ).toString('base64url')
        : '',
  }
}
export async function dispatch(req, res, tasks) {
  let id = null
  try {
    const body = await read(req)
    if (
      body?.jsonrpc !== '2.0' ||
      typeof body.method !== 'string' ||
      (typeof body.id !== 'string' && typeof body.id !== 'number')
    ) {
      throw new RpcError(-32600, 'Invalid request')
    }
    id = body.id
    const version = req.headers['a2a-version']
    if (version !== undefined && version !== '1.0' && version !== '1.0.0')
      throw new RpcError(-32009, 'Unsupported A2A version')
    const p = body.params ?? {}
    validate(typeof p === 'object' && !Array.isArray(p))
    const send = data => json(res, 200, result(id, data))
    const taskId = p.id ?? p.taskId
    switch (body.method) {
      case 'SendMessage':
      case 'SendStreamingMessage': {
        const m = p.message
        validate(
          m?.role === 'ROLE_USER' &&
            typeof m.messageId === 'string' &&
            m.messageId.trim() &&
            (m.taskId === undefined || (typeof m.taskId === 'string' && m.taskId.trim())) &&
            Array.isArray(m.parts) &&
            m.parts.every(part => typeof part?.text === 'string'),
        )
        const text = (m.parts.length === 1 ? m.parts[0].text : m.parts.map(part => part.text).join('\n')).trim()
        validate(text && text.length <= 128000)
        validate(
          m.contextId === undefined ||
            (typeof m.contextId === 'string' && m.contextId.trim() && m.contextId.length <= 512),
        )
        if (body.method === 'SendStreamingMessage') {
          if (res.destroyed) return
          const reservation = tasks.reserveStream(m.taskId)
          let rec
          try {
            rec = tasks.start(m.contextId, text, m.taskId, reservation)
          } finally {
            reservation.release()
          }
          // No await between reservation and replacing its slot with the real writer.
          return sse(rec, id, res)
        }
        const rec = tasks.start(m.contextId, text, m.taskId)
        return send({ task: p.configuration?.returnImmediately === true ? rec.task : await rec.done })
      }
      case 'GetTask':
        return send(tasks.find(taskId).task)
      case 'ListTasks':
        return send(list(tasks, p))
      case 'CancelTask':
        return send(tasks.cancel(taskId))
      case 'SubscribeToTask':
        return sse(tasks.find(taskId), id, res)
      default:
        throw new RpcError(-32601, 'Method not found')
    }
  } catch (error) {
    json(
      res,
      200,
      error instanceof RpcError
        ? failure(id, error.code, error.message)
        : failure(id, -32603, 'Internal error'),
    )
  }
}
