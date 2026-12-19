import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { profileDir, Settings } from '../src/server/config.js'
import fs from 'node:fs'
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'

test('profiles are explicit, default web, never traverse', () => {
  for (const args of [[], ['web'], ['--profile=web']])
    assert.equal(profileDir(args, '/base'), '/base/profiles/web')
  assert.equal(profileDir(['web', '--profile', 'lab'], '/base'), '/base/profiles/lab')
  assert.throws(() => profileDir(['--profile=..'], '/base'))
})

test('credentials take precedence; public projection and disk never store submitted secrets', async t => {
  const dir = await mkdtemp('.test-')
  t.after(() => rm(dir, { recursive: true, force: true }))
  const map = new Map()
  const ctx = {
    credentials: {
      resolve: key => ({ value: map.get(key), source: 'file' }),
      set: (k, v) => map.set(k, v),
      unset: k => map.delete(k),
    },
  }
  const env = { DSH_A2A_SERVER_TOKEN: 'wrong-profile' }
  const store = new Settings(ctx, dir, env)
  assert.equal(await store.secret(store.server), '')
  env[store.server.tokenRef] = 'fallback'
  assert.equal(store.server.enabled, false)
  assert.equal(store.server.mode, 'safe')
  assert.equal(store.server.timeoutSeconds, 1800)
  assert.equal(await store.secret(store.server), 'fallback')
  await store.update({ action: 'server', value: { enabled: true, token: 'ignore' }, token: 'actual-secret' })
  assert.equal(await store.secret(store.server), 'actual-secret')
  await store.update({
    action: 'agent',
    value: { name: 'lab', url: 'https://agent.test', tokenRef: 'PRIVATE_KEY' },
    token: 'outgoing-secret',
  })
  const view = await store.snapshot()
  assert.equal(view.agents[0].hasToken, true)
  assert.equal(view.server.hasToken, true)
  assert.doesNotMatch(
    JSON.stringify(view) + (await readFile(dir + '/dsh-a2a.json', 'utf8')),
    /secret|ignore|PRIVATE_KEY/,
  )
  const loaded = new Settings(ctx, dir, {})
  assert.equal(await loaded.secret(loaded.agents[0]), 'outgoing-secret')
  await assert.rejects(
    store.update({ action: 'agent', value: { ...view.agents[0], url: 'https://other.test' } }),
  )
  await store.update({ action: 'delete', value: view.agents[0] })
  assert.equal(map.size, 1)
  const empty = new Settings({}, dir, {})
  await assert.rejects(empty.update({ action: 'server', value: { enabled: true } }), /token/i)
  await assert.rejects(empty.update({ action: 'server', value: {}, token: 'new' }), /credential/i)
})

async function shared(t) {
  const root = await mkdtemp(resolve('.test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const map = new Map()
  const credentials = {
    resolve: k => ({ value: map.get(k), source: 'file' }),
    set: (k, v) => map.set(k, v),
    unset: k => {
      map.delete(k)
    },
  }
  const open = name =>
    new Settings({ credentials, profileContext: { dir: resolve(root, name), name } }, undefined, {})
  return { root, map, credentials, open }
}
const agent = { name: 'peer', url: 'https://old.test' }
test('host profile directory and shorthand isolate even normalized name collisions', async t => {
  assert.equal(profileDir(['lab'], '/base'), '/base/profiles/lab')
  const { open, map, root } = await shared(t)
  for (const name of ['lab-A', 'lab_a']) {
    const s = open(name)
    assert.equal(s.dir, resolve(root, name))
    await s.update({ action: 'server', value: { enabled: true }, token: `in-${name}` })
    await s.update({ action: 'agent', value: agent, token: `out-${name}` })
  }
  assert.equal(map.size, 4)
  for (const name of ['lab-A', 'lab_a']) {
    const s = open(name)
    assert.equal(await s.secret(s.server), `in-${name}`)
    assert.equal(await s.secret(s.agents[0]), `out-${name}`)
  }
})
test('rename failure and credential faults leave old binding intact and no staged key', async t => {
  const { map, open, credentials } = await shared(t)
  const s = open('lab')
  await s.update({ action: 'agent', value: agent, token: 'old-canary' })
  const old = s.agents[0]
  const replace = { action: 'agent', value: { ...old, url: 'https://new.test' }, token: 'new-canary' }
  const rename = t.mock.method(fs, 'renameSync', () => {
    throw Error('disk full')
  })
  await assert.rejects(s.update(replace))
  rename.mock.restore()
  assert.equal(map.size, 1)
  assert.equal(await s.secret(old), 'old-canary')
  assert.deepEqual(open('lab').agents[0], old)
  const read = credentials.resolve
  credentials.resolve = () => {
    throw Error('backend-private')
  }
  s.env[old.tokenRef] = 'incorrect-fallback'
  await assert.rejects(s.secret(old), /credential/i)
  await assert.rejects(s.update(replace), /credential/i)
  credentials.resolve = read
  delete s.env[old.tokenRef]
  await s.update(replace)
  assert.notEqual(s.agents[0].tokenRef, old.tokenRef)
  assert.equal(await s.secret(s.agents[0]), 'new-canary')
  assert.equal(map.size, 1)
  assert.equal(map.has(old.tokenRef), false)
})
test('an in-flight old-address read cannot observe a rebind, and inert cleanup cannot undo a committed rotation', async t => {
  const { map, open, credentials } = await shared(t)
  const s = open('atomic')
  await s.update({ action: 'agent', value: agent, token: 'first-canary' })
  const old = s.agents[0],
    replace = { action: 'agent', value: { ...old, url: 'https://new.test' }, token: 'second-canary' }
  const unset = credentials.unset
  credentials.unset = key => {
    if (key !== old.tokenRef) unset(key)
  }
  await s.update(replace)
  assert.ok(s.cleanupWarning)
  assert.deepEqual(open('atomic').agents, s.agents)
  assert.notEqual(s.agents[0].tokenRef, old.tokenRef)
  assert.equal(map.get(old.tokenRef), 'first-canary')
  assert.equal(map.get(s.agents[0].tokenRef), 'second-canary')
  unset(old.tokenRef)
  const started = Promise.withResolvers(),
    finish = Promise.withResolvers()
  credentials.unset = async key => {
    unset(key)
    started.resolve()
    await finish.promise
  }
  const updating = s.update(replace)
  await started.promise
  const reading = assert.rejects(s.secret(old), /credential/i)
  finish.resolve()
  await updating
  await reading
  assert.equal(await s.secret(s.agents[0]), 'second-canary')
  assert.equal(map.size, 1)
})
test('same peer ID copied into a second profile never imports its credential reference', async t => {
  const { open, root } = await shared(t)
  const primary = open('web')
  await primary.update({ action: 'agent', value: agent, token: 'original-profile' })
  fs.mkdirSync(resolve(root, 'lab'))
  fs.copyFileSync(primary.path, resolve(root, 'lab', 'dsh-a2a.json'))
  const second = open('lab')
  assert.equal(second.agents[0].id, primary.agents[0].id)
  assert.notEqual(second.agents[0].tokenRef, primary.agents[0].tokenRef)
  assert.equal(await second.secret(second.agents[0]), '')
  second.env[second.agents[0].tokenRef] = 'lab-only'
  assert.equal(await second.secret(second.agents[0]), 'lab-only')
  assert.equal(await primary.secret(primary.agents[0]), 'original-profile')
})

test('server key rotation recovers from a backend throwing after removal or staging', async t => {
  const { map, credentials, open } = await shared(t)
  const store = open('lab')
  await store.update({ action: 'server', value: { enabled: true }, token: 'first-secret' })
  const ref = store.server.tokenRef
  const change = { action: 'server', value: { enabled: true }, token: 'next-secret' }
  const unset = credentials.unset,
    set = credentials.set
  credentials.unset = key => {
    unset(key)
    if (key === ref) throw Error('partially removed')
  }
  await store.update(change)
  const current = store.server.tokenRef
  assert.notEqual(current, ref)
  assert.equal(store.cleanupWarning, true)
  assert.deepEqual([...map], [[current, 'next-secret']])
  assert.equal(open('lab').server.tokenRef, current)
  credentials.unset = unset
  credentials.set = (key, value) => {
    set(key, value)
    throw Error('partially stored')
  }
  await assert.rejects(store.update(change), /credential/i)
  assert.deepEqual([...map], [[current, 'next-secret']])
  assert.equal(open('lab').server.tokenRef, current)
})
test('external and unknown credential sources are unlink-only, including project and user env', async t => {
  const { open, credentials } = await shared(t)
  for (const source of ['env', 'project-env', 'user-env', undefined]) {
    const s = open(String(source))
    await s.update({ action: 'agent', value: agent })
    const entry = s.agents[0]
    credentials.resolve = k => (k === entry.tokenRef ? { source, value: 'external-canary' } : undefined)
    let removals = 0
    credentials.unset = () => {
      removals++
      throw Error('external')
    }
    await s.update({ action: 'delete', value: entry })
    assert.equal(s.agents.length, 0)
    assert.equal(removals, 0)
  }
})
test('an external credential cannot be deleted during rollback of failed staging', async t => {
  const { open, credentials } = await shared(t)
  const store = open('web')
  let removals = 0
  credentials.resolve = () => ({ value: 'externally-managed', source: 'project-env' })
  credentials.set = () => {
    throw Error('read only')
  }
  credentials.unset = () => {
    removals++
  }
  await assert.rejects(store.update({ action: 'server', value: {}, token: 'attempted' }), /credential/i)
  assert.equal(removals, 0)
})

test('both legacy tokenRef forms survive reload and ordinary edits until explicit rotation', async t => {
  const { open, map, root } = await shared(t)
  const id = '12345678-abcd-4312-8234-123456789abc'
  const dir = resolve(root, 'web')
  const fingerprint = createHash('sha256').update(dir).digest('hex').slice(0, 32).toUpperCase()
  const legacy = `DSH_A2A_WEB_${fingerprint}`
  const path = resolve(dir, 'dsh-a2a.json')
  fs.mkdirSync(dir)
  for (const suffix of ['', '_' + 'E'.repeat(32)]) {
    const serverRef = `${legacy}_SERVER_TOKEN${suffix}`
    const agentRef = `${legacy}_${id.replaceAll('-', '').toUpperCase()}_TOKEN${suffix}`
    const disk = {
      server: { enabled: true, tokenRef: serverRef },
      agents: [{ ...agent, id, tokenRef: agentRef }],
    }
    fs.writeFileSync(path, JSON.stringify(disk))
    map.set(serverRef, 'legacy-server-key')
    map.set(agentRef, 'legacy-agent-key')
    const store = open('web')
    assert.equal(store.prefix, legacy) // also used for persistent session IDs
    assert.equal(fs.readFileSync(path, 'utf8'), JSON.stringify(disk))
    assert.deepEqual(await store.secrets(), ['legacy-server-key', 'legacy-agent-key'])
    await store.update({ action: 'server', value: { description: 'edited' } })
    await store.update({ action: 'agent', value: { id, enabled: false } })
    const loaded = open('web')
    assert.equal(loaded.server.tokenRef, serverRef)
    assert.equal(loaded.agents[0].tokenRef, agentRef)
    assert.deepEqual(await loaded.secrets(), ['legacy-server-key', 'legacy-agent-key'])
    const env = new Settings({}, dir, { [serverRef]: 'from-env', [agentRef]: 'env-peer' })
    assert.deepEqual(await env.secrets(), ['from-env', 'env-peer'])
    await loaded.update({ action: 'agent', value: { id }, token: 'rotated-agent-key' })
    assert.match(loaded.agents[0].tokenRef, /^DSH_A2A_WEB_[A-F0-9]{8}_[A-F0-9]{8}_[A-F0-9]{8}$/)
    assert.equal(map.has(agentRef), false)
    assert.equal(loaded.server.tokenRef, serverRef)
    await loaded.update({ action: 'server', value: {}, token: 'rotated-server-key' })
    assert.match(loaded.server.tokenRef, /^DSH_A2A_WEB_[A-F0-9]{8}_SERVER_[A-F0-9]{8}$/)
    assert.equal(map.has(serverRef), false)
    assert.deepEqual(await open('web').secrets(), ['rotated-server-key', 'rotated-agent-key'])
  }
})

test('short references isolate profiles and peers and rotate on clear without adopting foreign keys', async t => {
  const { open, map, root } = await shared(t)
  const a = 'shared-label-profile-a',
    b = 'shared-label-profile-b'
  const store = open(a)
  assert.equal(open(a).server.tokenRef, store.server.tokenRef)
  await store.update({ action: 'server', value: { enabled: true }, token: 'server-key' })
  await store.update({ action: 'agent', value: agent, token: 'agent-key' })
  await store.update({ action: 'agent', value: { ...agent, name: 'second' } })
  const refs = [store.server, ...store.agents].map(e => e.tokenRef)
  assert.equal(new Set(refs).size, 3)
  for (const ref of refs) {
    assert.match(ref, /^DSH_A2A_[A-Z0-9_]+_[A-F0-9]{8}_(?:SERVER|[A-F0-9]{8})_[A-F0-9]{8}$/)
    assert.ok(ref.length <= 48)
  }
  fs.mkdirSync(resolve(root, b))
  fs.copyFileSync(store.path, resolve(root, b, 'dsh-a2a.json'))
  assert.deepEqual(await open(b).secrets(), ['', '', ''])
  const peer = store.agents[0]
  await store.update({ action: 'agent', value: { id: peer.id }, clearToken: true })
  assert.ok(!refs.includes(store.agents.at(-1).tokenRef))
  assert.equal(map.has(peer.tokenRef), false)
  assert.deepEqual(await open(a).secrets(), ['server-key', '', ''])
})

test('rotation skips occupied references and fails closed on repeated collisions', async t => {
  const { open, map, credentials } = await shared(t)
  const store = open('web')
  await store.update({ action: 'server', value: {}, token: 'first-key' })
  const before = store.server.tokenRef
  const lookup = credentials.resolve
  let occupied
  credentials.resolve = key => {
    if (!occupied && key !== before) {
      occupied = key
      map.set(key, 'already-in-use')
    }
    return lookup(key)
  }
  await store.update({ action: 'server', value: {}, token: 'replacement-key' })
  assert.ok(occupied)
  assert.equal(map.get(occupied), 'already-in-use')
  assert.notEqual(store.server.tokenRef, occupied)
  const current = store.server.tokenRef
  credentials.resolve = key => (lookup(key).value ? lookup(key) : { value: 'reserved', source: 'env' })
  await assert.rejects(store.update({ action: 'server', value: {}, token: 'must-not-stage' }), /credential/i)
  assert.equal(open('web').server.tokenRef, current)
  assert.equal(map.get(current), 'replacement-key')
  assert.equal(map.size, 2)
})
