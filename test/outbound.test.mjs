import test from 'node:test'
import assert from 'node:assert/strict'
import { listen, json } from './http.mjs'
import { createTools, discover, redact } from '../src/server/outbound.js'
import { setTimeout as delay } from 'node:timers/promises'

const peer = { id: '1', name: 'hermes', enabled: true, timeoutSeconds: 5 }
function tools(url) {
  const store = {
    agents: [
      { ...peer, url },
      { ...peer, name: 'off', enabled: false },
    ],
    secret: async () => 'test-token',
  }
  const defs = createTools(store)
  assert.deepEqual(
    defs.map(d => d.name),
    ['a2a_list', 'a2a_send', 'a2a_task', 'a2a_cancel'],
  )
  return async (method, args = {}, id = 'one') =>
    JSON.parse(await defs.find(d => d.name === `a2a_${method}`).execute(args, { agent: { id } }))
}

test('Hermes JSONRPC, 404 alias, tenant, scoped memory, polling and bare results', async t => {
  const calls = [],
    paths = [],
    jobs = new Map()
  const url = await listen(t, async (req, res) => {
    assert.equal(req.headers['a2a-version'], '1.0')
    assert.equal(req.headers.authorization, 'Bearer test-token')
    paths.push(req.url)
    if (req.url.endsWith('agent-card.json')) return res.writeHead(404).end()
    if (req.url.endsWith('agent.json'))
      return res.end(
        JSON.stringify({
          name: 'Hermes',
          description: 'test-token',
          capabilities: { streaming: true },
          skills: [{ name: 'research' }],
          supportedInterfaces: [
            { protocolBinding: 'JSONRPC', url: url + '/rpc', tenant: 'lab', protocolVersion: '1.0' },
          ],
        }),
      )
    assert.equal(req.url, '/rpc')
    const { id, jsonrpc, method, params } = await json(req)
    calls.push({ method, params })
    assert.equal(jsonrpc, '2.0')
    assert.equal(params.tenant, 'lab')
    let result
    if (method === 'SendStreamingMessage') {
      assert.equal(params.message.role, 'ROLE_USER')
      assert.deepEqual(params.message.parts, [{ text: 'hi' }])
      assert.ok(params.message.messageId)
      const contextId = params.message.contextId || `ctx${calls.length}`
      const taskId = contextId === 'ctx1' ? 'job' : `job${calls.length}`
      jobs.set(taskId, contextId)
      result = {
        task: {
          id: taskId,
          contextId,
          status: { state: 'TASK_STATE_WORKING' },
        },
      }
    } else {
      assert.ok(jobs.has(params.id))
      result = {
        id: params.id,
        contextId: jobs.get(params.id),
        status: { state: method === 'CancelTask' ? 'TASK_STATE_CANCELED' : 'TASK_STATE_COMPLETED' },
        artifacts: [{ artifactId: 'a', parts: [{ text: 'answer test-token' }] }],
      }
    }
    res.end(JSON.stringify({ jsonrpc, id, result }))
  })
  const call = tools(url)
  const list = await call('list')
  assert.equal(list.length, 1)
  assert.equal(list[0].online, true)
  assert.match(JSON.stringify(list), /research/)
  assert.doesNotMatch(JSON.stringify(list), /test-token/)
  assert.deepEqual(paths, ['/.well-known/agent-card.json', '/.well-known/agent.json'])
  const args = { agent: 'hermes', message: 'hi' }
  const reply = await call('send', args)
  assert.equal(reply.status, 'TASK_STATE_COMPLETED')
  assert.equal(reply.context_id, 'ctx1')
  assert.equal(reply.task_id, 'job')
  assert.match(reply.reply, /BEGIN EXTERNAL DATA[\s\S]*answer[\s\S]*END EXTERNAL DATA/)
  assert.doesNotMatch(JSON.stringify(reply), /test-token/)
  assert.deepEqual(
    calls.map(c => c.method),
    ['SendStreamingMessage', 'GetTask'],
  )
  const send = async extra => {
    const answer = await call('send', { ...args, wait: false, ...extra })
    assert.equal(answer.status, 'TASK_STATE_WORKING')
    return answer
  }
  assert.equal((await send()).task_id, 'job')
  assert.equal(calls[2].params.configuration.returnImmediately, true)
  assert.equal(calls[2].params.message.contextId, 'ctx1')
  await send({ new_conversation: true })
  assert.notEqual(calls[3].params.message.contextId, 'ctx1')
  await send()
  assert.equal(calls[4].method, 'GetTask')
  assert.equal(calls[4].params.id, 'job4')
  assert.equal(calls[5].params.message.contextId, 'ctx4')
  await send({ context_id: 'custom' })
  assert.equal(calls[6].params.message.contextId, 'custom')
  await call('send', { ...args, wait: false }, 'two')
  assert.notEqual(calls[7].params.message.contextId, 'custom')
  assert.match((await call('task', { agent: 'hermes', task_id: 'job' })).reply, /answer/)
  assert.equal((await call('cancel', { agent: 'hermes', task_id: 'job' })).status, 'TASK_STATE_CANCELED')
  for (const agent of ['off', url]) assert.equal((await call('send', { ...args, agent })).status, 'error')
  assert.equal(calls.length, 10)
})

test('card redirects stay same-origin, RPC redirect refused, byte and token limits', async t => {
  let hits = 0,
    mode = 'cross'
  const other = await listen(t, (req, res) => {
    hits++
    res.end('{}')
  })
  const url = await listen(t, (req, res) => {
    if (mode === 'large') return res.end(' '.repeat(4194305))
    if (mode === 'redirect' || req.method === 'POST') return res.writeHead(307, { location: other }).end()
    res.end(JSON.stringify({ name: 'test', url: mode === 'cross' ? other : url }))
  })
  await assert.rejects(discover({ ...peer, url }, 'key'), /origin/i)
  await assert.rejects(discover({ ...peer, url, allowCrossOriginToken: true }, 'key'), /origin/i)
  mode = 'redirect'
  await assert.rejects(discover({ ...peer, url }, 'key'), { code: 'cardRedirect' })
  mode = 'large'
  await assert.rejects(discover({ ...peer, url }, 'key'), /large/)
  mode = 'post'
  assert.equal((await tools(url)('send', { agent: 'hermes', message: 'hi' })).status, 'error')
  assert.equal(hits, 0)
  await assert.rejects(discover({ ...peer, url: 'http://example.invalid' }, 'key'), /HTTPS/)
})
test('fragmented SSE preserves UTF-8, multiline data and mixed delimiters; EOF is not a delimiter', async t => {
  const url = 'http://127.0.0.1'
  const text = '分片🐈'.repeat(40)
  let ending = '\n'
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    if (!options.body) return Response.json({ name: 'peer', url, capabilities: { streaming: true } })
    const { id } = JSON.parse(options.body)
    const message = { role: 'ROLE_AGENT', parts: [{ text }] }
    const bytes = Buffer.from(
      `: ping\r\n\r\nevent: result\ndata: {"id":"${id}",\r\n: ignored\ndata: "jsonrpc":"2.0",` +
        `\ndata: "result":${JSON.stringify({ message })}}\r\n${ending}`,
    )
    const body = new ReadableStream({
      start(controller) {
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte))
        controller.close()
      },
    })
    return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
  })
  const client = await discover({ ...peer, url })
  assert.deepEqual((await client.call('SendMessage', {})).parts, [{ text }])
  ending = ''
  await assert.rejects(client.call('SendMessage', {}), /Incomplete A2A stream/)
})

test('SSE checks every update against one set of credential patterns per stream', async t => {
  let scans = 0
  const secrets = {
    *[Symbol.iterator]() {
      scans++
      yield 'other+key'
    },
  }
  const url = 'http://127.0.0.1'
  let artifactId = 'ok'
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    if (!options.body) return Response.json({ name: 'peer', url, capabilities: { streaming: true } })
    const { id } = JSON.parse(options.body)
    const task = { id: 't', contextId: 'c', status: { state: 'TASK_STATE_WORKING' } }
    const events = [
      { task },
      ...Array(12).fill({ statusUpdate: { taskId: task.id, status: task.status } }),
      { artifactUpdate: { taskId: task.id, artifact: { artifactId, parts: [{ text: 'answer' }] } } },
      { statusUpdate: { taskId: task.id, status: { state: 'TASK_STATE_COMPLETED' } } },
    ]
    const body = events.map(result => `data: ${JSON.stringify({ id, jsonrpc: '2.0', result })}\n\n`).join('')
    return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
  })
  const streams = new Set()
  const client = await discover({ ...peer, url }, '', undefined, streams, undefined, secrets)
  async function send() {
    const tracking = {}
    await client.call('SendMessage', {}, { tracking })
    const answer = await tracking.stream.done
    assert.equal(streams.size, 0)
    return answer
  }
  assert.match((await send()).reply, /answer/)
  assert.equal(scans, 1)
  artifactId = 'bad-other%2Bkey'
  assert.equal(await send(), undefined)
})

test('Hermes streaming peer: async send returns its initial task without abandoning the stream', async t => {
  let finish
  const ended = new Promise(resolve => {
    finish = resolve
  })
  let release, method, immediate
  const barrier = new Promise(resolve => {
    release = resolve
  })
  const url = await listen(t, async (req, res) => {
    if (req.method === 'GET')
      return res.end(
        JSON.stringify({
          url,
          name: 'Hermes',
          provider: { organization: 'Hermes Agent' },
          capabilities: { streaming: true },
        }),
      )
    const body = await json(req)
    method = body.method
    immediate = body.params.configuration.returnImmediately
    if (method !== 'SendStreamingMessage') return res.writeHead(400).end()
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const frame = result => 'data: ' + JSON.stringify({ id: body.id, jsonrpc: '2.0', result }) + '\n\n'
    const task = { id: 'early', contextId: 'context', status: { state: 'TASK_STATE_SUBMITTED' } }
    res.write(': heartbeat\n\nda')
    res.write(frame({ task }).slice(2))
    await barrier
    res.end(
      frame({
        statusUpdate: { taskId: 'early', contextId: 'context', status: { state: 'TASK_STATE_COMPLETED' } },
      }) + ': done\n\n',
    )
    finish()
  })
  const reply = await tools(url)('send', {
    agent: 'hermes',
    message: 'ping',
    wait: false,
    timeout_seconds: 1,
  })
  release()
  assert.equal(method, 'SendStreamingMessage')
  assert.equal(immediate, true)
  assert.equal(reply.task_id, 'early')
  assert.equal(reply.context_id, 'context')
  await ended
})

test('message oneof or bare message, input-required is actionable, bounded polling retains task ID', async t => {
  let shape = 0
  const message = { role: 'ROLE_AGENT', contextId: 'my-context', parts: [{ text: 'hello' }] }
  const url = await listen(t, async (req, res) => {
    if (req.method === 'GET') return res.end(JSON.stringify({ url, name: 'peer' }))
    const { id } = await json(req)
    const result = [
      { message },
      message,
      { task: { id: 'ask', contextId: 'c', status: { state: 'TASK_STATE_INPUT_REQUIRED', message } } },
    ][shape++] || { id: 'slow', contextId: 'context', status: { state: 'TASK_STATE_WORKING' } }
    res.end(JSON.stringify({ jsonrpc: '2.0', id, result }))
  })
  const call = tools(url)
  const send = () => call('send', { agent: 'hermes', message: 'test', timeout_seconds: 1 })
  for (let i = 0; i < 2; i++) assert.match((await send()).reply, /hello/)
  assert.equal((await send()).status, 'TASK_STATE_INPUT_REQUIRED')
  const slow = await send()
  assert.equal(slow.status, 'timeout')
  assert.equal(slow.task_id, 'slow')
})
test('same-origin redirects allowed, preview and model output never echo a token in IDs', async t => {
  const url = await listen(t, async (req, res) => {
    if (req.url.endsWith('agent-card.json')) return res.writeHead(302, { location: '/card' }).end()
    if (req.url === '/card')
      return res.end(JSON.stringify({ url, name: 'peer', skills: [{ id: 'test-token' }] }))
    const { id } = await json(req)
    res.end(
      JSON.stringify({
        id,
        jsonrpc: '2.0',
        result: { task: { id: 'test-token', contextId: 'safe', status: { state: 'TASK_STATE_COMPLETED' } } },
      }),
    )
  })
  const { summary } = await discover({ ...peer, url }, 'test-token')
  assert.equal(summary.online, true)
  assert.doesNotMatch(JSON.stringify(summary), /test-token/)
  assert.doesNotMatch(
    JSON.stringify(await tools(url)('send', { agent: 'hermes', message: 'ping' })),
    /test-token/,
  )
})

test('Hermes background drain outlives admission deadline; cancel and disposal close streams', async t => {
  const streams = new Map(),
    finished = new Set()
  const url = await listen(t, async (req, res) => {
    if (req.method === 'GET')
      return res.end(
        JSON.stringify({
          url,
          name: 'Hermes',
          provider: { organization: 'Hermes Agent' },
          capabilities: { streaming: true },
        }),
      )
    const { method, id, params } = await json(req)
    const key = params.message?.parts[0].text ?? params.id
    const task = {
      id: key,
      contextId: 'ctx',
      status: {
        state:
          method === 'CancelTask'
            ? 'TASK_STATE_CANCELED'
            : finished.has(key)
              ? 'TASK_STATE_COMPLETED'
              : 'TASK_STATE_SUBMITTED',
      },
    }
    if (method !== 'SendStreamingMessage')
      return res.end(JSON.stringify({ jsonrpc: '2.0', id, result: task }))
    const closed = Promise.withResolvers()
    streams.set(key, closed)
    res.on('close', () => closed.resolve())
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const frame = result => 'data: ' + JSON.stringify({ id, jsonrpc: '2.0', result }) + '\n\n'
    res.write(frame({ task }))
    if (key === 'slow') {
      await delay(1550)
      if (!res.destroyed) {
        finished.add(key)
        res.end(frame({ statusUpdate: { taskId: key, status: { state: 'TASK_STATE_COMPLETED' } } }))
      }
    }
  })
  const life = new AbortController()
  const defs = createTools({ agents: [{ ...peer, url }], secret: async () => '' }, life.signal)
  const call = async (i, opts) => JSON.parse(await defs[i].execute({ agent: 'hermes', ...opts }))
  for (const key of ['slow', 'stop', 'dispose']) {
    const start = await call(1, { message: key, wait: false, timeout_seconds: 1 })
    assert.equal(start.task_id, key)
    assert.equal(start.status, 'TASK_STATE_SUBMITTED')
    if (key === 'slow') {
      await delay(1650)
      assert.equal((await call(2, { task_id: key })).status, 'TASK_STATE_COMPLETED')
    } else if (key === 'stop') await call(3, { task_id: key })
    else life.abort()
    assert.equal(await Promise.race([streams.get(key).promise.then(() => true), delay(300, false)]), true)
  }
})
test('later reset wins over slow earlier response; auth-required preserves IDs', async t => {
  const gate = Promise.withResolvers(),
    started = Promise.withResolvers()
  let last
  const url = await listen(t, async (req, res) => {
    if (req.method === 'GET') return res.end(JSON.stringify({ name: 'lab', url }))
    const { id, params } = await json(req)
    const text = params.message.parts[0].text
    last = params.message.contextId
    if (text === 'first') {
      started.resolve()
      await gate.promise
    }
    const task = { id: text, contextId: text + '-ctx', status: { state: 'TASK_STATE_AUTH_REQUIRED' } }
    res.end(JSON.stringify({ jsonrpc: '2.0', id, result: { task } }))
  })
  const call = tools(url)
  const first = call('send', { agent: 'hermes', message: 'first' })
  await started.promise
  const reset = await call('send', { agent: 'hermes', message: 'new', new_conversation: true })
  gate.resolve()
  await first
  await call('send', { agent: 'hermes', message: 'followup' })
  assert.equal(last, 'new-ctx')
  assert.equal(reset.task_id, 'new')
  assert.equal(reset.status, 'TASK_STATE_AUTH_REQUIRED')
})
async function streamFixture(t) {
  const pending = new Map(),
    events = [],
    life = new AbortController()
  t.after(() => life.abort())
  const state = { fault: '', requests: 0, ready: Promise.withResolvers() }
  const url = await listen(t, async (req, res) => {
    if (req.method === 'GET') {
      if (state.fault === 'discovery') return res.writeHead(503).end()
      return res.end(
        JSON.stringify({
          name: 'Hermes',
          url,
          provider: { organization: 'Hermes Agent' },
          capabilities: { streaming: true },
        }),
      )
    }
    const { method, params, id } = await json(req)
    const key = params.message?.parts[0].text ?? params.id
    const task = { id: key, contextId: 'ctx', status: { state: 'TASK_STATE_SUBMITTED' } }
    if (state.fault === 'malformed') task.contextId = {}
    const body = result => JSON.stringify({ jsonrpc: '2.0', id, result })
    if (method === 'CancelTask') {
      events.push('cancel:' + key)
      if (state.fault === 'rpc') return res.writeHead(503).end()
      if (state.fault !== 'unconfirmed') task.status.state = 'TASK_STATE_CANCELED'
      if (state.fault === 'other') task.id = 'not-the-same'
      events.push('confirm:' + key)
      return res.end(body(task))
    }
    if (method === 'GetTask') {
      if (pending.get(key)?.finished) task.status.state = 'TASK_STATE_COMPLETED'
      return res.end(body(task))
    }
    state.requests++
    if (state.requests === 8) state.ready.resolve()
    if (key.startsWith('bad')) return res.writeHead(500).end()
    const closed = Promise.withResolvers()
    const frame = result => 'data: ' + body(result) + '\n\n'
    const record = {
      closed: closed.promise,
      finish() {
        if (res.destroyed) return
        record.finished = true
        res.end(frame({ statusUpdate: { taskId: key, status: { state: 'TASK_STATE_COMPLETED' } } }))
      },
    }
    pending.set(key, record)
    res.once('close', () => {
      events.push('closed:' + key)
      closed.resolve()
    })
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    if (state.gate) await state.gate.promise
    if (!res.destroyed) res.write(frame({ task }))
  })
  const agents = Array.from({ length: 5 }, (_, i) => ({ ...peer, id: String(i), name: 'peer' + i, url }))
  const defs = createTools({ agents, secret: async () => '', secrets: async () => ['stream-canary'] }, life.signal)
  const call = async (i, params, n = 0) => JSON.parse(await defs[i].execute({ agent: 'peer' + n, ...params }))
  return {
    state,
    events,
    pending,
    send: (message, n) => call(1, { message, wait: false }, n),
    cancel: (task_id, n) => call(3, { task_id }, n),
    get: task_id => call(2, { task_id }),
  }
}
test('failed discovery, RPC errors and wrong cancellation acknowledgments leave SSE connected', async t => {
  const { state, events, pending, send, cancel, get } = await streamFixture(t)
  for (const fault of ['discovery', 'rpc', 'other', 'unconfirmed']) {
    assert.equal((await send(fault)).task_id, fault)
    state.fault = fault
    const reply = await cancel(fault)
    assert.equal(reply.status, 'error')
    state.fault = ''
    await delay(30)
    assert.ok(!events.includes('closed:' + fault))
    pending.get(fault).finish()
    await pending.get(fault).closed
    assert.equal((await get(fault)).status, 'TASK_STATE_COMPLETED')
  }
})
test('remote CancelTask acknowledgment precedes stream shutdown', async t => {
  const { events, pending, send, cancel } = await streamFixture(t)
  await send('active')
  assert.equal((await cancel('active')).status, 'TASK_STATE_CANCELED')
  await pending.get('active').closed
  assert.deepEqual(events, ['cancel:active', 'confirm:active', 'closed:active'])
})
test('reserve before POST: eight per agent and 32 total, reclaim on finish, error or cancellation', async t => {
  const { state, pending, send, cancel } = await streamFixture(t)
  state.gate = Promise.withResolvers()
  const first = Array.from({ length: 8 }, (_, i) => send('p0-' + i))
  await state.ready.promise
  const extra = await send('overflow')
  state.gate.resolve()
  delete state.gate
  assert.equal(extra.status, 'error')
  assert.match(extra.error, /stream limit/)
  assert.equal(state.requests, 8)
  for (const reply of await Promise.all(first)) assert.equal(reply.status, 'TASK_STATE_SUBMITTED')
  for (let n = 1; n <= 3; n++)
    for (let i = 0; i < 8; i++) assert.equal((await send(`p${n}-${i}`, n)).status, 'TASK_STATE_SUBMITTED')
  assert.equal((await send('total-overflow', 4)).status, 'error')
  assert.equal(state.requests, 32)
  await cancel('p0-0')
  await pending.get('p0-0').closed
  assert.equal((await send('bad-request')).status, 'error')
  assert.equal((await send('replacement')).status, 'TASK_STATE_SUBMITTED')
  pending.get('replacement').finish()
  await pending.get('replacement').closed
  await delay(20)
  assert.equal((await send('last', 4)).status, 'TASK_STATE_SUBMITTED')
})
test('secret collisions fail structured task and context IDs without corrupting future sends', async t => {
  let field = 'id',
    last
  const url = await listen(t, async (req, res) => {
    if (req.method === 'GET') return res.end(JSON.stringify({ name: 'Hermes', url }))
    const { id, params } = await json(req)
    last = params.message.contextId
    const task = {
      id: 'work',
      contextId: 'ctx',
      status: { state: 'TASK_STATE_COMPLETED' },
      artifacts: [{ parts: [{ text: 'demo-test-token' }] }],
    }
    if (field) task[field] = 'demo-test-token'
    res.end(JSON.stringify({ jsonrpc: '2.0', id, result: { task } }))
  })
  const call = tools(url)
  for (field of ['id', 'contextId']) {
    const reply = await call('send', { agent: 'hermes', message: 'hi' })
    assert.equal(reply.status, 'error')
    assert.doesNotMatch(JSON.stringify(reply), /demo-|test-token/)
  }
  field = null
  const reply = await call('send', { agent: 'hermes', message: 'again' })
  assert.equal(last, undefined)
  assert.match(reply.reply, /demo-•••/)
})
test('list rejects remote name collisions even with a different configured credential', async t => {
  const url = await listen(t, (_, res) => res.end(JSON.stringify({ name: 'demo-other-canary', url })))
  const store = { agents: [{ ...peer, url }], secret: async () => '', secrets: async () => ['other-canary'] }
  const result = JSON.parse(await createTools(store)[0].execute({}))
  assert.equal(result.status, 'error')
  assert.doesNotMatch(JSON.stringify(result), /demo-|other-canary/)
})
test('validated mode and task state survive redaction, identical prose does not', () => {
  const status = 'TASK_STATE_COMPLETED'
  for (const mode of ['safe', 'full']) {
    const view = redact({ mode, status, reply: `${mode} ${status}` }, [mode, status])
    assert.deepEqual(view, { mode, status, reply: '••• •••' })
  }
  const preview = redact({ capabilities: ['streaming'], skills: ['streaming'] }, ['streaming'])
  assert.deepEqual(preview, { capabilities: ['streaming'], skills: ['•••'] })
  assert.doesNotMatch(JSON.stringify(redact({ mode: 'unexpected-secret' }, ['secret'])), /secret/)
})
test('reject nine conflicting SSE first frames and a malformed context without retaining slots', { timeout: 4000 }, async t => {
  const { state, pending, send } = await streamFixture(t)
  for (let i = 0; i < 9; i++) {
    const result = await send('stream-canary-' + i)
    assert.equal(result.status, 'error')
    assert.doesNotMatch(result.error, /stream limit|stream-canary/i)
    assert.equal(state.requests, i + 1)
  }
  state.fault = 'malformed'
  assert.equal((await send('malformed')).status, 'error')
  await Promise.all([...pending.values()].map(record => record.closed))
  state.fault = ''
  assert.equal((await send('valid')).task_id, 'valid')
  pending.get('valid').finish()
})
test('completed remote task survives a credential outage after POST and still redacts replies', async t => {
  let completed = false
  const url = await listen(t, async (req, res) => {
    if (req.method === 'GET') return res.end(JSON.stringify({ name: 'Hermes', url }))
    const { id } = await json(req)
    completed = true
    const task = {
      id: 'done', contextId: 'thread', status: { state: 'TASK_STATE_COMPLETED' },
      artifacts: [{ parts: [{ text: 'success with peer-canary and other-canary' }] }],
    }
    res.end(JSON.stringify({ jsonrpc: '2.0', id, result: { task } }))
  })
  const store = {
    agents: [{ ...peer, url }],
    secret: async () => 'peer-canary',
    secrets: async () => {
      if (completed) throw Error('temporary failure after completion')
      return ['other-canary']
    },
  }
  const answer = JSON.parse(await createTools(store)[1].execute({ agent: peer.name, message: 'hi' }))
  assert.equal(completed, true)
  assert.equal(answer.status, 'TASK_STATE_COMPLETED')
  assert.equal(answer.task_id, 'done')
  assert.equal(answer.context_id, 'thread')
  assert.match(answer.reply, /success with ••• and •••/)
  assert.doesNotMatch(JSON.stringify(answer), /canary/)
})
