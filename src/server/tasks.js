import { randomUUID } from 'node:crypto'
import { dispose, openSession, turn, TurnStopped, UnsafeSession, DisposalFailed } from './sessions.js'

export class RpcError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}
function status(state, contextId, text, now) {
  const value = { state: `TASK_STATE_${state}`, timestamp: new Date(now).toISOString() }
  if (text) value.message = { messageId: randomUUID(), role: 'ROLE_AGENT', contextId, parts: [{ text }] }
  return value
}

const defaults = { live: 32, depth: 8, subscribers: 8, grace: 2000 }
// Never reuse a context while an earlier generation is still opening or disposing it.
const quarantines = new WeakMap()
async function bounded(promises, ms) {
  if (!promises.length) return
  let timer
  try {
    await Promise.race([
      Promise.allSettled(promises),
      new Promise(resolve => {
        timer = setTimeout(resolve, ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}
export class Tasks {
  records = new Map()
  lanes = new Map()
  closed = false
  sequence = 0
  constructor(ctx, config, limits = {}) {
    this.ctx = ctx
    this.config = config
    this.limits = { ...defaults, ...limits }
    this.quarantine = quarantines.get(ctx) ?? new Map()
    quarantines.set(ctx, this.quarantine)
    this.reaper = setInterval(() => {
      if (this.lanes.size) this.sweep()
    }, 60000).unref()
  }
  update(rec, state, text) {
    const { task } = rec
    rec.order = ++this.sequence
    rec.updatedAt = Date.now()
    if (!this.closed && this.records.get(task.id) === rec) {
      this.records.delete(task.id)
      this.records.set(task.id, rec)
    }
    task.status = status(state, task.contextId, text, rec.updatedAt)
    if (state === 'COMPLETED') task.artifacts = [{ artifactId: randomUUID(), parts: [{ text }] }]
    if (state !== 'WORKING') {
      clearTimeout(rec.timer)
      rec.finished = true
      rec.resolve(task)
    }
    for (const notify of rec.listeners) notify(task)
    if (rec.finished) rec.listeners.clear()
  }
  abort(rec, timeout = false) {
    if (rec.finished) return
    rec.controller.abort()
    this.update(rec, timeout ? 'FAILED' : 'CANCELED', timeout ? 'DSH turn timed out' : undefined)
  }
  find(id) {
    const rec = this.records.get(id)
    if (!rec) throw new RpcError(-32001, 'Task not found')
    return rec
  }
  cancel(id) {
    const rec = this.find(id)
    if (!rec.finished) this.abort(rec)
    else if (rec.task.status.state === 'TASK_STATE_INPUT_REQUIRED') this.update(rec, 'CANCELED')
    else throw new RpcError(-32002, 'Task not cancelable')
    return rec.task
  }
  reserveStream(taskId) {
    const listeners = taskId === undefined ? new Set() : this.find(taskId).listeners
    if (listeners.size >= this.limits.subscribers) throw new RpcError(-32051, 'Subscriber limit reached')
    const slot = () => {}
    listeners.add(slot)
    return { listeners, release: () => listeners.delete(slot) }
  }
  start(contextId, text, taskId, reservation) {
    if (this.closed) throw new RpcError(-32603, 'Server offline')
    const prior = taskId === undefined ? null : this.find(taskId)
    if (prior) {
      if (contextId !== undefined && contextId !== prior.task.contextId)
        throw new RpcError(-32602, 'Conflicting context')
      if (prior.task.status.state !== 'TASK_STATE_INPUT_REQUIRED')
        throw new RpcError(-32004, 'Task cannot accept input')
      contextId = prior.task.contextId
    }
    contextId ??= randomUUID()
    let lane = this.lanes.get(contextId)
    if (this.quarantine.has(contextId) || lane?.closing) throw new RpcError(-32051, 'Context unavailable')
    if (lane && lane.depth >= this.limits.depth) throw new RpcError(-32051, 'Context queue limit reached')
    let victim, victimId
    if (!lane && this.lanes.size + this.quarantine.size >= this.limits.live) {
      for (const [id, other] of this.lanes) {
        if (!other.entry || !other.idle || other.closing) continue
        if (!victim || other.lastOrder < victim.lastOrder) {
          victim = other
          victimId = id
        }
      }
      if (!victim) throw new RpcError(-32051, 'Session limit reached')
    }
    if (!prior && this.records.size >= 200) {
      // records stays in ascending order via start/update, so the first eligible entry is oldest.
      let stale
      for (const rec of this.records.values()) {
        if (!rec.finished || rec.task.status.state === 'TASK_STATE_INPUT_REQUIRED') continue
        stale = rec
        break
      }
      if (!stale) throw new RpcError(-32051, 'Task limit reached')
      this.records.delete(stale.task.id)
    }
    if (!lane) {
      lane = { depth: 0, tail: Promise.resolve(), lastUsed: Date.now() }
      if (victim) {
        // Reserve this idle handle's place synchronously; do not open a replacement
        // until its predecessor has actually released the DSH session.
        const release = this.retire(victimId, victim)
        lane.tail = bounded([release], this.limits.grace).then(() => {
          lane.unavailable = this.quarantine.has(victimId)
        })
      }
      this.lanes.set(contextId, lane)
    }
    const id = taskId ?? randomUUID()
    const updatedAt = Date.now()
    const task = { id, contextId, status: status('SUBMITTED', contextId, undefined, updatedAt) }
    const rec = {
      task,
      controller: new AbortController(),
      listeners: reservation?.listeners ?? prior?.listeners ?? new Set(),
      maxSubscribers: this.limits.subscribers,
      updatedAt,
      order: ++this.sequence,
    }
    rec.done = new Promise(resolve => {
      rec.resolve = resolve
    })
    rec.timer = setTimeout(() => this.abort(rec, true), this.config.timeoutSeconds * 1000)
    if (prior) this.records.delete(id)
    this.records.set(id, rec)
    lane.idle = false
    lane.depth++
    lane.tail = lane.tail
      .then(async () => {
        if (rec.finished) return
        if (lane.closing || lane.unavailable) return this.update(rec, 'FAILED', 'Context unavailable')
        await this.run(lane, rec, text)
      })
      .finally(() => {
        lane.depth--
        lane.lastUsed = Date.now()
        if (!lane.depth) lane.idle = true
        if (!lane.depth && !lane.entry && !lane.closing) this.lanes.delete(contextId)
      })
    return rec
  }
  async run(lane, rec, text) {
    const { contextId } = rec.task
    const { signal } = rec.controller
    this.update(rec, 'WORKING')
    try {
      if (!lane.entry)
        lane.entry = await openSession(this.ctx, this.config, contextId, signal, this.limits.profileId)
      signal.throwIfAborted()
      const work = turn(this.ctx, lane.entry, text, signal)
      let settled = false
      const reply = await Promise.race([
        work.finally(() => {
          settled = true
        }),
        rec.done,
      ])
      if (rec.finished) {
        // Cancellation replies are prompt. If the turn did not drain, do not
        // admit any queued work on the still-busy agent.
        if (!settled) await bounded([work], this.limits.grace)
        if (!settled) this.retire(contextId, lane)
        return
      }
      if (reply.truncated) rec.task.metadata = { truncated: true }
      if (reply.text.startsWith('[INPUT_REQUIRED]'))
        this.update(rec, 'INPUT_REQUIRED', reply.text.slice(16).trim())
      else this.update(rec, 'COMPLETED', reply.text)
    } catch (error) {
      if (error instanceof DisposalFailed) {
        lane.failed = true
        this.retire(contextId, lane)
      }
      if (rec.finished) return
      if (error instanceof UnsafeSession) this.update(rec, 'REJECTED', 'Cannot enforce DSH tool restrictions')
      else if (error instanceof TurnStopped && error.message === 'aborted') this.update(rec, 'CANCELED')
      else if (error instanceof TurnStopped && error.message === 'blocked')
        this.update(rec, 'REJECTED', 'DSH blocked the turn')
      else this.update(rec, 'FAILED', 'DSH session or turn failed')
    } finally {
      lane.lastOrder = rec.order
      lane.idle = lane.depth === 1 && !lane.closing
    }
  }
  retire(id, lane) {
    if (lane.closing) return lane.closing
    this.lanes.delete(id)
    // The tail covers setup as well as turns. Even after a bounded close, its
    // continuation owns any late handle and disposes it exactly once.
    lane.closing = lane.tail
      .then(() => dispose(lane.entry?.handle))
      .then(released => {
        if (released && !lane.failed) this.quarantine.delete(id)
      })
    this.quarantine.set(id, lane.closing)
    return lane.closing
  }
  async sweep(now = Date.now()) {
    const releases = []
    for (const [id, lane] of this.lanes) {
      if (!lane.depth && now - lane.lastUsed >= 30 * 60 * 1000) releases.push(this.retire(id, lane))
    }
    if (releases.length) await bounded(releases, this.limits.grace)
  }
  async close() {
    this.closed = true
    clearInterval(this.reaper)
    const pending = [...this.records.values()]
    this.records.clear()
    for (const rec of pending) {
      if (rec.task.status.state === 'TASK_STATE_INPUT_REQUIRED') this.update(rec, 'CANCELED')
      else this.abort(rec)
    }
    for (const [id, lane] of this.lanes) this.retire(id, lane)
    await bounded([...this.quarantine.values()], this.limits.grace)
  }
}
