import { randomUUID, createHash } from 'node:crypto'
import fs, { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, resolve } from 'node:path'

export class PublicError extends Error {
  constructor(message, code = 'invalid') {
    super(message)
    this.code = code
  }
}
export function check(ok, message = 'Invalid settings', code) {
  if (!ok) throw new PublicError(message, code)
}
export function service(ctx, key) {
  return typeof ctx.get === 'function' ? ctx.get(key) : ctx[key]
}
export function profileDir(
  argv = process.argv.slice(2),
  home = process.env.DSH_HOME || join(homedir(), '.dsh'),
) {
  const idx = argv.findIndex(arg => arg === '--profile' || arg.startsWith('--profile='))
  const name =
    idx < 0
      ? argv[0] && !argv[0].startsWith('-')
        ? argv[0]
        : 'web'
      : argv[idx] === '--profile'
        ? argv[idx + 1]
        : argv[idx].slice(10)
  check(name && /^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*$/u.test(name), 'Invalid DSH profile')
  return resolve(home, 'profiles', name)
}
export function httpURL(raw) {
  check(
    typeof raw === 'string' && /^https?:\/\//i.test(raw) && !/[\s\\?#]/.test(raw),
    'Invalid HTTP(S) URL',
    'urlError',
  )
  let url
  try {
    url = new URL(raw)
  } catch {
    throw new PublicError('Invalid HTTP(S) URL', 'urlError')
  }
  check(!url.username && !url.password && url.port !== '0', 'Invalid HTTP(S) URL', 'urlError')
  return url
}
export function loopback(host) {
  return (
    host === 'localhost' ||
    host === '[::1]' ||
    host === '::1' ||
    /^(?:::ffff:)?127(?:\.\d{1,3}){3}$/.test(host)
  )
}
export function checkTokenTransport(url, token) {
  check(
    !token || url.protocol === 'https:' || loopback(url.hostname),
    'Bearer token requires HTTPS outside loopback',
    'httpsRequired',
  )
}
function text(value, fallback = '', limit = 256) {
  const v = value ?? fallback
  check(typeof v === 'string' && v.length <= limit)
  return v.trim()
}
function common(v, timeout, tokenRef) {
  const timeoutSeconds = v.timeoutSeconds ?? timeout
  check(Number.isInteger(timeoutSeconds) && timeoutSeconds >= 1 && timeoutSeconds <= 86400, 'Invalid timeout')
  return { enabled: v.enabled === true, timeoutSeconds, tokenRef }
}
function serverConfig(v, dir, ref) {
  check(v.mode === undefined || v.mode === 'safe' || v.mode === 'full')
  const workspace = text(v.workspace, '', 4096) || join(dir, '.a2a-sessions')
  check(isAbsolute(workspace), 'Workspace must be an absolute path', 'dirError')
  const skills = v.skills ?? []
  check(Array.isArray(skills) && skills.length <= 64)
  const publicUrl = text(v.publicUrl, '', 2048)
  if (publicUrl) httpURL(publicUrl)
  return {
    ...common(v, 1800, ref),
    workspace,
    publicUrl,
    mode: v.mode ?? 'safe',
    provider: text(v.provider),
    model: text(v.model),
    name: text(v.name) || 'DSH',
    description: text(v.description, 'DeepSeek Harness agent', 4096),
    skills: skills.map(s => text(s)).filter(Boolean),
  }
}
function agentConfig(v, id, ref) {
  check(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id))
  const name = text(v.name, '', 80)
  check(/^[\p{L}\p{N}_.-]+$/u.test(name), 'Invalid agent name', 'invalidName')
  const url = httpURL(text(v.url, '', 2048)).href.replace(/\/+$/, '')
  return {
    ...common({ ...v, enabled: v.enabled !== false }, 120, ref),
    id,
    name,
    url,
  }
}

export function secretPatterns(secrets) {
  const seen = new Set()
  const patterns = new Set()
  for (const token of secrets) {
    if (typeof token !== 'string' || !token || seen.has(token)) continue
    seen.add(token)
    patterns.add(token)
    patterns.add(JSON.stringify(token).slice(1, -1))
    patterns.add(encodeURIComponent(token))
    const raw = Buffer.from(token)
    patterns.add(raw.toString('base64'))
    patterns.add(raw.toString('base64url'))
  }
  if (!patterns.size) return []
  return [...patterns].sort((a, b) => b.length - a.length)
}
export function assertPublic(values, secrets) {
  assertNoSecretPatterns(values, secretPatterns(secrets))
}
export function assertNoSecretPatterns(values, patterns) {
  if (!patterns.length) return
  for (const value of values) {
    if (typeof value === 'string' && value && patterns.some(p => value.includes(p)))
      throw new PublicError('A public field contains a credential', 'secretConflict')
  }
}
function diskConfig(path) {
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}
function profileLabel(dir) {
  return basename(dir)
    .replace(/[^a-z0-9]/gi, '_')
    .slice(0, 24)
    .toUpperCase()
}
function fingerprint(value, length = 8) {
  return createHash('sha256').update(value).digest('hex').slice(0, length).toUpperCase()
}
export function profileNamespace(ctx, dir) {
  dir = resolve(service(ctx, 'profileContext')?.dir ?? dir ?? profileDir())
  // Keep the full namespace stable for session IDs and existing credential references.
  return `DSH_A2A_${profileLabel(dir)}_${fingerprint(dir, 32)}`
}
function credentialError() {
  return new PublicError('DSH credential service unavailable or update failed', 'credentials')
}
async function change(service, ref, value) {
  try {
    const result = value ? await service.set(ref, value) : await service.unset(ref)
    if (result === false || result?.ok === false) throw credentialError()
  } catch {
    throw credentialError()
  }
}
function snapshot(server, agents, tokens) {
  const project = entry => ({ ...entry, hasToken: Boolean(tokens.get(entry.tokenRef)) })
  return { server: project(server), agents: agents.map(project) }
}
export class Settings {
  pending = Promise.resolve()
  uncertain = false
  constructor(ctx, dir, env = process.env) {
    this.ctx = ctx
    this.env = env
    this.dir = resolve(service(ctx, 'profileContext')?.dir ?? dir ?? profileDir())
    this.path = join(this.dir, 'dsh-a2a.json')
    const label = profileLabel(this.dir)
    const dirHash = fingerprint(this.dir, 32)
    this.prefix = `DSH_A2A_${label}_${dirHash}`
    this.refPrefix = `DSH_A2A_${label.slice(0, 12)}_${dirHash.slice(0, 8)}`
    let saved = {}
    try {
      saved = JSON.parse(readFileSync(this.path, 'utf8'))
    } catch (error) {
      if (error.code !== 'ENOENT') throw new PublicError('Cannot load dsh-a2a.json')
    }
    this.server = serverConfig(saved.server ?? {}, this.dir, this.ref(null, saved.server?.tokenRef))
    this.agents = (saved.agents ?? []).map(v => agentConfig(v, v.id, this.ref(v.id, v.tokenRef)))
  }
  // Accept only references scoped to this profile and this specific connection.
  // Ordinary edits preserve both the original base and its versioned form verbatim.
  ref(id, saved, rotate = false) {
    const owner = id ? fingerprint(`${this.prefix}:${id}`) : 'SERVER'
    const base = `${this.refPrefix}_${owner}_`
    if (rotate) return base + randomUUID().slice(0, 8).toUpperCase()
    if (typeof saved === 'string') {
      const legacy = `${this.prefix}_${id ? id.replaceAll('-', '').toUpperCase() : 'SERVER'}_TOKEN`
      if (
        saved === legacy ||
        (saved.startsWith(legacy + '_') && /^[0-9A-F]{32}$/.test(saved.slice(legacy.length + 1)))
      )
        return saved
      if (saved.startsWith(base) && /^[0-9A-F]{8}$/.test(saved.slice(base.length))) return saved
    }
    // An unsaved server needs a stable name for environment-only startup.
    return base + fingerprint(`initial:${this.prefix}:${id}`)
  }
  async unusedRef(id) {
    const active = new Set([this.server, ...this.agents].map(entry => entry.tokenRef))
    for (let attempt = 0; attempt < 8; attempt++) {
      const candidate = this.ref(id, undefined, true)
      if (!active.has(candidate) && !(await this.readSecret(candidate))) return candidate
    }
    throw credentialError()
  }
  async lookup(ref) {
    try {
      const backend = service(this.ctx, 'credentials')
      const resolved = await backend?.resolve(ref)
      if (resolved?.ok === false) throw credentialError()
      if (resolved?.value?.trim())
        return {
          value: resolved.value.trim(),
          stored: resolved.source === 'file',
        }
      return { value: this.env[ref]?.trim() || '', stored: false }
    } catch {
      throw credentialError()
    }
  }
  async readSecret(ref) {
    return (await this.lookup(ref)).value
  }
  async secret(entry) {
    const barrier = this.pending
    await barrier
    if (this.uncertain) throw credentialError()
    const token = await this.readSecret(entry.tokenRef)
    if (barrier !== this.pending) return this.secret(entry)
    // A stale caller must retry, not silently use a replacement URL or an empty token.
    if (entry !== this.server && !this.agents.includes(entry)) throw credentialError()
    return token
  }
  async secrets() {
    const barrier = this.pending
    await barrier
    if (this.uncertain) throw credentialError()
    const values = await Promise.all([this.server, ...this.agents].map(entry => this.readSecret(entry.tokenRef)))
    if (barrier !== this.pending) return this.secrets()
    return values
  }
  async snapshot(project = view => view) {
    const barrier = this.pending
    await barrier
    if (this.uncertain) throw credentialError()
    const { server, agents } = this
    const entries = [server, ...agents]
    const values = await Promise.all(entries.map(entry => this.readSecret(entry.tokenRef)))
    if (barrier !== this.pending) return this.snapshot(project)
    const tokens = new Map(entries.map((entry, i) => [entry.tokenRef, values[i]]))
    return project(snapshot(server, agents, tokens), values)
  }
  update(input, prepare = () => {}, activate = () => {}, project = view => view) {
    const operation = this.pending.then(async () => {
      if (this.uncertain) throw credentialError()
      const receipt = await this.commit(input, prepare, project)
      // Bind the new runtime policy before allowing credential reads to proceed.
      await activate()
      return receipt
    })
    this.pending = operation.then(
      () => {},
      () => {},
    )
    // Retirement is garbage collection, never a reason to reverse a published policy.
    return operation.then(async ({ retire, view }) => {
      try {
        await retire?.()
      } catch {
        this.cleanupWarning = true
      }
      return view
    })
  }
  async commit({ action, value, token, clearToken }, prepare, project) {
    check(value && typeof value === 'object' && !Array.isArray(value))
    const inbound = action === 'server',
      deleting = action === 'delete'
    check(inbound || deleting || action === 'agent')
    const supplied = text(token, '', 8192)
    check(!supplied || clearToken !== true, 'Cannot set and clear a token together', 'tokenClearConflict')
    const old = inbound ? this.server : this.agents.find(a => a.id === value.id)
    check(old || (!value.id && !deleting && this.agents.length < 64), 'Unknown agent or agent limit reached')
    const id = inbound ? null : (old?.id ?? randomUUID())
    const ref = old?.tokenRef ?? (await this.unusedRef(id))
    const entry = inbound
      ? serverConfig({ ...old, ...value }, this.dir, ref)
      : deleting
        ? old
        : agentConfig({ ...old, ...value }, id, ref)
    const agents = this.agents.filter(a => a.id !== id)
    if (!inbound && !deleting) {
      check(!agents.some(a => a.name === entry.name), 'Duplicate agent name', 'duplicate')
      agents.push(entry)
    }
    const server = inbound ? entry : this.server
    const remove = deleting || clearToken === true
    check(!supplied || (!remove && /^[\x21-\x7e]+$/.test(supplied)), 'Invalid token')
    const { value: oldToken, stored } = old ? await this.lookup(ref) : { value: '', stored: false }
    if (!inbound && !remove) checkTokenTransport(httpURL(entry.url), supplied || oldToken)
    const moved = old && !inbound && !deleting && old.url !== entry.url
    if (moved && oldToken && !remove)
      check(supplied, 'Changing address requires a new token or a new agent', 'origin')
    if (inbound && entry.enabled) {
      check(
        !remove && (supplied || oldToken),
        'Bearer token required before enabling inbound A2A',
        'required',
      )
    }
    const rotate = Boolean(supplied || remove || moved)
    if (old && rotate && !deleting) entry.tokenRef = await this.unusedRef(id)
    const backend = service(this.ctx, 'credentials')
    if (supplied)
      check(backend?.set && backend?.unset && backend?.resolve, 'DSH credentials unavailable', 'credentials')
    // Build the response from this transaction's exact references. The new key
    // is verified below before rename; no second credential read after activation.
    const tokens = new Map([[ref, oldToken]])
    await Promise.all(
      [this.server, ...this.agents].map(async item => {
        if (item.tokenRef !== ref) tokens.set(item.tokenRef, await this.readSecret(item.tokenRef))
      }),
    )
    if (rotate && !deleting) tokens.set(entry.tokenRef, supplied)
    const secrets = [...tokens.values()]
    assertPublic(
      [
        server.tokenRef,
        server.name,
        server.description,
        ...server.skills,
        server.workspace,
        server.publicUrl,
        server.provider,
        server.model,
        ...agents.flatMap(a => [a.id, a.tokenRef, a.name, a.url]),
      ],
      secrets,
    )
    const view = project(snapshot(server, agents, tokens), secrets)
    if (inbound && entry.enabled) mkdirSync(entry.workspace, { recursive: true, mode: 0o700 })
    const data = JSON.stringify({ server, agents }, null, 2) + '\n'
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    const before = diskConfig(this.path)
    const temp = `${this.path}.${randomUUID()}`
    let staged = false
    try {
      writeFileSync(temp, data, { mode: 0o600, flag: 'wx' })
      if (inbound && entry.enabled) prepare()
      if (supplied) {
        staged = true
        await change(backend, entry.tokenRef, supplied)
        if ((await this.readSecret(entry.tokenRef)) !== supplied) throw credentialError()
      }
      // The rename is the only commit point. Never roll it back after publication.
      try {
        fs.renameSync(temp, this.path)
      } catch (error) {
        let actual
        try {
          actual = diskConfig(this.path)
        } catch {
          /* unreadable is not proof of rollback */
        }
        if (actual !== data) {
          this.uncertain = actual !== before
          throw error
        }
      }
    } catch (error) {
      if (staged && !this.uncertain && (await this.lookup(entry.tokenRef)).stored)
        await change(backend, entry.tokenRef, null)
      throw error
    } finally {
      try {
        fs.rmSync(temp, { force: true })
      } catch {
        this.cleanupWarning = true
      }
    }
    this.server = server
    this.agents = agents
    const retire = async () => {
      await change(backend, ref, null)
      if ((await this.lookup(ref)).stored) throw credentialError()
    }
    return { view, retire: rotate && stored && old ? retire : undefined }
  }
}
