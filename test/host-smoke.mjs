// Optional integration test. Select the DSH version using PATH, not the live profile.
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import assert from 'node:assert/strict'

const { name, version } = JSON.parse(await readFile('package.json', 'utf8'))
const tarball = resolve(`.release/wuzicangjie-dsh-a2a-${version}.tgz`)
const dir = await mkdtemp(resolve('.smoke-'))
const env = {
  PATH: process.env.PATH,
  HOME: dir,
  DSH_HOME: dir + '/.dsh',
  TMPDIR: dir,
  DSH_AGENTS_HOME: dir,
  AGENTS_HOME: dir,
  npm_config_userconfig: dir + '/.npmrc',
}
let child,
  log = ''
async function stop() {
  if (child && child.exitCode === null && child.signalCode === null) {
    child.kill('SIGTERM')
    await once(child, 'exit')
  }
}
async function boot() {
  log = ''
  child = spawn('dsh', ['web', '--no-open', '--host', '127.0.0.1', '--port', '0'], {
    cwd: dir,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...env,
      DEEPSEEK_API_KEY: '***',
      NODE_OPTIONS: `--import=${new URL('./fixtures/model.mjs', import.meta.url).href}`,
    },
  })
  const url = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('Host startup timeout')), 30000).unref()
    child.on('exit', () => reject(Error('Host exited')))
    for (const src of [child.stdout, child.stderr])
      src.on('data', chunk => {
        log += chunk.toString()
        const match = log.match(/http:\/\/127\.0\.0\.1:\d+\/\?[\w=.%_-]+/)
        if (match) {
          clearTimeout(timer)
          resolve(new URL(match[0]))
        }
      })
  })
  const root = url.origin
  const entry = await fetch(url, { redirect: 'manual' })
  assert.equal(entry.status, 303)
  const cookie = entry.headers.get('set-cookie').split(';')[0]
  const post = (path, payload, headers = { cookie }) =>
    fetch(root + path, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
      headers: { origin: root, 'content-type': 'application/json', ...headers },
      body: JSON.stringify(payload),
    })
  return { root, cookie, post }
}

try {
  const dsh = (...args) => execFileSync('dsh', args, { cwd: dir, env, timeout: 60000, encoding: 'utf8' })
  const hostVersion = dsh('--version').trim()
  console.log('Host:', hostVersion)
  dsh('plugin', '--profile', 'web', 'add', '--ignore-scripts', tarball)
  let { root, cookie, post } = await boot()
  const home = await (await fetch(root, { headers: { cookie } })).text()
  const paths = [...home.matchAll(/(?:src|href)="([^"]*plugins\/[^" ]*)"/g)].map(
    m => new URL(m[1].replaceAll('&amp;', '&'), root),
  )
  const combo = paths.find(u => u.origin === root && u.href.includes(name + '/client.js'))
  assert.ok(combo, 'client combo missing')
  const script = await (await fetch(combo, { headers: { cookie } })).text()
  assert.ok(script.includes(name) && script.includes('/dsh-a2a/api'))
  const timeline = '@deepseek-ai/dsh-timeline'
  async function manage(method, args = {}) {
    const resp = await post('/api/' + method, {
      type: 'client-request',
      rpcId: crypto.randomUUID(),
      method,
      payload: { args },
    })
    const data = await resp.json()
    assert.ok(data.result.ok)
    return data.result.value
  }
  await manage('pluginManager/setBundleEnabled', { name: timeline, enabled: true })
  for (const method of ['pluginManager/listBundles', 'pluginManager/listPlugins']) {
    const rows = await manage(method)
    if (method === 'pluginManager/listPlugins') {
      assert.equal(rows.find(v => v.moduleName === timeline)?.fiberPhase, 'active')
      console.log('Timeline active')
    }
    const matches = rows.filter(v => v.moduleName === name || v.name === name)
    assert.equal(matches.length, 1)
    const row = matches[0]
    assert.equal(row.enabled, true)
    if (row.moduleName) assert.equal(row.fiberPhase, 'active')
    else assert.equal(row.version, version)
  }
  const api = '/dsh-a2a/api'
  assert.equal((await post(api, { action: 'get' }, {})).status, 401)
  const view = await (await post(api, { action: 'get' })).json()
  assert.equal(view.server.enabled, false)
  const token = crypto.randomUUID()
  const headers = { authorization: `Bearer ${token}`, 'A2A-Version': '1.0' }
  const rpc = { jsonrpc: '2.0', id: 'a', method: 'ListTasks', params: {} }
  const invoke = async (method, params) => {
    const response = await post('/a2a', { ...rpc, method, params }, headers)
    assert.equal(response.status, 200)
    const data = await response.json()
    assert.ok(!data.error, 'Unexpected JSON-RPC error')
    return data.result
  }
  const send = async (text, extra = {}, immediate = false) => {
    const message = { messageId: crypto.randomUUID(), role: 'ROLE_USER', parts: [{ text }], ...extra }
    return (await invoke('SendMessage', { message, configuration: { returnImmediately: immediate } })).task
  }
  async function waitFor(marker, offset) {
    if (log.slice(offset).includes(marker)) return
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup()
        reject(Error('Missing ' + marker))
      }, 4000)
      const cleanup = () => {
        clearTimeout(timer)
        child.stdout.off('data', check)
      }
      const check = () => {
        if (log.slice(offset).includes(marker)) {
          cleanup()
          resolve()
        }
      }
      child.stdout.on('data', check)
    })
  }
  const workspace = resolve(dir, 'workspace')
  async function checkRead(contextId) {
    const marker = 'fixture-' + crypto.randomUUID()
    await writeFile(resolve(workspace, 'fixture.txt'), marker)
    const result = await send('probe-read', { contextId })
    assert.equal(result.contextId, contextId)
    assert.equal(result.status.state, 'TASK_STATE_COMPLETED')
    assert.equal(result.artifacts[0].parts[0].text, marker, 'native read must return the current file contents')
  }
  for (const mode of ['safe', 'full']) {
    const on = await post(api, {
      action: 'server',
      value: {
        mode,
        workspace,
        enabled: true,
        model: 'deepseek-v4-pro',
        provider: 'deepseek-official',
        timeoutSeconds: 8,
      },
      token,
    })
    assert.equal(on.status, 200)
    assert.ok(!(await on.text()).includes(token))
    const readContext = crypto.randomUUID()
    if (mode === 'safe') {
      await checkRead(readContext)
      // Start a new DSH process on the same profile. No write may precede this read.
      await stop()
      const cold = await boot()
      post = cold.post
      root = cold.root
      const saved = await (await post(api, { action: 'get' })).json()
      assert.equal(saved.server.enabled, true)
      assert.equal(saved.server.hasToken, true)
      assert.equal(saved.server.mode, mode)
      assert.equal(saved.online, true)
      assert.equal(saved.startupError, null)
      assert.equal(saved.server.cardUrl, root + '/.well-known/agent-card.json')
      assert.equal(saved.server.rpcUrl, root + '/a2a')
      const rows = await manage('pluginManager/listPlugins')
      assert.equal(rows.find(v => v.moduleName === timeline)?.fiberPhase, 'active')
      console.log('Cold restart: online with saved credentials and current listener URLs')
    }
    const card = await (await fetch(root + '/.well-known/agent-card.json')).json()
    assert.equal(card.url, root + '/a2a')
    assert.deepEqual(card.security, [{ bearer: [] }])
    assert.equal((await post('/a2a', rpc, {})).status, 401)
    assert.equal((await (await post('/a2a', rpc, headers)).json()).result.totalSize, 0)
    const start = log.length
    const message = { messageId: crypto.randomUUID(), role: 'ROLE_USER', parts: [{ text: 'fixture' }] }
    const answer = await (
      await post('/a2a', { ...rpc, method: 'SendMessage', params: { message } }, headers)
    ).json()
    assert.equal(answer.result.task.status.state, 'TASK_STATE_COMPLETED')
    assert.equal(answer.result.task.artifacts[0].parts[0].text, 'DSH fixture reply')
    await waitFor('MOCK TOOLS:', start)
    const catalog = log.slice(start).match(/MOCK TOOLS: ([^\r\n]*)/)[1]
    assert.match(catalog, /^\[/, 'inbound model did not receive a tool catalog: ' + catalog)
    const tools = JSON.parse(catalog)
    const denied = ['a2a_list', 'a2a_send', 'subagent', 'subagent_fork', 'send_message', 'todo_write']
    if (mode === 'safe') {
      await checkRead(readContext)
      console.log('Safe: native read returned fresh file contents before and after cold restart')
      for (const tool of ['read', 'glob', 'grep']) assert.ok(tools.includes(tool), tool)
      assert.ok(tools.every(name => ['read', 'glob', 'grep', 'web_search', 'web_fetch'].includes(name)))
      denied.push('run_code', 'write', 'bash')
    } else {
      // Direct calls to PTC bindings can fail as UNKNOWN_TOOL before guards.
      // Check what a program can actually call, not just the outer catalog.
      const ptc = tools.includes('run_code')
      const bindings = ptc ? JSON.parse(log.slice(start).match(/MOCK SDK: ([^\r\n]*)/)[1]) : tools
      if (ptc) assert.deepEqual(tools, ['run_code'])
      for (const tool of ['read', 'write']) assert.ok(bindings.includes(tool), tool)
      const delegated = /^(a2a_|subagent|send_message|session_send_message|team_task_(create|update))/
      assert.ok(!bindings.some(n => delegated.test(n)))
      console.log('Full:', ptc ? 'run_code SDK' : 'native tools', 'includes read/write, no delegation')
    }
    for (const tool of denied) {
      const attempt = await send('probe-denied:' + tool)
      assert.equal(attempt.status.state, 'TASK_STATE_COMPLETED')
      const expected = tool === 'todo_write' ? 'Timeline denied todo_write' : 'host denied ' + tool
      assert.equal(attempt.artifacts[0].parts[0].text, expected)
    }
    const clarify = await send('probe-clarify')
    assert.equal(clarify.status.state, 'TASK_STATE_INPUT_REQUIRED')
    const final = await send('probe-follow', { taskId: clarify.id })
    assert.equal(final.id, clarify.id)
    assert.equal(final.contextId, clarify.contextId)
    assert.equal(final.artifacts[0].parts[0].text, 'history confirmed')
    const marker = log.length
    const pending = await send('probe-wait', {}, true)
    await waitFor('FIXTURE_WAIT', marker)
    const canceled = await invoke('CancelTask', { id: pending.id })
    assert.equal(canceled.status.state, 'TASK_STATE_CANCELED')
    await waitFor('FIXTURE_ABORT', marker)
    assert.equal((await post(api, { action: 'server', value: { enabled: false } })).status, 200)
    assert.equal((await post(api, { action: 'server', value: { enabled: true } })).status, 200)
    const resumed = await send('probe-resume', { contextId: clarify.contextId })
    assert.equal(resumed.artifacts?.[0].parts[0].text, 'persisted history confirmed')
    if (mode === 'safe') await checkRead(answer.result.task.contextId)
    console.log(name, version, mode, 'denied:', denied.join(','), 'abort, follow-up, persisted resume OK')
  }
  assert.equal(
    (await post(api, { action: 'server', value: { enabled: false }, clearToken: true })).status,
    200,
  )
} finally {
  await stop()
  await rm(dir, { recursive: true, force: true })
}
