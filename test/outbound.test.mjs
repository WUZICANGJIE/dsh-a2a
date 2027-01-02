import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import { listen, json } from './http.mjs'
import { Settings } from '../src/server/config.js'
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

test('async SSE background drain survives caller admission abort; cancel and disposal close streams', async t => {
  const streams = new Map(),
    finished = new Set()
  const url = await listen(t, async (req, res) => {
    if (req.method === 'GET')
      return res.end(JSON.stringify({ url, name: 'peer', capabilities: { streaming: true } }))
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
    const frame = result => 'data: ' + JSON.stringify({ id, jsonrpc: '2.0', result }) + '\n\n'
    const record = {
      closed: closed.promise,
      isClosed: false,
      finish() {
        if (res.destroyed) return
        finished.add(key)
        res.end(frame({ statusUpdate: { taskId: key, status: { state: 'TASK_STATE_COMPLETED' } } }))
      },
    }
    streams.set(key, record)
    res.on('close', () => {
      record.isClosed = true
      closed.resolve()
    })
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(frame({ task }))
  })
  const life = new AbortController()
  t.after(() => life.abort())
  const defs = createTools({ agents: [{ ...peer, url }], secret: async () => '' }, life.signal)
  const call = async (i, opts, exec) => JSON.parse(await defs[i].execute({ agent: 'hermes', ...opts }, exec))
  for (const key of ['slow', 'stop', 'dispose']) {
    const admission = new AbortController()
    const start = await call(1, { message: key, wait: false, timeout_seconds: 5 }, { signal: admission.signal })
    assert.equal(start.task_id, key)
    assert.equal(start.status, 'TASK_STATE_SUBMITTED')
    if (key === 'slow') {
      admission.abort(new DOMException('deadline', 'TimeoutError'))
      await delay(20)
      assert.equal(streams.get(key).isClosed, false)
      streams.get(key).finish()
      await streams.get(key).closed
      assert.equal((await call(2, { task_id: key })).status, 'TASK_STATE_COMPLETED')
    } else if (key === 'stop') await call(3, { task_id: key })
    else life.abort()
    assert.equal(await Promise.race([streams.get(key).closed.then(() => true), delay(300, false)]), true)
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

test('disabling, deleting or moving a peer mid-flight sends zero requests to the stale address', async t => {
  const dir = await mkdtemp(resolve('.test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  for (const mutation of ['disable', 'delete', 'move']) {
    // Case 1: peer mutated during the second credential read (store.secrets()).
    let staleHits = 0
    const staleUrl = await listen(t, (_, res) => {
      staleHits++
      res.end(JSON.stringify({ name: 'Stale', url: staleUrl }))
    })
    const replacementUrl = await listen(t, (_, res) => {
      res.end(JSON.stringify({ name: 'Moved', url: replacementUrl }))
    })
    const map = new Map()
    const credentials = {
      resolve: async key => ({ value: map.get(key), source: 'file' }),
      set: (k, v) => map.set(k, v),
      unset: k => map.delete(k),
    }
    const store = new Settings({ credentials }, resolve(dir, `secrets-${mutation}`), {})
    await store.update({
      action: 'agent',
      value: { name: 'peer', url: staleUrl },
      token: 'stale-token',
    })
    const entry = store.agents[0]
    const applyMutation = () => {
      if (mutation === 'disable') return store.update({ action: 'agent', value: { ...entry, enabled: false } })
      if (mutation === 'delete') return store.update({ action: 'delete', value: entry })
      return store.update({ action: 'agent', value: { ...entry, url: replacementUrl }, token: 'fresh-token' })
    }
    let resolveCount = 0
    const origResolve = credentials.resolve
    credentials.resolve = async key => {
      resolveCount++
      // Call 1 is store.secret(peer); call 2 is inside store.secrets().
      if (resolveCount === 2) {
        const pending = applyMutation()
        const result = await origResolve(key)
        await pending
        return result
      }
      return origResolve(key)
    }
    const life = new AbortController()
    t.after(() => life.abort())
    const defs = createTools(store, life.signal)
    const reply = JSON.parse(await defs[1].execute({ agent: 'peer', message: 'hi' }, { agent: { id: 'u' } }))
    assert.equal(reply.status, 'error', `${mutation} during secrets() must fail`)
    assert.equal(staleHits, 0, `${mutation} during secrets() must make zero stale requests`)

    // Case 2: peer mutated while queued behind an active turn on the same lane.
    credentials.resolve = origResolve
    let activeHits = 0
    const releaseFirst = Promise.withResolvers()
    const firstStarted = Promise.withResolvers()
    const laneUrl = await listen(t, async (req, res) => {
      activeHits++
      if (req.method === 'GET') return res.end(JSON.stringify({ name: 'Lane', url: laneUrl }))
      const { id, params } = await json(req)
      if (params.message.parts[0].text === 'first') {
        firstStarted.resolve()
        await releaseFirst.promise
      }
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          result: { task: { id: params.message.parts[0].text, contextId: 'same', status: { state: 'TASK_STATE_COMPLETED' }, artifacts: [{ parts: [{ text: 'ok' }] }] } },
        }),
      )
    })
    const queuedStore = new Settings({ credentials }, resolve(dir, `queued-${mutation}`), {})
    await queuedStore.update({
      action: 'agent',
      value: { name: 'peer', url: laneUrl },
      token: 'lane-token',
    })
    const queuedEntry = queuedStore.agents[0]
    const queuedDefs = createTools(queuedStore, life.signal)
    const firstSend = queuedDefs[1].execute(
      { agent: 'peer', message: 'first', context_id: 'same' },
      { agent: { id: 'u' } },
    )
    await firstStarted.promise
    const hitsAfterFirstStarted = activeHits
    const queuedSend = queuedDefs[1].execute(
      { agent: 'peer', message: 'second', context_id: 'same' },
      { agent: { id: 'u' } },
    )
    await delay(10)
    if (mutation === 'disable') await queuedStore.update({ action: 'agent', value: { ...queuedEntry, enabled: false } })
    else if (mutation === 'delete') await queuedStore.update({ action: 'delete', value: queuedEntry })
    else await queuedStore.update({ action: 'agent', value: { ...queuedEntry, url: replacementUrl }, token: 'moved-token' })
    releaseFirst.resolve()
    assert.equal(JSON.parse(await firstSend).status, 'TASK_STATE_COMPLETED')
    const secondReply = JSON.parse(await queuedSend)
    assert.equal(secondReply.status, 'error', `${mutation} while queued must fail`)
    assert.equal(activeHits, hitsAfterFirstStarted, `${mutation} while queued must make zero extra requests`)
  }
})

test('non-array artifact or message parts and non-array artifacts are rejected', async t => {
  let payload
  const url = await listen(t, async (req, res) => {
    if (req.method === 'GET') return res.end(JSON.stringify({ name: 'Peer', url }))
    const { id } = await json(req)
    res.end(JSON.stringify({ jsonrpc: '2.0', id, result: { task: payload } }))
  })
  const call = tools(url)
  for (const malformed of [
    { id: 't1', contextId: 'c1', status: { state: 'TASK_STATE_COMPLETED' }, artifacts: [{ parts: 'not-array' }] },
    { id: 't2', contextId: 'c1', status: { state: 'TASK_STATE_COMPLETED' }, artifacts: [{ parts: {} }] },
    { id: 't3', contextId: 'c1', status: { state: 'TASK_STATE_COMPLETED' }, artifacts: [{ parts: true }] },
    { id: 't4', contextId: 'c1', status: { state: 'TASK_STATE_COMPLETED' }, artifacts: [{ parts: 42 }] },
    { id: 't5', contextId: 'c1', status: { state: 'TASK_STATE_COMPLETED', message: { parts: 'not-array' } } },
    { id: 't6', contextId: 'c1', status: { state: 'TASK_STATE_COMPLETED' }, artifacts: 'not-array' },
    { id: 't7', contextId: 'c1', status: { state: 'TASK_STATE_COMPLETED' }, artifacts: {} },
  ]) {
    payload = malformed
    const reply = await call('send', { agent: 'hermes', message: 'hi' })
    assert.equal(reply.status, 'error', `expected error for ${JSON.stringify(malformed)}`)
  }
})

test('stalled post-queue credential refresh aborts on deadline and releases lane to successor', async t => {
  for (const stallOn of ['secret', 'secrets']) {
    const firstStarted = Promise.withResolvers()
    const releaseFirst = Promise.withResolvers()
    const received = []
    const url = await listen(t, async (req, res) => {
      if (req.method === 'GET') return res.end(JSON.stringify({ name: 'Peer', url }))
      const { id, params } = await json(req)
      const text = params.message.parts[0].text
      received.push(text)
      if (text === 'first') {
        firstStarted.resolve()
        await releaseFirst.promise
      }
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          result: {
            task: {
              id: text,
              contextId: 'shared',
              status: { state: 'TASK_STATE_COMPLETED' },
              artifacts: [{ parts: [{ text: `reply-${text}` }] }],
            },
          },
        }),
      )
    })
    let stallNext = false
    const stalledEntered = Promise.withResolvers()
    const releaseStall = Promise.withResolvers()
    const store = {
      agents: [{ ...peer, url }],
      secret: async () => {
        if (stallNext && stallOn === 'secret') {
          stallNext = false
          stalledEntered.resolve()
          await releaseStall.promise
        }
        return 'tok'
      },
      secrets: async () => {
        if (stallNext && stallOn === 'secrets') {
          stallNext = false
          stalledEntered.resolve()
          await releaseStall.promise
        }
        return ['tok']
      },
    }
    const life = new AbortController()
    t.after(() => {
      releaseStall.resolve()
      life.abort()
    })
    const defs = createTools(store, life.signal)
    const send = (message, exec) =>
      defs[1].execute({ agent: 'hermes', message, context_id: 'shared', timeout_seconds: 5 }, { agent: { id: 'u' }, ...exec }).then(JSON.parse)

    const first = send('first')
    await firstStarted.promise
    const secondDeadline = new AbortController()
    const second = send('second', { signal: secondDeadline.signal })
    const third = send('third')
    // Let second and third complete their initial credential reads and queue on the lane.
    await delay(15)
    stallNext = true
    releaseFirst.resolve()
    assert.equal((await first).status, 'TASK_STATE_COMPLETED')
    await stalledEntered.promise
    secondDeadline.abort(new DOMException('deadline', 'TimeoutError'))
    const secondReply = await second
    assert.equal(secondReply.status, 'timeout', `${stallOn}: stalled refresh must honor deadline`)
    assert.equal(secondReply.remote_status, 'not_sent')
    assert.equal(secondReply.retry_safe, true)
    const thirdReply = await third
    assert.equal(thirdReply.status, 'TASK_STATE_COMPLETED', `${stallOn}: successor must not be stalled`)
    assert.match(thirdReply.reply, /reply-third/)
    assert.deepEqual(received, ['first', 'third'])
    releaseStall.resolve()
  }
})

test('peer deletion or change stops redirect GET, 404 fallback GET and GetTask polling without sending retired bearer', async t => {
  const dir = await mkdtemp(resolve('.test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const replacementUrl = await listen(t, (_, res) => res.end(JSON.stringify({ name: 'New', url: replacementUrl })))

  // 1 & 2: Redirect GET and 404 fallback GET after peer deleted/disabled/moved during first GET.
  for (const kind of ['redirect', 'fallback404']) {
    for (const mutation of ['delete', 'disable', 'move']) {
      let followUpHits = 0
      let rpcHits = 0
      const map = new Map()
      const credentials = {
        resolve: async k => ({ value: map.get(k), source: 'file' }),
        set: (k, v) => map.set(k, v),
        unset: k => map.delete(k),
      }
      let onFirstCard
      const url = await listen(t, async (req, res) => {
        if (req.url === '/.well-known/agent-card.json') {
          await onFirstCard()
          if (kind === 'redirect') return res.writeHead(302, { location: '/card' }).end()
          return res.writeHead(404).end()
        }
        if (req.url === '/card' || req.url === '/.well-known/agent.json') {
          followUpHits++
          return res.end(JSON.stringify({ name: 'Stale', url }))
        }
        rpcHits++
        res.end('{}')
      })
      const store = new Settings({ credentials }, resolve(dir, `${kind}-${mutation}`), {})
      await store.update({ action: 'agent', value: { name: 'peer', url }, token: 'retired-bearer' })
      const entry = store.agents[0]
      onFirstCard = () => {
        if (mutation === 'delete') return store.update({ action: 'delete', value: entry })
        if (mutation === 'disable') return store.update({ action: 'agent', value: { ...entry, enabled: false } })
        return store.update({ action: 'agent', value: { ...entry, url: replacementUrl }, token: 'fresh-bearer' })
      }
      const life = new AbortController()
      t.after(() => life.abort())
      const defs = createTools(store, life.signal)
      const reply = JSON.parse(await defs[1].execute({ agent: 'peer', message: 'hi' }, { agent: { id: 'u' } }))
      assert.equal(reply.status, 'error', `${kind}/${mutation} must fail`)
      assert.equal(followUpHits, 0, `${kind}/${mutation} must not send follow-up GET with retired bearer`)
      assert.equal(rpcHits, 0, `${kind}/${mutation} must not send RPC POST`)
    }
  }

  // 3: GetTask polling (sync wait and async + queued successor) stops immediately and releases lane.
  for (const mode of ['sync', 'async-queued']) {
    for (const mutation of ['delete', 'disable', 'move']) {
      let getTaskHits = 0
      const sendReturned = Promise.withResolvers()
      const map = new Map()
      const credentials = {
        resolve: async k => ({ value: map.get(k), source: 'file' }),
        set: (k, v) => map.set(k, v),
        unset: k => map.delete(k),
      }
      const url = await listen(t, async (req, res) => {
        if (req.method === 'GET') return res.end(JSON.stringify({ name: 'PollingPeer', url }))
        const { id, method, params } = await json(req)
        if (method === 'SendMessage') {
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id,
              result: {
                task: {
                  id: 'job-' + params.message.parts[0].text,
                  contextId: 'poll-ctx',
                  status: { state: 'TASK_STATE_WORKING' },
                },
              },
            }),
          )
          sendReturned.resolve()
          return
        }
        getTaskHits++
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id,
            result: { id: params.id, contextId: 'poll-ctx', status: { state: 'TASK_STATE_WORKING' } },
          }),
        )
      })
      const store = new Settings({ credentials }, resolve(dir, `poll-${mode}-${mutation}`), {})
      await store.update({ action: 'agent', value: { name: 'peer', url }, token: 'retired-bearer' })
      const entry = store.agents[0]
      const life = new AbortController()
      t.after(() => life.abort())
      const defs = createTools(store, life.signal)
      const execSend = (message, wait, timeout_seconds = 5) =>
        defs[1]
          .execute({ agent: 'peer', message, context_id: 'poll-ctx', wait, timeout_seconds }, { agent: { id: 'u' } })
          .then(JSON.parse)

      const first = execSend('one', mode === 'sync')
      await sendReturned.promise
      let queued
      if (mode === 'async-queued') {
        assert.equal((await first).status, 'TASK_STATE_WORKING')
        // Ensure queued has completed its initial credential load and is actively
        // suspended on turn.ready.promise BEFORE mutating the peer.
        let queuedReads = 0
        const queuedLoaded = Promise.withResolvers()
        const baseResolve = credentials.resolve
        credentials.resolve = async key => {
          const value = await baseResolve(key)
          if (++queuedReads === 3) queuedLoaded.resolve()
          return value
        }
        queued = execSend('two', true, 1)
        await queuedLoaded.promise
        credentials.resolve = baseResolve
        await delay(20)
      }
      if (mutation === 'delete') await store.update({ action: 'delete', value: entry })
      else if (mutation === 'disable') await store.update({ action: 'agent', value: { ...entry, enabled: false } })
      else await store.update({ action: 'agent', value: { ...entry, url: replacementUrl }, token: 'fresh-bearer' })

      const outcome = await (mode === 'sync' ? first : queued)
      assert.equal(outcome.status, 'error', `${mode}/${mutation} must abort stale polling and release lane`)
      assert.equal(getTaskHits, 0, `${mode}/${mutation} must not send GetTask with retired bearer`)
    }
  }

  // 4: In-place backend token refresh sends the new bearer on redirect GET, 404 fallback GET, and GetTask poll.
  for (const kind of ['redirect', 'fallback404']) {
    let currentToken = 'initial-bearer'
    const authHeaders = []
    const url = await listen(t, async (req, res) => {
      authHeaders.push([req.method, req.url, req.headers.authorization])
      if (req.url === '/.well-known/agent-card.json') {
        currentToken = 'rotated-bearer'
        if (kind === 'redirect') return res.writeHead(302, { location: '/card' }).end()
        return res.writeHead(404).end()
      }
      if (req.url === '/card' || req.url === '/.well-known/agent.json') {
        return res.end(JSON.stringify({ name: 'RotatingPeer', url }))
      }
      const { id, method } = await json(req)
      if (method === 'SendMessage') {
        currentToken = 'poll-bearer'
        return res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id,
            result: { task: { id: 'rot', contextId: 'rot-ctx', status: { state: 'TASK_STATE_WORKING' } } },
          }),
        )
      }
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          result: {
            id: 'rot',
            contextId: 'rot-ctx',
            status: { state: 'TASK_STATE_COMPLETED' },
            artifacts: [{ parts: [{ text: 'done with initial-bearer rotated-bearer poll-bearer' }] }],
          },
        }),
      )
    })
    const life = new AbortController()
    t.after(() => life.abort())
    const store = {
      agents: [{ ...peer, url }],
      secret: async () => currentToken,
      secrets: async () => [currentToken],
    }
    const defs = createTools(store, life.signal)
    const reply = JSON.parse(await defs[1].execute({ agent: 'hermes', message: 'hi' }, { agent: { id: 'u' } }))
    assert.equal(reply.status, 'TASK_STATE_COMPLETED')
    assert.doesNotMatch(reply.reply, /initial-bearer|rotated-bearer|poll-bearer/)
    assert.equal(authHeaders[0][2], 'Bearer initial-bearer')
    assert.equal(authHeaders[1][2], 'Bearer rotated-bearer', `${kind} follow-up GET must use fresh bearer`)
    assert.equal(authHeaders[2][2], 'Bearer rotated-bearer', `${kind} SendMessage must use fresh bearer`)
    assert.equal(authHeaders[3][2], 'Bearer poll-bearer', `${kind} GetTask poll must use fresh bearer`)
  }
})

test('transient secrets() failure after SSE EOF rotation still rebuilds patterns and redacts completion notice', async t => {
  let token = 'initial-eof-tok'
  let other = 'initial-other-tok'
  let failSecretsOnce = false
  let streamRes
  const streamOpened = Promise.withResolvers()
  const url = await listen(t, async (req, res) => {
    if (req.method === 'GET')
      return res.end(JSON.stringify({ name: 'StreamPeer', url, capabilities: { streaming: true } }))
    const { id, method } = await json(req)
    if (method === 'SendStreamingMessage') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(
        `data: ${JSON.stringify({
          id,
          jsonrpc: '2.0',
          result: { task: { id: 'eof-job', contextId: 'eof-ctx', status: { state: 'TASK_STATE_WORKING' } } },
        })}\n\n`,
      )
      streamRes = res
      streamOpened.resolve()
      return
    }
    res.end(
      JSON.stringify({
        id,
        jsonrpc: '2.0',
        result: {
          id: 'eof-job',
          contextId: 'eof-ctx',
          status: { state: 'TASK_STATE_COMPLETED' },
          artifacts: [{ parts: [{ text: `leaked ${token} and ${other} and initial-eof-tok` }] }],
        },
      }),
    )
  })
  const life = new AbortController()
  t.after(() => life.abort())
  const notices = []
  const owner = { id: 'owner-eof', status: 'idle', followup: msg => notices.push(msg) }
  const store = {
    agents: [{ ...peer, url }],
    secret: async () => token,
    secrets: async () => {
      if (failSecretsOnce) {
        failSecretsOnce = false
        throw Error('transient secrets failure')
      }
      return [token, other]
    },
  }
  const defs = createTools(store, life.signal, { agents: new Map([[owner.id, owner]]) })
  const started = JSON.parse(
    await defs[1].execute({ agent: 'hermes', message: 'go', wait: false }, { agent: owner }),
  )
  assert.equal(started.status, 'TASK_STATE_WORKING')
  await streamOpened.promise
  token = 'rotated-eof-tok'
  other = 'rotated-other-tok'
  failSecretsOnce = true
  streamRes.end()
  for (let i = 0; i < 200 && !notices.length; i++) await delay(15)
  assert.equal(notices.length, 1)
  const text = notices[0].content[0].text
  assert.doesNotMatch(text, /initial-eof-tok|rotated-eof-tok|rotated-other-tok/)
  assert.match(text, /leaked ••• and ••• and •••/)
})

test('in-place rotation observed during aggregate secrets() never sends retired bearer on initial or follow-up requests', async t => {
  for (const kind of ['redirect', 'fallback404']) {
    let token = 'tok-0'
    let rotateInSecrets = 'tok-1'
    const authHeaders = []
    const url = await listen(t, async (req, res) => {
      authHeaders.push([req.method, req.url, req.headers.authorization])
      if (req.url === '/.well-known/agent-card.json') {
        token = 'tok-2'
        rotateInSecrets = 'tok-3'
        if (kind === 'redirect') return res.writeHead(302, { location: '/card' }).end()
        return res.writeHead(404).end()
      }
      if (req.url === '/card' || req.url === '/.well-known/agent.json') {
        token = 'tok-4'
        rotateInSecrets = 'tok-5'
        return res.end(JSON.stringify({ name: 'Peer', url }))
      }
      const { id, method } = await json(req)
      if (method === 'SendMessage') {
        token = 'tok-6'
        rotateInSecrets = 'tok-7'
        return res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id,
            result: { task: { id: 'j', contextId: 'c', status: { state: 'TASK_STATE_WORKING' } } },
          }),
        )
      }
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          result: {
            id: 'j',
            contextId: 'c',
            status: { state: 'TASK_STATE_COMPLETED' },
            artifacts: [{ parts: [{ text: 'tok-0 tok-1 tok-2 tok-3 tok-4 tok-5 tok-6 tok-7' }] }],
          },
        }),
      )
    })
    const life = new AbortController()
    t.after(() => life.abort())
    const store = {
      agents: [{ ...peer, url }],
      secret: async () => token,
      secrets: async () => {
        if (rotateInSecrets) {
          token = rotateInSecrets
          rotateInSecrets = null
        }
        return [token]
      },
    }
    const defs = createTools(store, life.signal)
    const reply = JSON.parse(await defs[1].execute({ agent: 'hermes', message: 'hi' }, { agent: { id: 'u' } }))
    assert.equal(reply.status, 'TASK_STATE_COMPLETED')
    assert.equal(authHeaders[0][2], 'Bearer tok-1', `${kind}: initial GET must not send tok-0`)
    assert.equal(authHeaders[1][2], 'Bearer tok-3', `${kind}: follow-up GET must not send tok-2`)
    assert.equal(authHeaders[2][2], 'Bearer tok-5', `${kind}: SendMessage must not send tok-4`)
    assert.equal(authHeaders[3][2], 'Bearer tok-7', `${kind}: GetTask must not send tok-6`)
    assert.doesNotMatch(reply.reply, /tok-[1-7]/)
  }
})

test('transient credential error during synchronous polling retains accepted task and lane without dispatching successor', async t => {
  const dir = await mkdtemp(resolve('.test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const activeContexts = new Set()
  const overlaps = []
  let pollAttempts = 0
  let completeFirst = false
  const firstAccepted = Promise.withResolvers()
  const url = await listen(t, async (req, res) => {
    if (req.method === 'GET') return res.end(JSON.stringify({ name: 'SyncPoll', url }))
    const { id, method, params } = await json(req)
    if (method === 'SendMessage') {
      const text = params.message.parts[0].text
      if (activeContexts.has('sync-ctx')) overlaps.push(text)
      activeContexts.add('sync-ctx')
      if (text === 'first') {
        firstAccepted.resolve()
        return res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id,
            result: { task: { id: 'job-first', contextId: 'sync-ctx', status: { state: 'TASK_STATE_WORKING' } } },
          }),
        )
      }
      activeContexts.delete('sync-ctx')
      return res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          result: {
            task: {
              id: 'job-' + text,
              contextId: 'sync-ctx',
              status: { state: 'TASK_STATE_COMPLETED' },
              artifacts: [{ parts: [{ text: `reply-${text}` }] }],
            },
          },
        }),
      )
    }
    pollAttempts++
    if (completeFirst) activeContexts.delete('sync-ctx')
    res.end(
      JSON.stringify({
        jsonrpc: '2.0',
        id,
        result: {
          id: params.id,
          contextId: 'sync-ctx',
          status: { state: completeFirst ? 'TASK_STATE_COMPLETED' : 'TASK_STATE_WORKING' },
          ...(completeFirst && { artifacts: [{ parts: [{ text: 'reply-first' }] }] }),
        },
      }),
    )
  })
  const map = new Map()
  let failResolves = 0
  const credentials = {
    resolve: async key => {
      if (failResolves > 0) {
        failResolves--
        throw Error('temporary credential backend outage')
      }
      return { value: map.get(key), source: 'file' }
    },
    set: (k, v) => map.set(k, v),
    unset: k => map.delete(k),
  }
  const store = new Settings({ credentials }, dir, {})
  await store.update({ action: 'agent', value: { name: 'peer', url }, token: 'sync-tok' })
  const life = new AbortController()
  t.after(() => life.abort())
  const defs = createTools(store, life.signal)
  const send = (message, extra = {}) =>
    defs[1].execute({ agent: 'peer', message, context_id: 'sync-ctx', ...extra }, { agent: { id: 'u' } }).then(JSON.parse)

  const first = send('first', { timeout_seconds: 5 })
  await firstAccepted.promise
  const second = send('second', { timeout_seconds: 5 })
  // Wait for second's initial credential check to finish before injecting the poll outage.
  await delay(20)
  failResolves = 1
  await delay(300)
  // First poll hit transient credentials error; task must stay active and second must not overlap.
  assert.equal(overlaps.length, 0)
  assert.equal(pollAttempts, 0)
  completeFirst = true
  const firstReply = await first
  assert.equal(firstReply.status, 'TASK_STATE_COMPLETED')
  assert.equal(firstReply.task_id, 'job-first')
  assert.match(firstReply.reply, /reply-first/)
  const secondReply = await second
  assert.equal(secondReply.status, 'TASK_STATE_COMPLETED')
  assert.match(secondReply.reply, /reply-second/)
  assert.deepEqual(overlaps, [])
})

test('early abort in send, task and cancel never echoes unchecked context_id or task_id colliding with credentials', async t => {
  const store = {
    agents: [{ ...peer, url: 'http://127.0.0.1:9' }],
    secret: async () => 'peer-canary',
    secrets: async () => ['other-canary'],
  }
  const life = new AbortController()
  t.after(() => life.abort())
  const defs = createTools(store, life.signal)
  for (const secret of ['peer-canary', 'other-canary']) {
    // 1. Already-aborted signal suppresses unvalidated IDs immediately.
    const abortedSend = JSON.parse(
      await defs[1].execute({ agent: 'hermes', message: 'hi', context_id: secret }, { signal: AbortSignal.abort() }),
    )
    assert.equal(abortedSend.status, 'aborted')
    assert.equal(abortedSend.context_id, null)
    assert.equal(abortedSend.task_id, null)
    assert.doesNotMatch(JSON.stringify(abortedSend), new RegExp(secret))

    for (const toolIndex of [2, 3]) {
      const abortedQuery = JSON.parse(
        await defs[toolIndex].execute({ agent: 'hermes', task_id: secret }, { signal: AbortSignal.abort() }),
      )
      assert.equal(abortedQuery.status, 'aborted')
      assert.equal(abortedQuery.task_id, null)
      assert.equal(abortedQuery.context_id, null)
      assert.doesNotMatch(JSON.stringify(abortedQuery), new RegExp(secret))
    }

    // 2. Synchronous abort after invocation runs redaction/validation and rejects secret collisions.
    const ac = new AbortController()
    const pendingSend = defs[1].execute({ agent: 'hermes', message: 'hi', context_id: secret }, { signal: ac.signal })
    ac.abort()
    const syncSend = JSON.parse(await pendingSend)
    assert.equal(syncSend.status, 'error')
    assert.equal(syncSend.context_id, null)
    assert.doesNotMatch(JSON.stringify(syncSend), new RegExp(secret))
  }

  // 3. Stalled initial credential lookup timing out suppresses unchecked IDs too.
  const releaseStall = Promise.withResolvers()
  t.after(() => releaseStall.resolve())
  const stalledStore = {
    agents: [{ ...peer, url: 'http://127.0.0.1:9' }],
    secret: async () => {
      await releaseStall.promise
      return 'peer-canary'
    },
    secrets: async () => ['other-canary'],
  }
  const stalledDefs = createTools(stalledStore, life.signal)
  const timedOut = JSON.parse(
    await stalledDefs[1].execute(
      { agent: 'hermes', message: 'hi', context_id: 'peer-canary', timeout_seconds: 1 },
      {},
    ),
  )
  assert.equal(timedOut.status, 'timeout')
  assert.equal(timedOut.context_id, null)
  assert.equal(timedOut.task_id, null)
  assert.doesNotMatch(JSON.stringify(timedOut), /peer-canary/)
  releaseStall.resolve()
})

test('aggregate secrets() commits intermediate rotated bearer before a failing peer read so completion notice stays redacted', async t => {
  let step = 0
  let streamRes
  const streamOpened = Promise.withResolvers()
  const url = await listen(t, async (req, res) => {
    if (req.method === 'GET')
      return res.end(JSON.stringify({ name: 'MidRotPeer', url, capabilities: { streaming: true } }))
    const { id, method } = await json(req)
    if (method === 'SendStreamingMessage') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(
        `data: ${JSON.stringify({
          id,
          jsonrpc: '2.0',
          result: { task: { id: 'mid-job', contextId: 'mid-ctx', status: { state: 'TASK_STATE_WORKING' } } },
        })}\n\n`,
      )
      streamRes = res
      streamOpened.resolve()
      return
    }
    res.end(
      JSON.stringify({
        id,
        jsonrpc: '2.0',
        result: {
          id: 'mid-job',
          contextId: 'mid-ctx',
          status: { state: 'TASK_STATE_COMPLETED' },
          artifacts: [
            {
              parts: [
                {
                  text: 'leak tok-init tok-trigger tok-mid-1 other-mid-1 tok-mid-2 other-mid-2 tok-final other-final',
                },
              ],
            },
          ],
        },
      }),
    )
  })
  const life = new AbortController()
  t.after(() => life.abort())
  const notices = []
  const owner = { id: 'owner-mid', status: 'idle', followup: msg => notices.push(msg) }
  const store = {
    agents: [{ ...peer, url }],
    secret: async () => {
      if (step === 0) return 'tok-init'
      if (step === 1) {
        step = 2
        return 'tok-trigger'
      }
      if (step === 2) {
        step = 3
        throw Error('transient peer read failure after first aggregate read')
      }
      if (step === 3) {
        step = 4
        throw Error('transient peer read failure after dirty aggregate read')
      }
      return 'tok-final'
    },
    secrets: async () => {
      if (step === 0) return ['tok-init']
      if (step === 2) return ['tok-mid-1', 'other-mid-1']
      if (step === 3) return ['tok-mid-2', 'other-mid-2']
      return ['tok-final', 'other-final']
    },
  }
  const defs = createTools(store, life.signal, { agents: new Map([[owner.id, owner]]) })
  const started = JSON.parse(
    await defs[1].execute({ agent: 'hermes', message: 'go', wait: false }, { agent: owner }),
  )
  assert.equal(started.status, 'TASK_STATE_WORKING')
  await streamOpened.promise
  step = 1
  streamRes.end()
  for (let i = 0; i < 300 && !notices.length; i++) await delay(15)
  assert.equal(notices.length, 1)
  const text = notices[0].content[0].text
  assert.doesNotMatch(
    text,
    /tok-init|tok-trigger|tok-mid-1|other-mid-1|tok-mid-2|other-mid-2|tok-final|other-final/,
  )
  assert.match(text, /leak ••• ••• ••• ••• ••• ••• ••• •••/)
})

test('stalled initial secrets() or secret() aborts on caller cancellation and releases lane to queued successor', async t => {
  for (const stallOn of ['secrets', 'secret']) {
    const received = []
    const url = await listen(t, async (req, res) => {
      if (req.method === 'GET') return res.end(JSON.stringify({ name: 'InitStall', url }))
      const { id, params } = await json(req)
      const text = params.message.parts[0].text
      received.push(text)
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          result: {
            task: {
              id: text,
              contextId: 'init-stall',
              status: { state: 'TASK_STATE_COMPLETED' },
              artifacts: [{ parts: [{ text: `reply-${text}` }] }],
            },
          },
        }),
      )
    })
    let stallFirst = true
    const stalledEntered = Promise.withResolvers()
    const releaseStall = Promise.withResolvers()
    const store = {
      agents: [{ ...peer, url }],
      secrets: async () => {
        if (stallOn === 'secrets' && stallFirst) {
          stallFirst = false
          stalledEntered.resolve()
          await releaseStall.promise
        }
        return ['tok-ok']
      },
      secret: async () => {
        if (stallOn === 'secret' && stallFirst) {
          stallFirst = false
          stalledEntered.resolve()
          await releaseStall.promise
        }
        return 'tok-ok'
      },
    }
    const life = new AbortController()
    t.after(() => {
      releaseStall.resolve()
      life.abort()
    })
    const defs = createTools(store, life.signal)
    const firstAbort = new AbortController()
    const first = defs[1]
      .execute(
        { agent: 'hermes', message: 'first', context_id: 'init-stall', timeout_seconds: 5 },
        { agent: { id: 'u' }, signal: firstAbort.signal },
      )
      .then(JSON.parse)
    await stalledEntered.promise
    const second = defs[1]
      .execute(
        { agent: 'hermes', message: 'second', context_id: 'init-stall', timeout_seconds: 1 },
        { agent: { id: 'u' } },
      )
      .then(JSON.parse)
    await delay(15)
    firstAbort.abort()
    const firstReply = await first
    assert.equal(firstReply.status, 'aborted', `${stallOn}: stalled initial read must honor caller abort`)
    assert.equal(firstReply.context_id, null, `${stallOn}: unchecked context_id must be suppressed`)
    assert.equal(firstReply.remote_status, 'not_sent')
    assert.equal(firstReply.retry_safe, true)
    const secondReply = await second
    assert.equal(secondReply.status, 'TASK_STATE_COMPLETED', `${stallOn}: queued successor must dispatch cleanly`)
    assert.match(secondReply.reply, /reply-second/)
    assert.deepEqual(received, ['second'])
    releaseStall.resolve()
  }
})
