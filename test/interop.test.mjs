import test from 'node:test'
import fs from 'node:fs'
import { dirname } from 'node:path'
import assert from 'node:assert/strict'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { listen } from './http.mjs'
import { host } from './host.mjs'
import { apply } from '../index.js'

async function fixture(t) {
  const dir = await mkdtemp(process.cwd() + '/.fixture-')
  const orig = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  const ctx = host(),
    routes = new Map(),
    tools = new Map(),
    cleanup = [],
    credentials = new Map()
  const auth = new Map()
  const base = await listen(t, (req, res) => {
    const route = routes.get(req.url)
    if (!route) return res.writeHead(404).end()
    return route(req, res, ctx.admitted)
  })
  Object.assign(ctx, {
    effect(fn) {
      cleanup.push(fn())
    },
    inject(keys, fn) {
      fn(ctx)
    },
    get(key) {
      return ctx[key]
    },
    webServer: {
      getOrigin: () => base,
      register({ path, handler, auth: policy }) {
        auth.set(path, policy)
        if (routes.has(path)) throw Error('duplicate')
        routes.set(path, handler)
        return () => routes.delete(path)
      },
    },
    tools: {
      register(def) {
        tools.set(def.name, def)
        return () => tools.delete(def.name)
      },
    },
    credentials: {
      resolve: k => ({ value: credentials.get(k), source: 'file' }),
      set: (k, v) => credentials.set(k, v),
      unset: k => credentials.delete(k),
    },
    connection: {
      admit: req => (req.headers['x-block'] ? { rejection: 403 } : { peer: { principal: { kind: 'owner' } } }),
    },
  })
  apply(ctx)
  if (orig === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = orig
  const dispose = async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn()
  }
  t.after(async () => {
    await dispose()
    await rm(dir, { recursive: true, force: true })
  })
  const post = (url, data, headers) =>
    fetch(base + url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(data),
    })
  const admin = (action = 'get', value = {}, extra = {}, headers = {}) =>
    post('/dsh-a2a/api', { action, value, ...extra }, { origin: base, ...headers })
  const enable = async () => {
    const res = await admin(
      'server',
      { enabled: true, name: 'Test agent', skills: ['Review'] },
      { token: 'inbound-test-key' },
    )
    assert.equal(res.status, 200)
    return res.json()
  }
  const rpc = (method, params = {}, headers = {}) =>
    post(
      '/a2a',
      { jsonrpc: '2.0', id: 42, method, params },
      { 'A2A-Version': '1.0', authorization: 'Bearer inbound-test-key', ...headers },
    )
  return {
    base,
    ctx,
    auth,
    routes,
    tools,
    dispose,
    admin,
    enable,
    rpc,
    credentials,
    file: dir + '/profiles/web/dsh-a2a.json',
  }
}
const message = {
  messageId: 'm',
  role: 'ROLE_USER',
  contextId: 'ctx-1',
  parts: [{ text: 'hello', mediaType: 'text/plain' }],
}
const card = '/.well-known/agent-card.json'

test('web admission requires owner for management; A2A authenticates independently', async t => {
  const { ctx, admin, enable, auth } = await fixture(t)
  ctx.admitted = { principal: { kind: 'api' } }
  assert.equal((await admin()).status, 403)
  ctx.admitted = undefined
  ctx.connection.admit = () => ({ rejection: 401 })
  assert.equal((await admin()).status, 401)
  ctx.admitted = { principal: { kind: 'owner' } }
  await enable()
  assert.equal(auth.get('/dsh-a2a/api'), 'required')
  for (const path of [card, '/.well-known/agent.json', '/a2a']) assert.equal(auth.get(path), 'anonymous')
})

test('bundle lifecycle: gated management, default off, credential required, collision rollback, teardown', async t => {
  const { ctx, base, admin, enable, routes, tools, dispose } = await fixture(t)
  assert.equal(tools.size, 4)
  assert.equal(routes.size, 1)
  assert.equal((await fetch(base + card)).status, 404)
  assert.equal((await admin('get', {}, {}, { 'x-block': 'yes' })).status, 403)
  ctx.connection.admit = () => ({ peer: { principal: { kind: 'api' } } })
  assert.equal((await admin()).status, 403)
  delete ctx.connection
  assert.equal((await admin('get', {}, {}, { origin: 'https://evil.invalid' })).status, 403)
  assert.equal((await admin()).status, 200)
  const fail = await admin('server', { enabled: true })
  assert.equal(fail.status, 400)
  assert.match(await fail.text(), /token/i)
  routes.set('/a2a', () => {})
  assert.notEqual((await admin('server', { enabled: true }, { token: 'collision' })).status, 200)
  assert.equal(routes.size, 2)
  assert.ok(routes.delete('/a2a'))
  const settings = await enable()
  assert.ok(settings.server.hasToken)
  assert.doesNotMatch(JSON.stringify(settings), /inbound-test-key/)
  assert.ok((await stat(settings.server.workspace)).isDirectory())
  assert.equal(routes.size, 4)
  await admin('server', { enabled: false })
  assert.equal(routes.size, 1)
  await dispose()
  assert.equal(routes.size, 0)
  assert.equal(tools.size, 0)
})

test('cold start retries on late credentials without a save and still supports env-only profiles', async t => {
  const { ctx, admin, enable, rpc, dispose, file, routes } = await fixture(t)
  const { server } = await enable()
  await dispose()

  // Reload the saved profile with Web ready before the credential provider.
  ctx.profileContext = { dir: dirname(file) }
  const backend = ctx.credentials
  delete ctx.credentials
  const listeners = new Set()
  ctx.inject = ([key], ready) => {
    if (key === 'webServer') return ready(ctx)
    assert.equal(key, 'credentials')
    listeners.add(ready)
    return { dispose: () => listeners.delete(ready) }
  }
  apply(ctx)
  const view = async () => (await admin()).json()
  const offline = await view()
  assert.equal(offline.server.enabled, true)
  assert.equal(offline.online, false)
  assert.equal(offline.startupError, 'required')
  assert.equal((await rpc('ListTasks')).status, 404)

  ctx.credentials = backend
  const notify = () => listeners.forEach(ready => ready(ctx))
  notify()
  const online = await view()
  assert.equal(online.server.hasToken, true)
  assert.equal(online.online, true)
  assert.equal(online.startupError, null)
  const { result } = await (await rpc('SendMessage', { message })).json()
  assert.equal(result.task.status.state, 'TASK_STATE_COMPLETED')
  notify()
  await view()
  assert.equal((await (await rpc('GetTask', { id: result.task.id })).json()).result.id, result.task.id)
  await dispose()
  assert.equal(listeners.size, 0)
  assert.equal(routes.size, 0)

  delete ctx.credentials
  process.env[server.tokenRef] = 'env-only-key'
  try {
    apply(ctx)
    const env = await view()
    assert.equal(env.online, true)
    assert.equal(env.startupError, null)
    assert.equal((await rpc('ListTasks', {}, { authorization: 'Bearer env-only-key' })).status, 200)
    await dispose()
    assert.equal(listeners.size, 0)
    assert.equal(routes.size, 0)
  } finally {
    delete process.env[server.tokenRef]
  }
})

test('Hermes client shape → DSH → artifact; plugin tools round trip via real HTTP', async t => {
  const { ctx, base, rpc, admin, enable, tools } = await fixture(t)
  await enable()
  for (const path of [card, '/.well-known/agent.json']) {
    const c = await (await fetch(base + path)).json()
    assert.equal(c.url, base + '/a2a')
    assert.equal(c.supportedInterfaces[0].protocolBinding, 'JSONRPC')
    assert.equal(c.skills[0].name, 'Review')
    assert.equal(c.capabilities.streaming, true)
  }
  for (const method of ['SendMessage', 'SendStreamingMessage', 'SubscribeToTask']) {
    assert.equal((await rpc(method, { message }, { authorization: 'Bearer wrong' })).status, 401)
  }
  assert.equal(ctx.sends.length, 0)
  const answer = await (await rpc('SendMessage', { message })).json()
  assert.equal(answer.id, 42)
  assert.equal(answer.jsonrpc, '2.0')
  const { task } = answer.result
  assert.equal(task.contextId, 'ctx-1')
  assert.equal(task.status.message.role, 'ROLE_AGENT')
  assert.deepEqual(task.artifacts[0].parts, [{ text: 'DSH reply' }])
  assert.equal(task.status.state, 'TASK_STATE_COMPLETED')
  assert.deepEqual((await (await rpc('GetTask', { id: task.id })).json()).result, task)
  const list = (await (await rpc('ListTasks', { contextId: 'ctx-1' })).json()).result
  assert.equal(list.totalSize, 1)
  assert.equal(list.tasks[0].artifacts, undefined)
  assert.equal((await (await rpc('CancelTask', { id: task.id })).json()).error.code, -32002)
  assert.equal((await (await rpc('GetTask', { id: 'missing' })).json()).error.code, -32001)
  const saved = await (
    await admin('agent', { name: 'local', url: base }, { token: 'inbound-test-key' })
  ).json()
  const preview = await (await admin('test', saved.agents[0])).json()
  assert.equal(preview.online, true)
  const reply = JSON.parse(
    await tools
      .get('a2a_send')
      .execute({ agent: 'local', message: 'hello', context_id: 'ctx-1' }, { agent: { id: 'local' } }),
  )
  assert.match(reply.reply, /DSH reply/)
  assert.equal(ctx.created.length, 1)
  assert.ok((await (await admin()).json()).lastInbound)
})

test('SSE envelope order, subscribe, async return and real cancel', async t => {
  const { ctx, enable, rpc } = await fixture(t)
  await enable()
  const stream = await rpc('SendStreamingMessage', { message })
  assert.match(stream.headers.get('content-type'), /text\/event-stream/)
  const events = (await stream.text())
    .split('\n')
    .filter(l => l.startsWith('data:'))
    .map(l => JSON.parse(l.slice(5)))
  assert.ok(events.every(e => e.id === 42 && e.jsonrpc === '2.0'))
  assert.deepEqual(
    events.map(e => Object.keys(e.result)[0]),
    ['task', 'statusUpdate', 'artifactUpdate', 'statusUpdate'],
  )
  ctx.hold = true
  const {
    result: { task },
  } = await (await rpc('SendMessage', { message, configuration: { returnImmediately: true } })).json()
  assert.equal(task.status.state, 'TASK_STATE_SUBMITTED')
  const sub = await rpc('SubscribeToTask', { id: task.id })
  const canceled = await (await rpc('CancelTask', { id: task.id })).json()
  assert.equal(canceled.result.status.state, 'TASK_STATE_CANCELED')
  assert.match(await sub.text(), /TASK_STATE_CANCELED/)
  assert.equal(ctx.canceled, 1)
})
test('untrusted inputs fail without agent admission; clarification, queued cancel and disable', async t => {
  const { ctx, admin, enable, rpc } = await fixture(t)
  await enable()
  for (const [method, params, code] of [
    ['message/send', { message }, -32601],
    ['SendMessage', { message: { ...message, role: 'ROLE_AGENT' } }, -32602],
    ['SendMessage', { message: { ...message, parts: [{ file: { url: 'file:///wrong' } }] } }, -32602],
    ['ListTasks', { pageSize: -1 }, -32602],
  ]) {
    assert.equal((await (await rpc(method, params)).json()).error.code, code)
  }
  assert.equal(
    (await (await rpc('SendMessage', { message }, { 'A2A-Version': '0.3' })).json()).error.code,
    -32009,
  )
  assert.equal(ctx.sends.length, 0)
  ctx.answer = '[INPUT_REQUIRED] More details?'
  const ask = (await (await rpc('SendMessage', { message })).json()).result.task
  assert.equal(ask.status.state, 'TASK_STATE_INPUT_REQUIRED')
  assert.equal(ask.status.message.parts[0].text, 'More details?')
  ctx.hold = true
  const start = async () =>
    (await (await rpc('SendMessage', { message, configuration: { returnImmediately: true } })).json()).result
      .task
  const first = await start(),
    second = await start()
  await rpc('CancelTask', { id: second.id })
  assert.equal(ctx.canceled, 0)
  const sub = await rpc('SubscribeToTask', { id: first.id })
  await admin('server', { enabled: false })
  assert.match(await sub.text(), /TASK_STATE_CANCELED/)
  assert.equal(ctx.canceled, 1)
  assert.equal(ctx.sends.length, 2)
  assert.equal(ctx.disposed, 1)
})
test('both public cards advertise Bearer to A2A v1 and Hermes a2a_discover', async t => {
  const { enable, base, rpc } = await fixture(t)
  await enable()
  for (const path of [card, '/.well-known/agent.json']) {
    const response = await fetch(base + path)
    assert.equal(response.status, 200)
    const c = await response.json()
    assert.equal(c.securitySchemes.bearer.httpAuthSecurityScheme.scheme, 'Bearer')
    assert.deepEqual(c.securityRequirements, [{ schemes: { bearer: { list: [] } } }])
    assert.deepEqual(c.security, [{ bearer: [] }])
    assert.doesNotMatch(JSON.stringify(c), /inbound-test-key/)
  }
  assert.equal((await rpc('ListTasks', {}, { authorization: '' })).status, 401)
})

test('message identity, resume INPUT_REQUIRED in place; reject conflicting and final references', async t => {
  const { ctx, rpc, enable } = await fixture(t)
  await enable()
  const send = async changes => (await rpc('SendMessage', { message: { ...message, ...changes } })).json()
  for (const messageId of [null, 123, '', ' ', undefined])
    assert.equal((await send({ messageId })).error.code, -32602)
  assert.equal((await send({ taskId: 'absent' })).error.code, -32001)
  assert.equal(ctx.sends.length, 0)
  ctx.answer = '[INPUT_REQUIRED] clarify'
  const task = (await send({})).result.task
  assert.equal((await send({ taskId: task.id, contextId: 'different' })).error.code, -32602)
  ctx.answer = 'solved'
  const stream = await rpc('SendStreamingMessage', {
    message: { ...message, taskId: task.id, contextId: undefined, messageId: 'followup' },
  })
  const events = (await stream.text())
    .split('\n')
    .filter(l => l.startsWith('data:'))
    .map(l => JSON.parse(l.slice(5)).result)
  assert.equal(events[0].task.id, task.id)
  assert.equal(events[0].task.contextId, task.contextId)
  assert.equal(events[1].statusUpdate.status.state, 'TASK_STATE_WORKING')
  assert.equal(events.at(-1).statusUpdate.status.state, 'TASK_STATE_COMPLETED')
  assert.equal(
    (await (await rpc('GetTask', { id: task.id })).json()).result.artifacts[0].parts[0].text,
    'solved',
  )
  assert.equal((await send({ taskId: task.id })).error.code, -32004)
  assert.equal((await (await rpc('SubscribeToTask', { id: task.id })).json()).error.code, -32004)
  assert.equal(ctx.sends.length, 2)
  assert.equal(ctx.created.length, 1)
  for (const reason of ['error', 'aborted', 'blocked']) {
    ctx.reason = reason
    const finished = (await send({ messageId: reason })).result.task
    assert.equal((await send({ taskId: finished.id })).error.code, -32004)
  }
})
test('ListTasks uses last change order, inclusive timestamp filtering and cursor, not offset', async t => {
  const { ctx, enable, rpc } = await fixture(t)
  await enable()
  const call = async (method, params) => (await rpc(method, params)).json()
  const start = async id =>
    (
      await call('SendMessage', {
        message: { ...message, contextId: id, messageId: id },
        configuration: { returnImmediately: true },
      })
    ).result.task
  ctx.hold = true
  const older = await start('older'),
    newer = await start('newer')
  await new Promise(resolve => setTimeout(resolve, 8))
  const changed = (await call('CancelTask', { id: older.id })).result
  const first = (await call('ListTasks', { pageSize: 1 })).result
  assert.equal(first.tasks[0].id, older.id)
  assert.ok(first.nextPageToken)
  const after = (await call('ListTasks', { statusTimestampAfter: changed.status.timestamp })).result
  assert.equal(after.totalSize, 1)
  await start('insert')
  const next = (await call('ListTasks', { pageSize: 1, pageToken: first.nextPageToken })).result
  assert.equal(next.tasks[0].id, newer.id)
  assert.equal(next.nextPageToken, '')
  for (const params of [{ pageToken: '1' }, { statusTimestampAfter: 'yesterday' }])
    assert.equal((await call('ListTasks', params)).error.code, -32602)
})
test('malformed cards, JSON-RPC shaped skill and other configured secret never cross preview or tools', async t => {
  const { admin, tools, enable } = await fixture(t)
  await enable()
  const token = 'outbound-canary'
  const url = await listen(t, (req, res) =>
    res.end(
      JSON.stringify({
        name: 'peer',
        url,
        description: ['malformed', token],
        skills: [
          { name: ['private', token] },
          { id: token, jsonrpc: '2.0' },
          { name: 'valid' },
          { name: 'inbound-test-key' },
        ],
      }),
    ),
  )
  const saved = await (await admin('agent', { name: 'test', url }, { token })).json()
  const preview = await (await admin('test', saved.agents[0])).json()
  for (const value of [JSON.stringify(preview), await tools.get('a2a_list').execute({})]) {
    assert.doesNotMatch(value, /outbound-canary|inbound-test-key|malformed|private/)
    assert.match(value, /valid/)
  }
})
test('management preview redacts the current bearer, and exposes stable error codes', async t => {
  const { admin } = await fixture(t)
  const failure = await (await admin('server', { enabled: true })).json()
  assert.equal(failure.code, 'required')
  const url = await listen(t, (_, res) =>
    res.end(JSON.stringify({ name: 'mock', url, skills: [{ name: 'request-canary' }] })),
  )
  const saved = await (await admin('agent', { name: 'preview', url })).json()
  const view = await (
    await admin('test', saved.agents[0], {}, { authorization: 'Bearer request-canary' })
  ).json()
  assert.equal(view.online, true)
  assert.doesNotMatch(JSON.stringify(view), /request-canary/)
})
for (const fault of ['backup cleanup', 'retirement and rollback', 'indeterminate rename']) {
  test(`full to safe never admits the new bearer to full after ${fault}`, async t => {
    const { ctx, admin, rpc, file } = await fixture(t)
    const old = await (
      await admin('server', { enabled: true, mode: 'full' }, { token: 'privileged-canary' })
    ).json()
    const send = token => rpc('SendMessage', { message }, { authorization: `Bearer ${token}` })
    assert.equal((await send('privileged-canary')).status, 200)
    assert.equal(ctx.guard({ name: 'write' }), undefined)
    const rename = fs.renameSync,
      remove = fs.rmSync
    if (fault === 'backup cleanup')
      t.mock.method(fs, 'rmSync', (path, opts) => {
        if (path.startsWith(file + '.')) throw Error('cannot clean temporary or backup file')
        return remove(path, opts)
      })
    if (fault === 'retirement and rollback') {
      ctx.credentials.unset = key => {
        assert.equal(key, old.server.tokenRef)
        throw Error('cannot retire')
      }
      t.mock.method(fs, 'renameSync', (from, to) => {
        if (from.endsWith('.previous')) throw Error('rollback failed')
        return rename(from, to)
      })
    }
    if (fault === 'indeterminate rename')
      t.mock.method(fs, 'renameSync', (from, to) => {
        rename(from, to)
        fs.writeFileSync(file, 'invalid')
        throw Error('unknown outcome')
      })
    const saved = await admin('server', { mode: 'safe' }, { token: 'limited-canary' })
    const response = await send('limited-canary')
    if (fault === 'indeterminate rename') {
      assert.equal(saved.status, 503)
      assert.equal((await saved.json()).code, 'uncertain')
      assert.equal(response.status, 404)
      assert.equal((await send('privileged-canary')).status, 404)
      assert.equal(ctx.sends.length, 1)
      assert.equal(ctx.disposed, 1)
    } else {
      assert.equal(response.status, 200)
      assert.ok(ctx.guard({ name: 'write' }))
      assert.equal(saved.status, 200)
      const view = await saved.json()
      assert.equal(view.server.mode, 'safe')
      assert.ok(view.cleanupWarning)
      assert.equal((await send('privileged-canary')).status, 401)
      assert.equal(JSON.parse(fs.readFileSync(file)).server.mode, 'safe')
    }
  })
}
test('all configured and newly submitted secrets are forbidden in public fields and card output', async t => {
  const { admin, enable, credentials, base, file } = await fixture(t)
  const reject = async response => {
    assert.equal(response.status, 400)
    assert.equal((await response.json()).code, 'secretConflict')
  }
  await reject(
    await admin(
      'server',
      { enabled: true, description: 'prefix same-canary suffix' },
      { token: 'same-canary' },
    ),
  )
  assert.equal(fs.existsSync(file), false)
  assert.equal(credentials.size, 0)
  const saved = await enable()
  await admin('agent', { name: 'lab', url: 'https://lab.test' }, { token: 'outgoing-canary' })
  for (const description of ['value inbound-test-key!', 'value outgoing-canary!'])
    await reject(await admin('server', { description }))
  await reject(await admin('server', { skills: ['skill-inbound-test-key'] }))
  await reject(await admin('agent', { name: 'demo-inbound-test-key', url: 'https://host.test' }))
  await reject(await admin('agent', { name: 'demo', url: 'https://host.test/outgoing-canary' }))
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /inbound-test-key|outgoing-canary/)
  assert.doesNotMatch(await (await fetch(base + card)).text(), /inbound-test-key|outgoing-canary/)
  await admin('server', { description: 'value rotated-canary!' })
  credentials.set(saved.server.tokenRef, 'rotated-canary')
  for (const path of [card, '/.well-known/agent.json']) {
    const response = await fetch(base + path)
    assert.notEqual(response.status, 200)
    assert.doesNotMatch(await response.text(), /rotated-canary/)
  }
})
test('eight subscribers exhaust streaming capacity without consuming a clarification', async t => {
  const { ctx, enable, rpc } = await fixture(t)
  await enable()
  ctx.answer = '[INPUT_REQUIRED] detail?'
  const first = (await (await rpc('SendMessage', { message })).json()).result.task
  const follow = { message: { ...message, messageId: 'more', taskId: first.id } }
  // A rejected start must give the slot back; eight later subscriptions must fit.
  const invalid = await (
    await rpc('SendStreamingMessage', { message: { ...follow.message, contextId: 'conflict' } })
  ).json()
  assert.equal(invalid.error.code, -32602)
  const streams = await Promise.all(Array.from({ length: 8 }, () => rpc('SubscribeToTask', { id: first.id })))
  assert.ok(streams.every(r => r.headers.get('content-type').startsWith('text/event-stream')))
  ctx.answer = 'finished'
  const failed = await (await rpc('SendStreamingMessage', follow)).json()
  assert.equal(failed.error.code, -32051)
  const check = await (await rpc('GetTask', { id: first.id })).json()
  assert.deepEqual(check.result, first)
  assert.equal(ctx.sends.length, 1)
  const final = await (await rpc('SendMessage', follow)).json()
  assert.equal(final.result.task.status.state, 'TASK_STATE_COMPLETED')
  for (const stream of streams) assert.match(await stream.text(), /TASK_STATE_COMPLETED/)
})
test('management rejects credential collisions in agent names and URLs instead of fabricating replacements', async t => {
  const { admin } = await fixture(t)
  await admin('agent', { name: 'demo-canary', url: 'https://example.test/route-marker' })
  for (const secret of ['canary', 'route-marker']) {
    const res = await admin('get', {}, {}, { authorization: 'Bearer ' + secret })
    assert.equal(res.status, 400)
    const data = await res.json()
    assert.equal(data.code, 'secretConflict')
    assert.doesNotMatch(JSON.stringify(data), /•••|canary|route-marker/)
  }
})
test('generated tokenRef and management bearer conflicts fail before full activation', async t => {
  const { admin, file, credentials, rpc, routes } = await fixture(t)
  const value = { enabled: true, mode: 'full' }
  for (const [token, headers] of [
    ['_SERVER_', {}],
    ['another-key', { authorization: 'Bearer DSH_A2A_' }],
  ]) {
    const response = await admin('server', value, { token }, headers)
    assert.equal(response.status, 400)
    assert.equal((await response.json()).code, 'secretConflict')
    assert.equal(fs.existsSync(file), false)
    assert.equal(credentials.size, 0)
    assert.equal(routes.has(card), false)
    assert.equal((await rpc('ListTasks', {}, { authorization: 'Bearer ' + token })).status, 404)
  }
})
test('activated full response uses the verified pre-commit snapshot during a credential outage', async t => {
  const { ctx, admin, file, rpc } = await fixture(t)
  const resolve = ctx.credentials.resolve
  ctx.credentials.resolve = key => {
    if (fs.existsSync(file)) throw Error('temporary failure after rename')
    return resolve(key)
  }
  const response = await admin('server', { enabled: true, mode: 'full' }, { token: 'inbound-test-key' })
  ctx.credentials.resolve = resolve
  assert.equal(response.status, 200)
  const data = await response.json()
  assert.equal(data.online, true)
  assert.equal(data.server.mode, 'full')
  assert.equal(data.server.hasToken, true)
  assert.doesNotMatch(JSON.stringify(data), /inbound-test-key/)
  assert.equal((await rpc('ListTasks')).status, 200)
  assert.deepEqual(data, await (await admin()).json().then(({ lastInbound, ...view }) => view))
})
test('credential matching full never hides the active permission mode', async t => {
  const { admin, enable, rpc, ctx } = await fixture(t)
  await enable()
  const peer = await admin('agent', { name: 'peer', url: 'https://peer.test' }, { token: 'full' })
  assert.equal(peer.status, 200)
  for (const response of [await admin('server', { mode: 'full' }), await admin()]) {
    assert.equal(response.status, 200)
    const data = await response.json()
    assert.equal(data.server.mode, 'full')
    assert.equal(data.online, true)
  }
  assert.equal((await rpc('SendMessage', { message })).status, 200)
  assert.equal(ctx.guard({ name: 'write' }), undefined)
  assert.equal((await admin('server', { mode: '•••' })).status, 400)
  assert.equal((await (await admin()).json()).server.mode, 'full')
})
test('generated public card URL and skill IDs are checked before commit', async t => {
  const { admin, base, file } = await fixture(t)
  for (const token of [base + '/a2a', 'skill-1']) {
    const res = await admin('server', { enabled: true, skills: ['Review'] }, { token })
    assert.equal(res.status, 400)
    assert.equal((await res.json()).code, 'secretConflict')
    assert.equal(fs.existsSync(file), false)
  }
})
test('SSE terminal event exposes max-tokens truncation without a GetTask round trip', async t => {
  const { ctx, enable, rpc } = await fixture(t)
  await enable()
  for (ctx.reason of ['max-tokens', 'completed']) {
    const stream = await rpc('SendStreamingMessage', { message })
    const frames = (await stream.text()).split('\n').filter(line => line.startsWith('data:'))
    const final = JSON.parse(frames.at(-1).slice(5)).result.statusUpdate
    assert.equal(final.status.state, 'TASK_STATE_COMPLETED')
    assert.equal(final.metadata?.truncated, ctx.reason === 'max-tokens' ? true : undefined)
  }
})
test('post-commit activation failure reports saved mode and offline status, not a rejected save', async t => {
  const { admin, rpc, file } = await fixture(t)
  const timer = globalThis.setInterval
  const fault = t.mock.method(globalThis, 'setInterval', (fn, delay, ...args) => {
    if (delay === 60000 && fs.existsSync(file)) throw Error('cannot start session reaper')
    return timer(fn, delay, ...args)
  })
  const response = await admin('server', { enabled: true, mode: 'full' }, { token: 'inbound-test-key' })
  fault.mock.restore()
  assert.equal(response.status, 500)
  const data = await response.json()
  assert.equal(data.code, 'committed')
  assert.equal(data.committed, true)
  assert.equal(data.online, false)
  assert.equal(data.mode, 'full')
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).server.mode, 'full')
  assert.equal((await rpc('ListTasks')).status, 404)
  assert.equal((await (await admin('server', { mode: 'safe' })).json()).online, true)
})

test('inbound addresses follow the public base or listener and cannot contain credentials', async t => {
  const { admin, enable, base, file, credentials } = await fixture(t)
  const publicUrl = 'https://gateway.test/prefix///'
  for (const token of [base + card, base + '/a2a']) {
    const rejected = await admin('server', { enabled: true }, { token })
    assert.equal(rejected.status, 400)
    assert.equal((await rejected.json()).code, 'secretConflict')
    assert.equal(fs.existsSync(file), false)
  }
  const local = await enable()
  assert.equal(local.server.cardUrl, base + card)
  assert.equal(local.server.rpcUrl, base + '/a2a')
  const saved = await (await admin('server', { publicUrl })).json()
  for (const view of [saved, await (await admin()).json()]) {
    assert.equal(view.server.cardUrl, 'https://gateway.test/prefix' + card)
    assert.equal(view.server.rpcUrl, 'https://gateway.test/prefix/a2a')
    assert.equal(view.server.rpcUrl, (await (await fetch(base + card)).json()).url)
  }
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /cardUrl|rpcUrl/)
  credentials.set(saved.server.tokenRef, 'agent-card.json')
  const conflict = await admin()
  assert.equal(conflict.status, 400)
  assert.equal((await conflict.json()).code, 'secretConflict')
})

test('reject insecure outbound tokens at save, including retained keys, but permit clearing', async t => {
  const { admin, file, credentials } = await fixture(t)
  const peer = { name: 'remote', url: 'http://remote.test' }
  const first = await admin('agent', peer, { token: 'peer-key' })
  assert.equal(first.status, 400)
  assert.equal((await first.json()).code, 'httpsRequired')
  assert.equal(fs.existsSync(file), false)
  assert.equal(credentials.size, 0)
  const [entry] = (await (await admin('agent', peer)).json()).agents
  credentials.set(entry.tokenRef, 'external-key')
  const retained = await admin('agent', { id: entry.id, enabled: false })
  assert.equal(retained.status, 400)
  assert.equal((await retained.json()).code, 'httpsRequired')
  const cleared = await admin('agent', entry, { clearToken: true })
  assert.equal(cleared.status, 200)
  assert.equal((await cleared.json()).agents[0].hasToken, false)
  for (const url of ['http://localhost', 'http://127.0.0.1:9999', 'http://[::1]', 'https://remote.test']) {
    assert.equal((await admin('agent', { id: entry.id, url }, { token: 'replace-key' })).status, 200)
  }
  const moved = await admin('agent', entry)
  assert.equal((await moved.json()).code, 'httpsRequired')
  assert.equal((await (await admin()).json()).agents[0].url, 'https://remote.test')
})

test('both directions reject token plus clearToken without changing an active configuration', async t => {
  const { admin, enable, rpc, file } = await fixture(t)
  await enable()
  const before = fs.readFileSync(file, 'utf8')
  for (const action of ['server', 'agent']) {
    const res = await admin(
      action,
      { name: 'peer', url: 'https://remote.test' },
      {
        token: 'replacement',
        clearToken: true,
      },
    )
    assert.equal(res.status, 400)
    assert.equal((await res.json()).code, 'tokenClearConflict')
    assert.equal(fs.readFileSync(file, 'utf8'), before)
  }
  assert.equal((await rpc('ListTasks')).status, 200)
})

test('connection details return full redacted prose, 50 skills and actionable card errors', async t => {
  const { admin, tools } = await fixture(t)
  let status = 200
  const url = await listen(t, (_, res) => {
    res.writeHead(status)
    if (status !== 200) return res.end('untrusted failure body')
    res.end(
      JSON.stringify({
        name: 'Remote lab',
        url,
        description: 'x'.repeat(1300) + ' remote-secret final line',
        capabilities: { streaming: true },
        skills: Array.from({ length: 50 }, (_, i) => ({ name: `mcp-tool-${i}` })),
      }),
    )
  })
  const saved = await (await admin('agent', { name: 'lab', url }, { token: 'remote-secret' })).json()
  const testPeer = () => admin('test', { id: saved.agents[0].id })
  const data = await (await testPeer()).json()
  assert.equal(data.remoteName, 'Remote lab')
  assert.equal(data.skills.length, 50)
  assert.ok(data.description.endsWith('••• final line'))
  assert.doesNotMatch(await tools.get('a2a_list').execute({}), /final line|remote-secret/)
  status = 503
  const failure = await (await testPeer()).json()
  assert.equal(failure.code, 'cardHttp')
  assert.equal(failure.error, 'HTTP 503')
  assert.doesNotMatch(JSON.stringify(failure), /untrusted failure body/)
})
test('inbound /a2a serializes a context, isolates parallel sessions and reads back cancellation', async t => {
  const { ctx, enable, rpc } = await fixture(t)
  await enable()
  ctx.hold = true
  const call = async (method, params) => (await (await rpc(method, params)).json()).result
  const start = async (contextId, text) => (await call('SendMessage', {
    message: { ...message, contextId, messageId: text, parts: [{ text }] },
    configuration: { returnImmediately: true },
  })).task
  const read = task => call('GetTask', { id: task.id })
  const a = await start('same', 'first')
  const b = await start('same', 'second')
  const c = await start('other', 'independent')
  assert.equal((await read(a)).status.state, 'TASK_STATE_WORKING')
  assert.equal((await read(b)).status.state, 'TASK_STATE_SUBMITTED')
  assert.equal((await read(c)).status.state, 'TASK_STATE_WORKING')
  assert.equal(ctx.created.length, 2)
  assert.notEqual(ctx.created[0].sessionId, ctx.created[1].sessionId)
  assert.deepEqual(ctx.sends.map(msg => msg.content[0].text.split('\n').at(-1)), ['first', 'independent'])
  ctx.hold = false
  ctx.answer = 'only second'
  const canceled = await call('CancelTask', { id: a.id })
  assert.equal(canceled.status.state, 'TASK_STATE_CANCELED')
  assert.deepEqual(await read(a), canceled)
  const second = await read(b)
  assert.equal(second.status.state, 'TASK_STATE_COMPLETED')
  assert.equal(second.artifacts[0].parts[0].text, 'only second')
  assert.equal((await read(c)).status.state, 'TASK_STATE_WORKING')
  assert.equal(ctx.created.length, 2)
  assert.equal(ctx.canceled, 1)
})

test('inbound /a2a timeout aborts the driver and remains FAILED on GetTask', async t => {
  const { ctx, admin, enable, rpc } = await fixture(t)
  await enable()
  assert.equal((await admin('server', { timeoutSeconds: 1 })).status, 200)
  ctx.hold = true
  const { task } = (await (await rpc('SendMessage', { message })).json()).result
  assert.equal(task.status.state, 'TASK_STATE_FAILED')
  assert.match(task.status.message.parts[0].text, /timed out/)
  assert.equal(ctx.canceled, 1)
  assert.deepEqual((await (await rpc('GetTask', { id: task.id })).json()).result, task)
})
test('bundled async send resolves the original agent through the DSH service', async t => {
  const { ctx, base, enable, admin, tools } = await fixture(t)
  await enable()
  await admin('agent', { name: 'local', url: base }, { token: 'inbound-test-key' })
  const notices = [], lookups = []
  const owner = { id: 'local-owner', status: 'idle', followup: msg => notices.push(msg) }
  ctx.agents.get = id => {
    lookups.push(id)
    return owner
  }
  const send = async wait => JSON.parse(await tools.get('a2a_send').execute(
    { agent: 'local', message: 'hello', wait }, { agent: owner },
  ))
  const first = await send(false)
  assert.equal(first.status, 'TASK_STATE_SUBMITTED')
  const second = await send(true)
  assert.equal(second.context_id, first.context_id)
  assert.equal(second.status, 'TASK_STATE_COMPLETED')
  assert.deepEqual(lookups, [owner.id])
  assert.equal(notices.length, 1)
  assert.match(notices[0].content[0].text, /DSH reply/)
})
