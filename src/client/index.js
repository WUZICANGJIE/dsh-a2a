import en from '../../locale/en.json'
import zh from '../../locale/zh.json'
import css from './styles.css'

const id = '@wuzicangjie/dsh-a2a'
const errorKeys = new Set([
  'required',
  'committed',
  'uncertain',
  'secretConflict',
  'credentials',
  'origin',
  'conflict',
  'httpsRequired',
  'tokenClearConflict',
  'duplicate',
  'invalidName',
  'crossError',
  'dirError',
  'urlError',
  'invalid',
  'cardHttp',
  'cardUnreachable',
  'cardTimeout',
  'cardRedirect',
  'invalidCard',
  'tooLarge',
])
function knownMode(mode) {
  return mode === 'safe' || mode === 'full'
}
function errorKey(code) {
  return errorKeys.has(code) ? code : 'failed'
}
async function request(payload, signal) {
  const res = await fetch('/dsh-a2a/api', {
    method: 'POST',
    credentials: 'same-origin',
    redirect: 'error',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    signal,
  })
  const data = await res.json()
  if (!res.ok) {
    const error = new Error(errorKey(data.code))
    // Never render arbitrary response text as a diagnostic.
    if (data.code === 'cardHttp' && typeof data.error === 'string' && /^HTTP [1-5]\d\d$/.test(data.error))
      error.http = data.error
    throw error
  }
  return data
}

window.__ModuleLoader__.load({
  id,
  factory(require) {
    const React = require('react')
    const { useState, useEffect, useRef } = React
    function Icon() {
      return (
        <svg
          width="18"
          height="18"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M3 7h18l-4-4m4 4-4 4M21 17H3l4 4m-4-4 4-4" />
        </svg>
      )
    }
    function CopyValue({ label, value, t }) {
      const [feedback, setFeedback] = useState('')
      const code = useRef(null)
      useEffect(() => {
        if (!feedback) return
        const timer = setTimeout(() => setFeedback(''), 1800)
        return () => clearTimeout(timer)
      }, [feedback])
      async function copy() {
        try {
          if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(value)
          else {
            // HTTP LAN origins may not expose the async Clipboard API.
            const selection = window.getSelection()
            selection.selectAllChildren(code.current)
            if (!document.execCommand?.('copy')) throw new Error()
            selection.removeAllRanges()
          }
          setFeedback('copied')
        } catch {
          setFeedback('copyFailed')
        }
      }
      return (
        <div className="a2a-copy">
          <code
            ref={code}
            tabIndex={0}
            aria-label={t(label)}
            title={label === 'envVariable' ? value : undefined}
          >
            {value}
          </code>
          <button type="button" onClick={copy} aria-label={`${t('copy')} · ${t(label)}`} aria-live="polite">
            {t(feedback === 'copied' ? 'copied' : 'copy')}
          </button>
          {feedback === 'copyFailed' && (
            <span role="alert" className="a2a-alert">
              {t(feedback)}
            </span>
          )}
        </div>
      )
    }
    function Editor({ entry, inbound = false, t, onSave, onCancel, busy, error }) {
      const [mode, setMode] = useState(knownMode(entry.mode) ? entry.mode : '')
      const [clear, setClear] = useState(false)
      const password = useRef(null)
      const tokenId = React.useId()
      const advanced = useRef(null)
      const actions = useRef(null)
      const customized =
        entry.customWorkspace ||
        entry.provider ||
        entry.model ||
        entry.publicUrl ||
        entry.skills?.length ||
        entry.timeoutSeconds !== 1800
      useEffect(() => {
        if (!error) return
        if (advanced.current && ['dirError', 'urlError', 'invalid', 'secretConflict'].includes(error))
          advanced.current.open = true
        actions.current?.scrollIntoView?.({ block: 'nearest' })
      }, [error])
      const field = (key, props = {}) => (
        <label>
          {t(key)}
          <input name={key} defaultValue={entry[key] ?? ''} {...props} />
        </label>
      )
      const timeout = field('timeout', {
        type: 'number',
        min: 1,
        max: 86400,
        required: true,
        defaultValue: entry.timeoutSeconds,
      })
      const name = field('name', { required: true, maxLength: inbound ? 256 : 80 })
      function submit(event) {
        event.preventDefault()
        if (inbound && !knownMode(mode)) return
        const form = new FormData(event.currentTarget)
        const value = {
          id: entry.id,
          name: form.get('name'),
          enabled: form.has('enabled'),
          timeoutSeconds: Number(form.get('timeout')),
        }
        if (inbound) {
          for (const key of ['description', 'workspace', 'provider', 'model', 'publicUrl'])
            value[key] = form.get(key)
          value.mode = mode
          value.skills = form
            .get('skills')
            .split('\n')
            .map(s => s.trim())
            .filter(Boolean)
        } else {
          value.url = form.get('url')
        }
        const token = form.get('token') ?? ''
        onSave({
          action: inbound ? 'server' : 'agent',
          value,
          token,
          clearToken: clear && !token,
        })
      }
      return (
        <form onSubmit={submit} autoComplete="off">
          <fieldset disabled={busy}>
            <label className="a2a-toggle">
              <input name="enabled" type="checkbox" defaultChecked={entry.enabled} />
              {t(inbound ? 'turnOn' : 'enabled')}
            </label>
            {inbound ? (
              <>
                <label>
                  {t('mode')}
                  <select required value={mode} onChange={e => setMode(e.target.value)}>
                    {!knownMode(mode) && (
                      <option disabled value="">
                        {t('unknownMode')}
                      </option>
                    )}
                    <option value="safe">{t('safe')}</option>
                    <option value="full">{t('full')}</option>
                  </select>
                </label>
                {(mode !== 'safe' || entry.mode !== 'safe') && (
                  <span className="a2a-warning">{t('fullWarning')}</span>
                )}
                {name}
                {field('description')}
              </>
            ) : (
              <>
                <div className="a2a-grid">
                  {name}
                  {timeout}
                </div>
                {field('url', { type: 'url', required: true, placeholder: 'https://agent.example.com' })}
              </>
            )}
            <div className="a2a-token">
              <label htmlFor={tokenId}>{t('token')}</label>
              <div className="a2a-token-row">
                <input
                  id={tokenId}
                  ref={password}
                  name="token"
                  type="password"
                  autoComplete="new-password"
                  placeholder={clear ? t('pendingClear') : entry.hasToken ? t('saved') : ''}
                  onClick={() => setClear(false)}
                  onInput={event => {
                    if (event.currentTarget.value) setClear(false)
                  }}
                />
                {entry.hasToken && (
                  <button
                    type="button"
                    onClick={() => {
                      if (!clear) password.current.value = ''
                      setClear(!clear)
                    }}
                  >
                    {t(clear ? 'undo' : 'clear')}
                  </button>
                )}
              </div>
            </div>
            {entry.tokenRef ? (
              <details className="a2a-env">
                <summary>{t('envVariable')}</summary>
                <CopyValue label="envVariable" value={entry.tokenRef} t={t} />
                <span>{t('storage')}</span>
              </details>
            ) : (
              <span>{t('envAfterSave')}</span>
            )}
            {inbound && (
              <details
                className="a2a-advanced"
                ref={advanced}
                open={Boolean(customized)}
                onInvalidCapture={event => {
                  event.currentTarget.open = true
                }}
              >
                <summary>{t('advanced')}</summary>
                <div className="a2a-fields">
                  {timeout}
                  {field('workspace')}
                  <div className="a2a-grid">
                    {field('provider', { placeholder: t('default') })}
                    {field('model', { placeholder: t('default') })}
                  </div>
                  {field('publicUrl', { type: 'url', placeholder: t('default') })}
                  <label>
                    {t('skills')}
                    <textarea name="skills" rows="3" defaultValue={entry.skills.join('\n')} />
                  </label>
                </div>
              </details>
            )}
            <div className="a2a-actions" ref={actions}>
              {error && (
                <div className="a2a-alert" role="alert">
                  {t(error)}
                </div>
              )}
              <button type="button" onClick={onCancel}>
                {t('cancel')}
              </button>
              <button className="a2a-primary" disabled={inbound && !knownMode(mode)}>
                {t('save')}
              </button>
            </div>
          </fieldset>
        </form>
      )
    }
    function failureText(result, t) {
      const reason = t(result.error || 'cardUnreachable')
      return result.http ? `${reason} (${result.http})` : reason
    }
    function Details({ peer, result, t, close }) {
      const ref = useRef(null)
      React.useLayoutEffect(() => {
        // The native top layer avoids the settings pane's containment and scroll clipping.
        const dialog = ref.current
        dialog.showModal()
        const escape = event => {
          if (event.key !== 'Escape') return
          event.preventDefault()
          event.stopPropagation()
          close()
        }
        window.addEventListener('keydown', escape, true)
        return () => {
          window.removeEventListener('keydown', escape, true)
          dialog.close()
        }
      }, [close])
      const skills = result.skills || []
      const capabilities = result.capabilities || []
      return (
        <dialog
          ref={ref}
          className="a2a-drawer"
          aria-label={t('details')}
          onCancel={close}
          onClick={event => {
            if (event.target === event.currentTarget) close()
          }}
        >
          <div className="a2a-panel">
            <div className="a2a-row">
              <h3>{t('details')}</h3>
              <button type="button" onClick={close}>
                {t('close')}
              </button>
            </div>
            <div className="a2a-scroll">
              <div className="a2a-identity">
                <strong>{result.remoteName || peer.name}</strong>
                <span>{peer.url}</span>
              </div>
              {!result.online ? (
                <div role="alert" className="a2a-alert">
                  {failureText(result, t)}
                </div>
              ) : (
                <>
                  {result.description && <p>{result.description}</p>}
                  <div>
                    <h4>{t('protocolCapabilities')}</h4>
                    {capabilities.length ? (
                      <ul className="a2a-tags">
                        {capabilities.map(key => (
                          <li key={key}>{t(key)}</li>
                        ))}
                      </ul>
                    ) : (
                      <span>{t('none')}</span>
                    )}
                  </div>
                  <div>
                    <h4>
                      {t('skillList')} <span>{skills.length}</span>
                    </h4>
                    {skills.length ? (
                      <ul className="a2a-tags a2a-skills">
                        {skills.map((name, i) => (
                          <li key={i} title={name}>
                            {name}
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <span>{t('none')}</span>
                    )}
                  </div>
                </>
              )}
            </div>
          </div>
        </dialog>
      )
    }
    function Settings({ t, locale }) {
      const language = React.useSyncExternalStore(
        React.useCallback(fn => locale.subscribe?.(fn) ?? (() => {}), [locale]),
        () => locale.getSnapshot?.()?.active || 'en',
      )
      const [data, setData] = useState(null)
      const [editing, edit] = useState(null)
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const [results, setResults] = useState({})
      const [selectedId, select] = useState(null)
      const selected = data?.agents.find(peer => peer.id === selectedId)
      const close = React.useCallback(() => select(null), [])
      function cacheResult(peer, result) {
        setResults(prev => ({ ...prev, [peer.id]: result }))
      }
      const active = useRef(null)
      async function run(payload = { action: 'get' }) {
        if (active.current) return
        const controller = new AbortController()
        active.current = controller
        setBusy(true)
        if (payload.action !== 'test') setError('')
        try {
          const next = await request(payload, controller.signal)
          if (controller.signal.aborted) return
          if (payload.action === 'test') cacheResult(payload.value, next)
          else {
            setData(next)
            edit(null)
            if (payload.action === 'get') setResults({})
            else if ((payload.action === 'agent' || payload.action === 'delete') && payload.value.id) {
              setResults(previous => {
                const remaining = { ...previous }
                delete remaining[payload.value.id]
                return remaining
              })
            }
          }
        } catch (e) {
          if (controller.signal.aborted) return
          if (payload.action === 'test') {
            const code = errorKey(e.message)
            cacheResult(payload.value, {
              online: false,
              error: code === 'failed' ? 'cardUnreachable' : code,
              http: e.http,
            })
            return
          }
          if (e.message === 'committed' || e.message === 'uncertain') {
            setData(null)
            edit(null)
          }
          setError(errorKey(e.message))
        } finally {
          if (active.current === controller) {
            active.current = null
            setBusy(false)
          }
        }
      }
      useEffect(() => {
        run()
        return () => {
          active.current?.abort()
          active.current = null
        }
      }, [])
      function change(value) {
        edit(value)
        setError('')
      }
      const disabled = busy || !!editing
      const action = (key, handler, primary = false) => (
        <button
          disabled={disabled || (!data && key !== 'refresh')}
          className={primary ? 'a2a-primary' : key === 'remove' ? 'a2a-danger' : ''}
          title={key === 'refresh' ? t('refreshAll') : undefined}
          onClick={handler}
        >
          {t(key)}
        </button>
      )
      function peerBadge(peer, result) {
        if (!result) return <span className="a2a-badge">{t(peer.enabled ? 'enabled' : 'disabled')}</span>
        const count = result.skills?.length || 0
        const amount = count === 1 ? t('oneSkill') : t('skillCount').replace('#', count)
        const label = result.online ? `${t('online')} · ${amount}` : t('testFailed')
        return (
          <button
            type="button"
            className={`a2a-badge ${result.online ? 'a2a-up' : 'a2a-alert'}`}
            disabled={disabled}
            title={result.online ? t('viewSkills') : `${t('viewError')} · ${failureText(result, t)}`}
            aria-haspopup="dialog"
            onClick={() => select(peer.id)}
          >
            {label}
          </button>
        )
      }
      const editor = (entry, inbound = false) => (
        <Editor {...{ entry, inbound, t, busy, error }} onSave={run} onCancel={() => change(null)} />
      )
      return (
        <div className="wc-a2a">
          <div className="a2a-row a2a-toolbar">
            <h3>{t('outbound')}</h3>
            <div className="a2a-actions">
              {action('refresh', () => run())}
              {action('add', () => change('new'), true)}
            </div>
          </div>
          {!data && busy && t('loading')}
          {error && !editing && (
            <div role="alert" className="a2a-alert">
              {t(error)}
            </div>
          )}
          {data && (
            <>
              {data.cleanupWarning && <span role="status">{t('cleanupWarning')}</span>}
              {editing === 'new' && editor({ enabled: true, timeoutSeconds: 120 })}
              {!data.agents.length && !editing && <span>{t('empty')}</span>}
              {data.agents.map(a => {
                const result = results[a.id]
                return (
                  <section key={a.id}>
                    {editing === a.id ? (
                      editor(a)
                    ) : (
                      <>
                        <div className="a2a-row">
                          <strong title={a.name}>{a.name}</strong>
                          {peerBadge(a, result)}
                        </div>
                        <span>{a.url}</span>
                        <div className="a2a-actions">
                          {action('test', () => run({ action: 'test', value: { id: a.id } }))}
                          {action('edit', () => change(a.id))}
                          {action('remove', () => {
                            if (window.confirm(t('confirm'))) run({ action: 'delete', value: { id: a.id } })
                          })}
                        </div>
                      </>
                    )}
                  </section>
                )
              })}
              <h3>{t('inbound')}</h3>
              <section>
                {editing === 'server' ? (
                  editor(data.server, true)
                ) : (
                  <>
                    <div className="a2a-row">
                      <strong title={data.server.name}>{data.server.name}</strong>
                      <span className={`a2a-badge ${data.online ? 'a2a-up' : ''}`}>
                        {t(!data.server.enabled ? 'serverDisabled' : data.online ? 'online' : 'offline')}
                      </span>
                    </div>
                    <span>
                      {t('mode')} · {t(knownMode(data.server.mode) ? data.server.mode : 'unknownMode')}
                    </span>
                    {data.server.mode !== 'safe' && <span className="a2a-warning">{t('fullWarning')}</span>}
                    <span>
                      {t('last')} ·{' '}
                      {data.lastInbound
                        ? `${data.lastInbound.address} · ${new Date(data.lastInbound.at).toLocaleString(language)}`
                        : t('never')}
                    </span>
                    {data.startupError && <div className="a2a-alert">{t(errorKey(data.startupError))}</div>}
                    {data.online &&
                      ['cardUrl', 'rpcUrl'].map(
                        key =>
                          data.server[key] && (
                            <div className="a2a-endpoint" key={data.server[key]}>
                              <span>{t(key)}</span>
                              <CopyValue label={key} value={data.server[key]} t={t} />
                            </div>
                          ),
                      )}
                    <div className="a2a-actions">{action('edit', () => change('server'))}</div>
                  </>
                )}
              </section>
              {selected && <Details peer={selected} result={results[selected.id]} t={t} close={close} />}
            </>
          )}
        </div>
      )
    }
    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register('dsh-a2a', { en: en.ui, zh: zh.ui }), 'dsh-a2a: translations')
        const t = ctx.locale.bind('dsh-a2a')
        ctx.effect(() => {
          const style = document.createElement('style')
          style.textContent = css
          document.head.append(style)
          return () => style.remove()
        }, 'dsh-a2a: styles')
        for (const [name, component] of [
          ['settings.section', () => <Settings t={t} locale={ctx.locale} />],
          ['settings.section.icon', Icon],
        ]) {
          ctx.effect(
            () =>
              ctx.slots.inject(name, () =>
                ctx.slots.register({ name, id: 'dsh-a2a', order: 80, label: () => t('section') }, component),
              ),
            `dsh-a2a: ${name}`,
          )
        }
      },
    }
  },
})
