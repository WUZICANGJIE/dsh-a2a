export const config = { mode: 'safe', timeoutSeconds: 1800, workspace: process.cwd() }
export function host() {
  const persisted = new Map()
  const ctx = {
    sends: [],
    titles: [],
    created: [],
    resumed: [],
    disposed: 0,
    canceled: 0,
    denied: [],
    sessionPersistence: { stat: id => persisted.has(id) },
    sessionTitle: { rename: (_, title) => ctx.titles.push(title) },
    agentPresets: {
      resolve: () => ({ id: 'default' }),
      presetForSession: session => persisted.get(session.id) ?? 'default',
      mount: scope => {
        scope.mounted = true
      },
    },
    agentDefaultModel: { currentSelection: () => ({ provider: 'local', model: 'demo' }) },
    restrict: ({ deny }) => {
      ctx.denied.push(...deny)
      return () => {}
    },
    agents: { create: opts => open(opts, false), resume: opts => open(opts, true) },
  }
  async function open(opts, resume) {
    const id = opts.sessionId || opts.resumeSessionId
    const history = []
    let release
    let catalog = [
      'read',
      'write',
      'edit',
      'bash',
      'pwsh',
      'a2a_list',
      'a2a_task',
      'a2a_send',
      'a2a_cancel',
      'subagent',
      'subagent_fork',
      'workflow',
      'send_message',
    ]
    const handlers = new Set()
    let turn = 0,
      guard
    function emit(type, data) {
      for (const fn of handlers) fn(agent.session, { type, data })
    }
    const agent = {
      ctx: {
        on(name, fn) {
          if (name !== 'session/event') throw Error(name)
          handlers.add(fn)
          return () => handlers.delete(fn)
        },
      },
      id,
      session: { id, deriveMessages: () => history },
      send(msg, target, wake) {
        if (target !== 'next-turn' || !wake) throw Error('not woken')
        ctx.sends.push(msg)
        history.push(msg)
        emit('turn/start', { turn: ++turn })
        emit('user/message', msg)
        if (!ctx.hold)
          history.push({ role: 'assistant', content: [{ type: 'text', text: ctx.answer || 'DSH reply' }] })
        if (!ctx.hold) {
          emit('assistant/message', { turn, message: history.at(-1) })
          if (ctx.compact) history.length = 0
          emit('turn/end', { turn, reason: { kind: ctx.reason || 'completed' } })
        }
      },
      whenIdle() {
        if (ctx.hold)
          return new Promise(resolve => {
            release = resolve
          })
      },
      cancel() {
        ctx.canceled++
        release?.()
      },
    }
    const scope = {
      tools: {
        getAll: () => catalog.map(name => ({ name })),
        restrict: filter => {
          const result = ctx.restrict(filter)
          catalog = catalog.filter(n => !filter.deny.includes(n))
          return result
        },
        checkGuards: exec => {
          const reason = guard?.(exec)
          return reason ? { reason } : undefined
        },
        guard: fn => {
          guard = ctx.guard = fn
          return () => {}
        },
      },
    }
    ctx.alter?.(scope.tools)
    if (ctx.restrict !== false) await opts.setup(scope, agent)
    if (resume) ctx.resumed.push(id)
    else ctx.created.push(opts)
    if (!resume) persisted.set(id, opts.meta.agentPreset)
    return {
      agent,
      dispose() {
        ctx.disposed++
      },
    }
  }
  return ctx
}
