import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'
import { Tasks } from '../src/server/tasks.js'
import { host, config } from './host.mjs'
import { setTimeout as sleep } from 'node:timers/promises'
import { EventEmitter } from 'node:events'
import { sse } from '../src/server/protocol.js'

test('both policies fail closed on missing, ignored, false, throwing or rejected restrictions', async () => {
  for (const mode of ['safe', 'full'])
    for (const restrict of [
      null,
      false,
      () => undefined,
      () => false,
      () => {
        throw Error('canary')
      },
      async () => {
        throw Error('canary')
      },
    ]) {
      const ctx = host()
      ctx.restrict = restrict
      const tasks = new Tasks(ctx, { ...config, mode })
      const task = await tasks.start('abc', 'hello').done
      assert.equal(task.status.state, 'TASK_STATE_REJECTED')
      assert.equal(ctx.sends.length, 0)
      assert.doesNotMatch(JSON.stringify(task), /canary/)
      await tasks.close()
    }
})

test('same context FIFO, distinct contexts parallel; cancel only active turn, cleanup', async () => {
  const ctx = host()
  ctx.hold = true
  const tasks = new Tasks(ctx, config)
  const one = tasks.start('c', 'first'),
    two = tasks.start('c', 'second'),
    three = tasks.start('d', 'other')
  await tick()
  assert.equal(ctx.sends.length, 2)
  assert.equal(ctx.created.length, 2)
  assert.match(ctx.sends[0].content[0].text, /\[A2A inbound/)
  assert.equal(ctx.created[0].meta.agentPreset, 'default')
  assert.equal(ctx.created[0].agentOptions.model, 'demo')
  assert.deepEqual(ctx.titles, ['A2A: first', 'A2A: other'])
  for (const name of [
    'bash',
    'pwsh',
    'write',
    'edit',
    'subagent',
    'subagent_fork',
    'a2a_send',
    'a2a_task',
    'a2a_cancel',
    'a2a_list',
  ])
    assert.ok(ctx.denied.includes(name))
  assert.ok(ctx.guard({ name: 'a2a_new' }))
  assert.equal(ctx.guard({ name: 'read' }), undefined)
  tasks.cancel(one.task.id)
  assert.equal((await one.done).status.state, 'TASK_STATE_CANCELED')
  await tick()
  assert.equal(ctx.sends.length, 3)
  assert.equal(ctx.created.length, 2)
  assert.equal(ctx.canceled, 1)
  await tasks.close()
  assert.equal(ctx.disposed, 2)
  assert.equal(ctx.canceled, 3)
  assert.equal((await two.done).status.state, 'TASK_STATE_CANCELED')
  assert.equal((await three.done).status.state, 'TASK_STATE_CANCELED')
})

test('timeout aborts even a stalled turn; full permits bash but not A2A', async () => {
  const ctx = host()
  ctx.hold = true
  const tasks = new Tasks(ctx, { ...config, mode: 'full', timeoutSeconds: 0.03 })
  assert.equal((await tasks.start('c', 'run').done).status.state, 'TASK_STATE_FAILED')
  assert.equal(ctx.guard({ name: 'bash' }), undefined)
  assert.ok(ctx.guard({ name: 'a2a_cancel' }))
  assert.equal(ctx.canceled, 1)
  await tasks.close()
})

test('idle release resumes persisted ID and task cache evicts only completed work', async () => {
  const ctx = host()
  const tasks = new Tasks(ctx, config)
  for (let i = 0; i < 202; i++) await tasks.start('abc', `hello ${i}`).done
  assert.equal(tasks.records.size, 200)
  await tick() // settle the per-context tail after completion notification
  await tasks.sweep(Date.now() + 30 * 60 * 1000 + 1)
  assert.equal(ctx.disposed, 1)
  await tasks.start('abc', 'again').done
  assert.equal(ctx.resumed[0], ctx.created[0].sessionId)
  await tasks.close()
})
test('eviction uses completion order, preserving open questions and recently canceled ones', async t => {
  const ctx = host()
  const tasks = new Tasks(ctx, config)
  t.after(() => tasks.close())
  ctx.answer = '[INPUT_REQUIRED] clarify'
  const open = await tasks.start('abc', 'open').done
  const changed = await tasks.start('abc', 'later canceled').done
  ctx.answer = 'ok'
  const oldest = await tasks.start('abc', 'oldest').done
  for (let i = 0; i < 197; i++) await tasks.start('abc', 'next').done
  tasks.cancel(changed.id)
  await tasks.start('abc', 'overflow').done
  assert.throws(() => tasks.find(oldest.id), /Task not found/)
  assert.equal(tasks.find(open.id).task.status.state, 'TASK_STATE_INPUT_REQUIRED')
  assert.equal(tasks.find(changed.id).task.status.state, 'TASK_STATE_CANCELED')
})

test('inspect the mounted catalog via getAll, reject no-op masks and failed guards', async () => {
  for (const fail of ['mask', 'guard', null]) {
    const ctx = host()
    const create = ctx.agents.create
    ctx.agents.create = options =>
      create({
        ...options,
        setup: async (scope, agent) => {
          let names = ['read', 'write', 'a2a_task', 'plugin_other', 'subagent']
          scope.tools.getAll = viewer => {
            assert.equal(viewer, agent)
            assert.ok(scope.mounted)
            return names.map(name => ({ name }))
          }
          scope.tools.restrict = ({ deny, allow }) => {
            assert.deepEqual(allow, ['read'])
            assert.deepEqual(deny, names.slice(1))
            if (fail !== 'mask') names = allow
            return () => {}
          }
          if (fail === 'guard')
            scope.tools.guard = () => {
              throw Error('guard unavailable')
            }
          await options.setup(scope, agent)
        },
      })
    const tasks = new Tasks(ctx, config)
    const task = await tasks.start('x', 'Hello').done
    assert.equal(task.status.state, fail ? 'TASK_STATE_REJECTED' : 'TASK_STATE_COMPLETED')
    assert.equal(ctx.sends.length, fail ? 0 : 1)
    await tasks.close()
  }
})
test('missing inspection, inert mask, absent or inert guard reject both modes', async () => {
  for (const mode of ['safe', 'full'])
    for (const alter of [
      tools => delete tools.getAll,
      tools => delete tools.guard,
      tools => delete tools.checkGuards,
      tools => (tools.guard = () => () => {}),
      tools => (tools.restrict = () => () => {}),
    ]) {
      const ctx = host()
      ctx.alter = alter
      const tasks = new Tasks(ctx, { ...config, mode })
      const task = await tasks.start('x', 'untrusted').done
      assert.equal(task.status.state, 'TASK_STATE_REJECTED')
      assert.equal(ctx.sends.length, 0)
      await tasks.close()
    }
})
test('full blocks delegation; turn events survive compaction and reject failed partial text', async () => {
  const ctx = host()
  const tasks = new Tasks(ctx, { ...config, mode: 'full' })
  for (const [reason, state] of Object.entries({
    error: 'FAILED',
    blocked: 'REJECTED',
    aborted: 'CANCELED',
    completed: 'COMPLETED',
    'max-tokens': 'COMPLETED',
  })) {
    ctx.reason = reason
    ctx.compact = state === 'COMPLETED'
    ctx.answer = reason + '-reply'
    const task = await tasks.start('events', reason).done
    assert.equal(task.status.state, 'TASK_STATE_' + state)
    assert.equal(task.artifacts?.[0].parts[0].text, state === 'COMPLETED' ? ctx.answer : undefined)
  }
  for (const name of ['subagent', 'subagent_fork', 'spawn_agent', 'workflow', 'send_message', 'a2a_send'])
    assert.ok(ctx.guard({ name }))
  await tasks.close()
})

test('deadline includes queue and admission; late create gets disposed after bounded close', async () => {
  const ctx = host(),
    create = ctx.agents.create
  const gate = Promise.withResolvers()
  let signal
  ctx.agents.create = async options => {
    signal = options.signal
    const handle = await create(options)
    await gate.promise
    return handle
  }
  const tasks = new Tasks(ctx, { ...config, timeoutSeconds: 0.06 }, { grace: 25 })
  const a = tasks.start('slow', '1'),
    b = tasks.start('slow', '2')
  await tick()
  assert.ok(signal instanceof AbortSignal)
  assert.ok(b.timer)
  assert.equal((await a.done).status.state, 'TASK_STATE_FAILED')
  assert.ok(signal.aborted)
  assert.equal((await b.done).status.state, 'TASK_STATE_FAILED')
  let closed = false
  const closing = tasks.close().then(() => {
    closed = true
  })
  await tick()
  assert.equal(closed, false)
  await closing
  gate.resolve()
  await tick()
  await tick()
  assert.equal(ctx.disposed, 1)
  assert.equal(ctx.sends.length, 0)
})
test('abort while resuming passes the signal and close drains cooperative admission', async () => {
  const ctx = host()
  ctx.sessionPersistence.stat = () => true
  let signal
  const resume = ctx.agents.resume
  ctx.agents.resume = async opts => {
    signal = opts.signal
    const handle = await resume(opts)
    await sleep(30)
    return handle
  }
  const tasks = new Tasks(ctx, config, { grace: 200 })
  const rec = tasks.start('resume', 'turn')
  await tick()
  tasks.cancel(rec.task.id)
  await tasks.close()
  assert.equal(signal.aborted, true)
  assert.equal(ctx.disposed, 1)
  assert.equal(ctx.sends.length, 0)
})
test('stuck disposal quarantines just its context, live and queue limits bound admission', async () => {
  const ctx = host(),
    create = ctx.agents.create
  let calls = 0
  ctx.agents.create = async opts => {
    const h = await create(opts)
    if (!calls++) h.dispose = () => new Promise(() => {})
    return h
  }
  const tasks = new Tasks(ctx, { ...config, timeoutSeconds: 0.1 }, { live: 2, depth: 2, grace: 25 })
  await tasks.start('stuck', 'first').done
  await tick()
  await tasks.sweep(Date.now() + 31 * 60 * 1000)
  assert.throws(() => tasks.start('stuck', 'no'), /busy|unavailable/i)
  assert.equal((await tasks.start('other', 'second').done).status.state, 'TASK_STATE_COMPLETED')
  await tick()
  ctx.hold = true
  const one = tasks.start('other', 'hold'),
    two = tasks.start('other', 'queued')
  assert.throws(() => tasks.start('other', 'overflow'), /limit/i)
  assert.throws(() => tasks.start('more', 'overflow'), /limit/i)
  await tasks.close()
  assert.ok(one.finished && two.finished)
  assert.equal(ctx.disposed, 1)
})
test('SSE skips encoding a terminal status when its artifact already filled the buffer', () => {
  let encoded = 0
  const rec = { listeners: new Set(), task: { id: 'a' } }
  const res = Object.assign(new EventEmitter(), {
    writeHead() {},
    write(chunk) {
      if (chunk.includes('artifactUpdate')) this.writableLength = 600 * 1024
      return !this.writableLength
    },
    destroy() {
      this.destroyed = true
    },
  })
  sse(rec, 1, res)
  for (const notify of rec.listeners) {
    notify({ id: 'a', artifacts: [{}], status: { state: 'TASK_STATE_COMPLETED', toJSON: () => ++encoded } })
  }
  assert.ok(res.destroyed)
  assert.equal(rec.listeners.size, 0)
  assert.equal(res.listenerCount('drain'), 0)
  assert.equal(encoded, 0)
})

test('subscriber cap and backpressure remove stalled responses without blocking the turn', async () => {
  const ctx = host()
  ctx.hold = true
  const tasks = new Tasks(ctx, config, { subscribers: 1 })
  const rec = tasks.start('bounded', 'test')
  const res = Object.assign(new EventEmitter(), {
    writeHead() {},
    write() {
      return false
    },
    destroy() {
      this.destroyed = true
    },
  })
  sse(rec, 1, res)
  assert.throws(() => sse(rec, 2, res), /Subscriber limit/)
  res.writableLength = 600 * 1024
  await tick()
  assert.ok(res.destroyed)
  assert.equal(rec.listeners.size, 0)
  await tasks.close()
})
test('failed disposal remains quarantined across restart; no second handle for that context', async () => {
  const ctx = host(),
    create = ctx.agents.create
  ctx.agents.create = async opts => ({
    ...(await create(opts)),
    dispose: async () => {
      throw Error('dispose failure')
    },
  })
  const first = new Tasks(ctx, config)
  await first.start('failed', 'hi').done
  await first.close()
  const second = new Tasks(ctx, config)
  assert.throws(() => second.start('failed', 'again'), /unavailable/i)
  assert.equal((await second.start('separate', 'ok').done).status.state, 'TASK_STATE_COMPLETED')
  await second.close()
})
test('reused sessions re-check enforcement before admitting another message', async () => {
  const ctx = host()
  let scope
  ctx.alter = tools => {
    scope = tools
  }
  const tasks = new Tasks(ctx, config)
  assert.equal((await tasks.start('reuse', 'first').done).status.state, 'TASK_STATE_COMPLETED')
  scope.checkGuards = () => undefined
  assert.equal((await tasks.start('reuse', 'second').done).status.state, 'TASK_STATE_REJECTED')
  assert.equal(ctx.sends.length, 1)
  await tasks.close()
})
test('same workspace and context in two profiles never resume each other', async () => {
  const ctx = host()
  for (const dir of ['/profiles/lab', '/profiles/web', '/profiles/lab']) {
    ctx.profileContext = { dir }
    const tasks = new Tasks(ctx, config)
    assert.equal((await tasks.start('shared', 'hello').done).status.state, 'TASK_STATE_COMPLETED')
    await tasks.close()
  }
  assert.equal(ctx.created.length, 2)
  assert.notEqual(ctx.created[0].sessionId, ctx.created[1].sessionId)
  assert.deepEqual(ctx.resumed, [ctx.created[0].sessionId])
})
test('cancel pending persistence lookup without stranding the lane in quarantine', async () => {
  const ctx = host(),
    started = Promise.withResolvers()
  let signal
  ctx.sessionPersistence.stat = (_, options) =>
    new Promise((resolve, reject) => {
      signal = options?.signal
      started.resolve()
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
  const tasks = new Tasks(ctx, config, { grace: 50 })
  const rec = tasks.start('lookup', 'wait')
  await started.promise
  tasks.cancel(rec.task.id)
  await tasks.close()
  assert.equal(signal?.aborted, true)
  assert.equal(tasks.quarantine.size, 0)
  assert.equal(ctx.created.length, 0)
})
test('LRU frees an idle slot before opening the 33rd session and preserves the log', async () => {
  const ctx = host(),
    tasks = new Tasks(ctx, config)
  for (let i = 0; i < 32; i++) await tasks.start(String(i), 'hello').done
  await tasks.start('0', 'recent').done
  const next = await tasks.start('32', 'hello').done
  assert.equal(next.status.state, 'TASK_STATE_COMPLETED')
  assert.equal(ctx.disposed, 1)
  assert.equal(tasks.lanes.has('0'), true)
  assert.equal(tasks.lanes.has('1'), false)
  await tasks.start('1', 'again').done
  assert.equal(ctx.resumed[0], ctx.created[1].sessionId)
  assert.equal(tasks.lanes.size, 32)
  await tasks.close()
})
test('max-tokens marks the returned task as truncated', async () => {
  const ctx = host()
  ctx.reason = 'max-tokens'
  const tasks = new Tasks(ctx, config)
  const task = await tasks.start('x', 'hello').done
  assert.equal(task.metadata?.truncated, true)
  await tasks.close()
})

test('Timeline may deny todo_write first; the local policy probe still runs on setup and reuse', async t => {
  for (const mode of ['safe', 'full']) {
    const ctx = host()
    const probes = []
    let timeline = 0
    ctx.alter = tools => {
      const { getAll, checkGuards } = tools
      tools.getAll = agent => [
        ...getAll(agent),
        ...(ctx.denied.includes('todo_write') ? [] : [{ name: 'todo_write' }]),
      ]
      tools.checkGuards = exec => {
        if (exec.name === 'todo_write') {
          timeline++
          return { reason: 'Timeline replaces Todo. Use timeline_tree and timeline_tasks.' }
        }
        const denial = checkGuards(exec)
        if (exec.name === 'a2a__policy_probe__') probes.push(denial?.reason)
        return denial
      }
    }
    const tasks = new Tasks(ctx, { ...config, mode })
    t.after(() => tasks.close())
    for (const text of ['hello', 'again']) {
      assert.equal((await tasks.start('timeline', text).done).status.state, 'TASK_STATE_COMPLETED')
    }
    assert.equal(ctx.sends.length, 2)
    assert.ok(probes.length >= 3)
    assert.ok(probes.every(reason => reason === ctx.guard({ name: 'a2a_send' })))
    if (mode === 'safe') assert.ok(timeline >= 3)
  }
})

test('missing local guard cannot hide behind an outer guard or a spoofed probe denial', async t => {
  for (const mode of ['safe', 'full']) {
    for (const outer of ['none', 'named', 'all', 'same reason']) {
      const ctx = host()
      let probed = false
      ctx.alter = tools => {
        tools.guard = () => () => {}
        tools.checkGuards = ({ name }) => {
          if (name === 'a2a__policy_probe__') probed = true
          if (outer === 'none' || (outer === 'named' && name === 'a2a__policy_probe__')) return undefined
          return { reason: outer === 'same reason' ? 'Blocked by A2A inbound policy' : 'outer policy' }
        }
      }
      const tasks = new Tasks(ctx, { ...config, mode })
      t.after(() => tasks.close())
      assert.equal((await tasks.start('probe', 'hello').done).status.state, 'TASK_STATE_REJECTED')
      assert.equal(ctx.sends.length, 0)
      assert.equal(probed, true)
    }
  }
})

test('ordinary guard probes require a non-blank string reason', async t => {
  for (const reason of [undefined, '', '  ', true, {}]) {
    const ctx = host()
    ctx.alter = tools => {
      const { checkGuards } = tools
      tools.checkGuards = exec => (exec.name === 'write' ? { reason } : checkGuards(exec))
    }
    const tasks = new Tasks(ctx, config)
    t.after(() => tasks.close())
    assert.equal((await tasks.start('invalid', 'hello').done).status.state, 'TASK_STATE_REJECTED')
    assert.equal(ctx.sends.length, 0)
  }
})

test('mask delayed AgentToolRegistry tools before agent/created, never allow agent-local names', async t => {
  for (const mode of ['safe', 'full']) {
    const ctx = host()
    const inherited = ['read', 'a2a_send', 'run_code']
    const delegation = ['team_task_create', 'team_task_update', 'session_send_message']
    const delayed = [...delegation, 'plan_update', 'web_fetch']
    let disclosed = false,
      filter,
      scope
    ctx.alter = tools => {
      scope = tools
      tools.getAll = agent => {
        if (!agent) return [...inherited, ...delayed].map(name => ({ name }))
        const visible = [...inherited, ...(disclosed ? delayed : [])].filter(
          name => !filter || (!filter.deny.includes(name) && (!filter.allow || filter.allow.includes(name))),
        )
        // A scope's own tools bypass the inherited mask. They cannot be named in allow.
        return [...visible, 'ls'].map(name => ({ name }))
      }
      tools.restrict = policy => {
        if (policy.allow?.includes('ls')) throw Error('unknown inherited tool')
        filter = policy
        return () => {}
      }
    }
    const create = ctx.agents.create
    ctx.agents.create = async options => {
      const handle = await create(options)
      disclosed = true
      return handle
    }
    const tasks = new Tasks(ctx, { ...config, mode })
    t.after(() => tasks.close())
    const task = await tasks.start('late', 'hello').done
    assert.equal(task.status.state, 'TASK_STATE_COMPLETED', mode)
    assert.deepEqual(filter.allow, mode === 'safe' ? ['read'] : undefined)
    const expected = ['a2a_send', ...delegation]
    if (mode === 'safe') expected.push('plan_update')
    assert.deepEqual(filter.deny, expected)
    for (const name of delegation) assert.ok(scope.checkGuards({ name })?.reason, name)
    assert.equal(Boolean(scope.checkGuards({ name: 'plan_update' })), mode === 'safe')
    assert.equal(ctx.sends.length, 1)
  }
})

test('an unknown inherited allow name rejects admission without retrying a weaker mask', async t => {
  const ctx = host()
  let attempts = 0
  ctx.restrict = ({ allow }) => {
    attempts++
    if (allow?.includes('read')) throw Error('unknown inherited tool "read"')
    return () => {}
  }
  const tasks = new Tasks(ctx, config)
  t.after(() => tasks.close())
  assert.equal((await tasks.start('unknown', 'hello').done).status.state, 'TASK_STATE_REJECTED')
  assert.equal(attempts, 1)
  assert.equal(ctx.sends.length, 0)
})

test('Safe uses only live PTC registrations allowed by the host on create and resume', async t => {
  const ctx = host()
  const key = {}
  const mounted = []
  ctx.agentPresets.resolve = () => ({ id: 'ptc' })
  ctx.agentPresets.mount = (_, id) => mounted.push(id)
  ctx.agentPresets.acquireScope = () => ({ key, [Symbol.asyncDispose]() {} })
  const read = { name: 'read' }
  const alias = { name: 'ls', guidance: { section: 'tool:subagent' } }
  const entries = [read, { name: 'write' }, { name: 'glob' }, alias]
  let root, mask
  ctx.alter = tools => {
    root = mask = undefined
    const registrations = {
      getAll: viewer => entries.filter(tool => viewer === key || tool.name !== 'glob'),
      get: (name, viewer) => registrations.getAll(viewer).find(tool => tool.name === name),
    }
    tools.getRegistration = registrations.get
    tools.getAll = viewer => {
      if (!viewer) return []
      if (viewer === key || !root) return [{ name: 'run_code' }]
      return root.getAll(viewer).filter(tool => !mask || mask.allow.includes(tool.name))
    }
    tools.setRoot = registry => {
      root = registry
      return registry.include(registrations)
    }
    tools.restrict = policy => {
      mask = policy
      return () => {}
    }
  }
  const tasks = new Tasks(ctx, config)
  t.after(() => tasks.close())
  for (const text of ['create', 'resume']) {
    assert.equal((await tasks.start('ptc', text).done).status.state, 'TASK_STATE_COMPLETED')
    assert.deepEqual(mask.allow, ['read'])
    assert.equal(root.get('read', {}), read)
    assert.equal(root.get('write', {}), undefined)
    assert.equal(root.get('ls', {}), undefined)
    assert.ok(mask.deny.includes('ls'))
    assert.ok(ctx.guard({ name: 'ls' }))
    assert.ok(ctx.guard({ name: 'run_code' }))
    assert.equal(ctx.guard({ name: 'read' }), undefined)
    await tick()
    await tasks.sweep(Date.now() + 31 * 60 * 1000)
  }
  assert.deepEqual(mounted, ['ptc', 'ptc'])
  assert.deepEqual(ctx.resumed, [ctx.created[0].sessionId])
  entries[0] = { name: 'read', origin: { name: 'reader', guidance: { section: 'tool:subagent' } } }
  assert.equal(root.get('read', {}), undefined)
  assert.deepEqual(root.getAll({}), [])
  assert.ok(ctx.guard({ name: 'read', definition: entries[0] }))
  entries.shift()
  assert.equal(root.get('read', {}), undefined)
})

test('Full PTC rejects renamed and late subagent bindings using the dispatched definition and its origin', async t => {
  const ctx = host()
  const binding = { name: 'reviewer', guidance: { section: 'tool:subagent' } }
  let current
  ctx.agentPresets.resolve = () => ({ id: 'ptc' })
  ctx.alter = tools => {
    tools.getAll = () => [{ name: 'run_code' }]
    tools.getRegistration = name => name === 'reviewer' ? current : undefined
  }
  const tasks = new Tasks(ctx, { ...config, mode: 'full' })
  t.after(() => tasks.close())
  assert.equal((await tasks.start('nested', 'test').done).status.state, 'TASK_STATE_COMPLETED')
  const exec = { name: 'reviewer', parent: { name: 'run_code' } }
  assert.equal(ctx.guard({ ...exec, definition: { name: 'reviewer' } }), undefined)
  current = binding
  assert.ok(ctx.guard({ ...exec, definition: binding }))
  assert.ok(ctx.guard(exec))
  current = undefined
  const wrapped = { name: 'inspect', origin: { name: 'proxy', origin: binding } }
  assert.ok(ctx.guard({ ...exec, name: 'inspect', definition: wrapped }))
  assert.ok(ctx.guard({ ...exec, definition: { name: 'reviewer', origin: { name: 'a2a_send' } } }))
})

test('Native masks subagent definitions even under read-only names and refuses late replacements', async t => {
  for (const mode of ['full', 'safe']) {
    const ctx = host()
    const alias = { name: mode === 'full' ? 'reviewer' : 'read', guidance: { section: 'tool:subagent' } }
    let mask, replacement
    ctx.alter = tools => {
      tools.getAll = () => [alias, replacement ?? { name: 'grep' }].filter(d => !mask?.deny.includes(d.name))
      tools.restrict = policy => {
        mask = policy
        return () => {}
      }
    }
    const tasks = new Tasks(ctx, { ...config, mode })
    t.after(() => tasks.close())
    assert.equal((await tasks.start('native', 'first').done).status.state, 'TASK_STATE_COMPLETED')
    assert.ok(mask.deny.includes(alias.name))
    assert.deepEqual(mask.allow, mode === 'safe' ? ['grep'] : undefined)
    assert.ok(ctx.guard({ name: alias.name }))
    replacement = { name: 'grep', origin: alias }
    assert.ok(ctx.guard({ name: 'grep', definition: replacement }))
    assert.equal((await tasks.start('native', 'next').done).status.state, 'TASK_STATE_REJECTED')
    assert.equal(ctx.sends.length, 1)
  }
})

test('Full keeps the PTC root but masks delegation inside its SDK and checks nested calls', async t => {
  const ctx = host()
  ctx.agentPresets.resolve = () => ({ id: 'ptc' })
  ctx.alter = tools => {
    tools.getAll = () => [{ name: 'run_code' }]
    tools.getRegistration = name => name === 'subagent' && ctx.lostMask ? { name } : undefined
  }
  const tasks = new Tasks(ctx, { ...config, mode: 'full' })
  t.after(() => tasks.close())
  assert.equal((await tasks.start('full', 'test').done).status.state, 'TASK_STATE_COMPLETED')
  for (const name of ['subagent', 'subagent_fork', 'send_message', 'session_send_message', 'a2a_send']) {
    assert.ok(ctx.denied.includes(name), name)
    assert.ok(ctx.guard({ name, parent: { name: 'run_code' } }), name)
  }
  assert.equal(ctx.guard({ name: 'run_code' }), undefined)
  assert.equal(ctx.guard({ name: 'write' }), undefined)
  ctx.lostMask = true
  assert.equal((await tasks.start('full', 'again').done).status.state, 'TASK_STATE_REJECTED')
  assert.equal(ctx.sends.length, 1)
})

test('resume rejects a missing preset service or an unrecoverable saved chat instead of using global tools', async t => {
  for (const mode of ['full', 'safe']) {
    for (const failure of ['missing', 'no selection', 'wrong mount']) {
      const ctx = host()
      ctx.sessionPersistence.stat = () => true
      const resume = ctx.agents.resume
      ctx.agents.resume = options => resume({
        ...options,
        setup(scope, agent) {
          agent.session.header = { agentPreset: 'chat' }
          return options.setup(scope, agent)
        },
      })
      ctx.agentPresets.presetForSession = () => failure === 'no selection' ? null : 'chat'
      if (failure === 'missing') delete ctx.agentPresets
      if (failure === 'wrong mount') ctx.agentPresets.composedPreset = () => 'ptc'
      const tasks = new Tasks(ctx, { ...config, mode })
      t.after(() => tasks.close())
      assert.equal((await tasks.start('saved', 'hello').done).status.state, 'TASK_STATE_REJECTED', failure)
      assert.equal(ctx.sends.length, 0)
    }
  }
})

test('resume mounts the recorded preset without resolving a broken default', async t => {
  for (const mode of ['full', 'safe']) {
    const ctx = host()
    ctx.sessionPersistence.stat = () => true
    ctx.agentPresets.resolve = () => assert.fail('default must not be consulted')
    ctx.agentPresets.presetForSession = () => 'chat'
    ctx.agentPresets.mount = (_, id) => assert.equal(id, 'chat')
    const tasks = new Tasks(ctx, { ...config, mode })
    t.after(() => tasks.close())
    assert.equal((await tasks.start('saved', 'hello').done).status.state, 'TASK_STATE_COMPLETED')
    assert.equal(ctx.sends.length, 1)
  }
})

test('Safe never replaces a saved chat or custom preset when the default changes to PTC', async t => {
  for (const preset of ['chat', 'custom']) {
    const ctx = host()
    const mounted = []
    ctx.agentPresets.resolve = () => ({ id: preset })
    ctx.agentPresets.mount = (_, id) => mounted.push(id)
    ctx.agentPresets.presetForSession = () => preset
    ctx.alter = tools => {
      tools.getAll = () => [{ name: preset === 'chat' ? 'web_search' : 'run_code' }]
      tools.setRoot = () => assert.fail('must not replace this root')
    }
    const tasks = new Tasks(ctx, config)
    t.after(() => tasks.close())
    assert.equal((await tasks.start('restricted', 'create').done).status.state, 'TASK_STATE_COMPLETED')
    await tick()
    await tasks.sweep(Date.now() + 31 * 60 * 1000)
    ctx.agentPresets.resolve = () => ({ id: 'ptc' })
    assert.equal((await tasks.start('restricted', 'resume').done).status.state, 'TASK_STATE_COMPLETED')
    assert.deepEqual(mounted, [preset, preset])
    assert.ok(ctx.guard({ name: 'run_code' }))
  }
})

test('Safe rejects a missing or inert PTC root and uninspectable inherited tools', async t => {
  for (const failure of ['missing', 'inert', 'no lease', 'no lookup']) {
    const ctx = host()
    ctx.agentPresets.resolve = () => ({ id: 'ptc' })
    if (failure !== 'no lease') ctx.agentPresets.acquireScope = () => ({ key: {}, [Symbol.asyncDispose]() {} })
    ctx.alter = tools => {
      let native = false
      tools.getAll = () => [{ name: native ? 'read' : 'run_code' }]
      if (failure !== 'missing') tools.setRoot = () => {
        native = failure !== 'inert'
        return () => {}
      }
      if (failure !== 'no lookup') tools.getRegistration = () => ({ name: 'read' })
    }
    const tasks = new Tasks(ctx, config)
    t.after(() => tasks.close())
    assert.equal((await tasks.start('fail', 'test').done).status.state, 'TASK_STATE_REJECTED', failure)
    assert.equal(ctx.sends.length, 0)
  }
})

test('safe allow retains read tools inherited from a mounted preset absent from the global catalog', async t => {
  const ctx = host()
  const key = {}
  let released = 0,
    mask
  ctx.agentPresets.acquireScope = async id => {
    assert.equal(id, 'default')
    return { key, [Symbol.asyncDispose]: async () => { released++ } }
  }
  ctx.alter = tools => {
    tools.getAll = viewer => {
      if (!viewer) return [{ name: 'web_search' }]
      if (viewer === key) return [{ name: 'read' }, { name: 'web_search' }]
      return [{ name: 'read' }, { name: 'ls' }]
    }
    tools.restrict = policy => {
      mask = policy
      return () => {}
    }
  }
  const tasks = new Tasks(ctx, config)
  t.after(() => tasks.close())
  assert.equal((await tasks.start('preset', 'hello').done).status.state, 'TASK_STATE_COMPLETED')
  assert.deepEqual(mask.allow, ['read'])
  assert.equal(released, 1)
})

test('ListTasks avoids re-parsing stored timestamps', async t => {
  const { Readable } = await import('node:stream')
  const { dispatch } = await import('../src/server/protocol.js')
  const ctx = host()
  const tasks = new Tasks(ctx, config)
  t.after(() => tasks.close())
  for (let i = 0; i < 200; i++) await tasks.start('bulk', `msg ${i}`).done
  // ListTasks should not re-parse all 200 stored ISO timestamps.
  const dateParse = t.mock.method(Date, 'parse')
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ListTasks', params: { pageSize: 20 } })
  const req = Object.assign(Readable.from([Buffer.from(body)]), { headers: { 'a2a-version': '1.0' } })
  let responseBody = ''
  const res = {
    writeHead() {},
    end(chunk) {
      responseBody += chunk ?? ''
    },
  }
  await dispatch(req, res, tasks)
  const listed = JSON.parse(responseBody).result
  assert.equal(listed.totalSize, 200)
  assert.equal(listed.tasks.length, 20)
  assert.equal(dateParse.mock.callCount(), 0)
})

test('single-read origin inspection blocks changing accessors and self-cycles in both modes', async t => {
  const onceOrigin = (name, denied) => {
    let reads = 0
    return {
      name,
      get origin() {
        return ++reads === 1 ? denied : undefined
      },
      get reads() {
        return reads
      },
    }
  }
  for (const mode of ['safe', 'full']) {
    const ctx = host()
    const tasks = new Tasks(ctx, { ...config, mode })
    t.after(() => tasks.close())
    assert.equal((await tasks.start('origin', 'hello').done).status.state, 'TASK_STATE_COMPLETED')

    const direct = onceOrigin('read', { name: 'reviewer', guidance: { section: 'tool:subagent' } })
    assert.ok(ctx.guard({ name: 'read', definition: direct }), `${mode}: direct changing origin`)
    assert.equal(direct.reads, 1)

    const inner = onceOrigin('grep', { name: 'a2a_send' })
    const chained = onceOrigin('read', inner)
    assert.ok(ctx.guard({ name: 'read', definition: chained }), `${mode}: nested changing origin`)
    assert.equal(chained.reads, 1)
    assert.equal(inner.reads, 1)

    const cycle = { name: 'read' }
    cycle.origin = cycle
    assert.ok(ctx.guard({ name: 'read', definition: cycle }), `${mode}: self-cycle origin`)

    // Also verify catalog inspection during protect() catches a changing origin accessor.
    const catalogCtx = host()
    let masked = []
    catalogCtx.alter = tools => {
      const hidden = onceOrigin('read', { name: 'subagent' })
      tools.getAll = () => [hidden, { name: 'grep' }].filter(d => !masked.includes(d.name))
      tools.restrict = policy => {
        masked = policy.deny
        return () => {}
      }
    }
    const catalogTasks = new Tasks(catalogCtx, { ...config, mode })
    t.after(() => catalogTasks.close())
    assert.equal((await catalogTasks.start('catalog-origin', 'hello').done).status.state, 'TASK_STATE_COMPLETED')
    assert.ok(masked.includes('read'), `${mode}: catalog changing origin must be denied`)
    assert.ok(catalogCtx.guard({ name: 'read' }), `${mode}: denied catalog name stays guarded`)
  }
})
