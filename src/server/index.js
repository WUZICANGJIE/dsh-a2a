import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { Settings, PublicError, service, loopback, check } from './config.js'
import { createTools, preview, redact } from './outbound.js'
import { authorized, card, dispatch, endpoints, failure, json, read } from './protocol.js'
import { Tasks } from './tasks.js'

export const inject = ['tools']

async function rejection(ctx, req, peer) {
  const connection = service(ctx, 'connection')
  if (connection) {
    // 0.3 moved admission into WebServer and supplies the authenticated Peer.
    if (typeof connection.requestRejection !== 'function') {
      const admitted = peer ?? (await connection.admit?.(req))?.peer
      return admitted?.principal?.kind === 'owner' ? 0 : 403
    }
    const denied = await connection.requestRejection(req)
    if (denied != null) return denied === 401 ? 401 : 403
    // Generic admission can also accept authenticated API peers.
    if (connection.admit && (await connection.admit(req))?.peer?.principal?.kind !== 'owner') return 403
    return 0
  }
  const { host, origin } = req.headers
  if (!loopback(req.socket.remoteAddress) || !host || !origin) return 403
  const expected = `${req.socket.encrypted ? 'https' : 'http'}://${host}`
  if (origin !== expected || !URL.canParse(expected)) return 403
  const url = new URL(expected)
  return url.origin === expected && loopback(url.hostname) ? 0 : 403
}

function mount(ctx, store) {
  const web = ctx.webServer
  const lifecycle = new AbortController()
  const { signal } = lifecycle
  const routes = []
  let tasks, lastInbound
  let startupError = null
  function register(path, fn) {
    const auth = path === '/dsh-a2a/api' ? 'required' : 'anonymous'
    return web.register({
      kind: 'exact',
      path,
      auth,
      async handler(req, res, peer) {
        try {
          await fn(req, res, peer)
        } catch {
          json(res, 500, { error: 'A2A service unavailable' })
        }
      },
    })
  }
  function removeInbound() {
    for (const remove of routes.splice(0).reverse()) remove()
  }
  function origin() {
    return web.getOrigin?.() ?? `${web.protocol || 'http:'}//${web.host || '127.0.0.1'}:${web.port}`
  }
  function prepare() {
    signal.throwIfAborted()
    if (routes.length) return
    try {
      for (const path of ['/.well-known/agent-card.json', '/.well-known/agent.json']) {
        routes.push(
          register(path, async (req, res) => {
            if (!tasks) return json(res, 404, {})
            if (req.method !== 'GET') return json(res, 405, {})
            const active = tasks
            const secrets = await store.secrets()
            if (active !== tasks || active.config !== store.server) return json(res, 503, { code: 'offline' })
            json(res, 200, card(active.config, origin(), secrets))
          }),
        )
      }
      routes.push(
        register('/a2a', async (req, res) => {
          const active = tasks
          if (!active) return json(res, 404, {})
          const token = await store.secret(active.config)
          if (
            !authorized(req.headers.authorization, token) ||
            active !== tasks ||
            active.config !== store.server
          ) {
            res.setHeader('www-authenticate', 'Bearer')
            return json(res, 401, failure(null, -32050, 'Unauthorized'))
          }
          if (req.method !== 'POST') return json(res, 405, {})
          lastInbound = { at: new Date().toISOString(), address: req.socket.remoteAddress }
          await dispatch(req, res, active)
        }),
      )
    } catch {
      removeInbound()
      throw new PublicError('A2A route conflict; disable other A2A servers', 'conflict')
    }
  }
  async function restart(online = store.server.enabled) {
    const old = tasks
    tasks = undefined
    if (!online || signal.aborted) removeInbound()
    await old?.close()
    if (online && !signal.aborted) tasks = new Tasks(ctx, store.server, { profileId: store.prefix })
  }
  async function startup() {
    if (signal.aborted || store.uncertain || !store.server.enabled || tasks) return
    try {
      check(await store.secret(store.server), 'Missing inbound Bearer token', 'required')
      signal.throwIfAborted()
      mkdirSync(store.server.workspace, { recursive: true, mode: 0o700 })
      prepare()
      await restart()
      startupError = null
    } catch (error) {
      startupError = error instanceof PublicError ? error.code : 'failed'
    }
  }
  let queue
  const removeAdmin = register('/dsh-a2a/api', async (req, res, peer) => {
    let denied
    try {
      denied = await rejection(ctx, req, peer)
    } catch {
      denied = 403
    }
    if (denied) return json(res, denied, { error: 'Access denied' })
    if (req.method !== 'POST' || req.headers['content-type']?.split(';')[0] !== 'application/json')
      return json(res, 405, {})
    let committed = false
    try {
      const input = await read(req)
      const bearer = /^Bearer (.+)$/i.exec(req.headers.authorization)?.[1]
      if (input.action === 'test') {
        await queue
        const peer = store.agents.find(a => a.id === input.value?.id)
        check(peer, 'Unknown agent')
        const seen = new Set([bearer, input.token])
        const summary = await preview(store, peer, signal, seen)
        return json(res, 200, redact(summary, [...seen, ...(await store.secrets())]))
      }
      const operation = queue.then(async () => {
        signal.throwIfAborted()
        const project = (view, secrets) => {
          const seen = [...secrets, input.token, bearer]
          view.server.customWorkspace = view.server.workspace !== join(store.dir, '.a2a-sessions')
          if (view.server.enabled) {
            const base = origin()
            if (input.action !== 'get') card(view.server, base, seen)
            Object.assign(view.server, endpoints(view.server, base))
          }
          return redact({ ...view, lastInbound }, seen)
        }
        const activate = async () => {
          committed = true
          if (input.action === 'server') {
            startupError = null
            await restart()
          }
        }
        try {
          const view =
            input.action === 'get'
              ? await store.snapshot(project)
              : await store.update(input, prepare, activate, project)
          return { ...view, online: Boolean(tasks), startupError, cleanupWarning: store.cleanupWarning }
        } catch (error) {
          if (store.uncertain || (tasks && tasks.config !== store.server)) await restart(false)
          if (!tasks) removeInbound()
          throw error
        }
      })
      queue = operation.then(() => {}, () => {})
      json(res, 200, await operation)
    } catch (error) {
      if (committed)
        return json(res, 500, {
          code: 'committed',
          committed: true,
          online: Boolean(tasks),
          mode: store.server.mode,
          error: 'Settings saved. Refresh to check the running service.',
        })
      if (store.uncertain)
        return json(res, 503, {
          code: 'uncertain',
          online: false,
          error: 'Cannot confirm saved settings. Inbound service stopped.',
        })
      json(res, 400, {
        code: error instanceof PublicError ? error.code : 'failed',
        error: error instanceof PublicError ? error.message : 'A2A operation failed',
      })
    }
  })
  queue = startup()
  // Web can precede the local credential provider. Keep env-only startup
  // independent and recheck eligibility after any queued settings changes.
  let watcher
  if (typeof ctx.inject === 'function' && !service(ctx, 'credentials')) {
    watcher = ctx.inject(['credentials'], () => {
      if (!signal.aborted) queue = queue.then(startup)
    })
  }
  return async () => {
    lifecycle.abort()
    removeAdmin()
    removeInbound()
    const active = tasks
    tasks = undefined
    const unwatch = typeof watcher === 'function' ? watcher() : watcher?.dispose?.()
    await Promise.allSettled([active?.close(), queue, unwatch])
  }
}

export function apply(ctx) {
  const store = new Settings(ctx)
  const lifecycle = new AbortController()
  ctx.effect(() => () => lifecycle.abort(), 'dsh-a2a: outbound lifetime')
  for (const tool of createTools(store, lifecycle.signal, ctx)) {
    ctx.effect(() => ctx.tools.register(tool), `dsh-a2a: ${tool.name}`)
  }
  ctx.inject(['webServer'], child => {
    child.effect(() => mount(child, store), 'dsh-a2a: web routes')
  })
}
