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
const permissionModes = ['safe', 'full']
const advancedErrors = new Set(['dirError', 'urlError', 'invalid', 'secretConflict'])
const defaultPeer = { enabled: true, timeoutSeconds: 120 }
function knownMode(mode) {
  return permissionModes.includes(mode)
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
    const {
      Button, Checkbox, Input, Menu, Modal, Tag, Tooltip, writeClipboard,
      IconCheckOutlineRegular, IconChevronDownOutlineRegular, IconChevronRightOutlineRegular, IconCloseOutlineRegular,
      IconCopyOutlineRegular, IconEditOutlineRegular, IconInfoOutlineRegular, IconLinkOutlineRegular, IconPlusOutlineRegular,
      IconRefreshOutlineRegular, IconSaveOutlineRegular, IconTrashOutlineRegular,
    } = require('@deepseek-ai/dsh-client-ui-primitives')
    const actionIcons = {
      refresh: IconRefreshOutlineRegular,
      add: IconPlusOutlineRegular,
      edit: IconEditOutlineRegular,
      test: IconLinkOutlineRegular,
      remove: IconTrashOutlineRegular,
    }
    const {
      useState, useEffect, useRef, useId, useCallback, useMemo, useLayoutEffect, useSyncExternalStore,
    } = React
    function CopyValue({ label, value, t }) {
      const [feedback, setFeedback] = useState('')
      const code = useRef(null)
      const copyLabel = t(feedback === 'copied' ? 'copied' : 'copy')
      useEffect(() => {
        if (!feedback) return
        const timer = setTimeout(() => setFeedback(''), 1800)
        return () => clearTimeout(timer)
      }, [feedback])
      async function copy() {
        try {
          if (navigator.clipboard?.writeText) {
            if (!(await writeClipboard(value))) throw new Error()
          } else {
            // HTTP LAN origins may not expose the async Clipboard API.
            const selection = window.getSelection()
            selection.selectAllChildren(code.current)
            if (!document.execCommand?.('copy')) throw new Error()
            selection.removeAllRanges()
          }
          setFeedback('copied')
        } catch {
          if (code.current) window.getSelection()?.selectAllChildren(code.current)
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
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="a2a-outline"
            icon={feedback === 'copied' ? <IconCheckOutlineRegular /> : <IconCopyOutlineRegular />}
            onClick={copy}
            aria-label={`${copyLabel} · ${t(label)}`}
            aria-live="polite"
          >
            {copyLabel}
          </Button>
          {feedback === 'copyFailed' && (
            <span role="alert" className="a2a-alert">
              {t(feedback)}
            </span>
          )}
        </div>
      )
    }
    function FullModeHint({ t, iconOnly = false, disabled = false }) {
      const [label, restriction] = t('full').split(' · ')
      const trigger = useRef(null)
      const [dismissing, setDismissing] = useState(false)
      useEffect(() => {
        if (disabled) return
        // The fixed portal tracks resize but not scrolling. Ignore other panes and the bubble itself.
        function onScroll({ target }) {
          const button = trigger.current
          if (!button?.hasAttribute('aria-describedby')) return
          if (target === window || target.contains(button)) setDismissing(true)
        }
        window.addEventListener('scroll', onScroll, { capture: true, passive: true })
        return () => window.removeEventListener('scroll', onScroll, true)
      }, [disabled])
      // One disabled render clears DSH's pin without replacing or blurring the button.
      useEffect(() => {
        if (dismissing) setDismissing(false)
      }, [dismissing])
      return (
        <>
          <Tooltip
            label={t('fullHint')}
            side={iconOnly ? 'top' : 'bottom'}
            gap={4}
            maxWidth={285}
            portal
            openOnClick
            disabled={disabled || dismissing}
          >
            <button
              ref={trigger}
              type="button"
              className="a2a-full-hint"
              aria-label={iconOnly ? t('aboutFull') : undefined}
              onClick={event => event.stopPropagation()}
            >
              {!iconOnly && label}
              <IconInfoOutlineRegular size={14} aria-hidden />
            </button>
          </Tooltip>
          {!iconOnly && ` · ${restriction}`}
        </>
      )
    }
    function Permissions({ mode, onChange, disabled, t }) {
      const [open, setOpen] = useState(false)
      const trigger = useRef(null)
      const rows = useRef([])
      const id = useId()
      const valid = knownMode(mode)
      const value = t(valid ? mode : 'unknownMode')
      const close = useCallback((restoreFocus = true) => {
        setOpen(false)
        if (restoreFocus) trigger.current?.focus({ preventScroll: true })
      }, [])
      useEffect(() => {
        if (!open || disabled) return
        // After a width reflow the anchored menu can overlap its trigger. Cancel without selecting a row.
        const width = window.innerWidth
        function onResize() {
          if (window.innerWidth !== width) close(rows.current.includes(document.activeElement))
        }
        window.addEventListener('resize', onResize)
        return () => window.removeEventListener('resize', onResize)
      }, [open, disabled, close])
      function navigate(event, index) {
        if (event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return
        if (event.key === 'Enter' && event.repeat) event.preventDefault()
        if (event.currentTarget === trigger.current) {
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault()
            setOpen(true)
          }
          return
        }
        if (event.key === 'Tab') {
          // Menu normally confirms on Tab. Leave from the trigger in native form order instead.
          event.stopPropagation()
          close()
          return
        }
        const count = permissionModes.length
        const next = {
          ArrowDown: (index + 1) % count,
          ArrowUp: (index + count - 1) % count,
          Home: 0,
          End: count - 1,
        }[event.key]
        if (typeof next !== 'number') return
        event.stopPropagation()
        event.preventDefault()
        rows.current[next]?.focus()
      }
      return (
        <div className="a2a-field">
          <div className="a2a-mode-title">
            <label htmlFor={id}>{t('mode')}</label>
            {mode === 'full' && <FullModeHint t={t} iconOnly disabled={open || disabled} />}
          </div>
          {/* Buttons do not participate in native form validation. Keep an unknown mode invalid. */}
          {!valid && (
            <input
              hidden
              type="checkbox"
              required
              onInvalid={event => {
                event.preventDefault()
                trigger.current?.focus()
              }}
            />
          )}
          <Menu
            open={open && !disabled}
            portal
            minWidthFromAnchor
            listClassName="a2a-mode-menu"
            autoFocus={false}
            onClose={() => setOpen(false)}
            returnFocus={() => trigger.current}
            anchor={
              <Button
                id={id}
                ref={trigger}
                type="button"
                variant="outline"
                className="a2a-mode"
                disabled={disabled}
                aria-label={`${t('mode')}: ${value}`}
                aria-invalid={!valid}
                aria-haspopup="menu"
                aria-expanded={open && !disabled}
                onKeyDown={navigate}
                onClick={() => setOpen(!open)}
              >
                <span>{value}</span>
                <IconChevronDownOutlineRegular className="a2a-select-arrow" size={16} aria-hidden />
              </Button>
            }
          >
            <div role="group" aria-label={t('mode')} className="a2a-mode-options">
              {permissionModes.map((option, index) => (
                <Button
                  key={option}
                  ref={node => { rows.current[index] = node }}
                  type="button"
                  variant="ghost"
                  role="menuitemradio"
                  aria-checked={option === mode}
                  autoFocus={valid ? option === mode : index === 0}
                  tabIndex={-1}
                  disabled={disabled}
                  onKeyDown={event => navigate(event, index)}
                  onClick={() => {
                    if (option !== mode) onChange(option)
                    close()
                  }}
                >
                  <span>
                    {t(option)}
                    {option === 'full' && <small>{t('choiceRisk')}</small>}
                  </span>
                  {option === mode && <IconCheckOutlineRegular size={14} aria-hidden />}
                </Button>
              ))}
            </div>
          </Menu>
        </div>
      )
    }
    function Editor({ entry, inbound = false, t, onSave, onCancel, busy, error }) {
      const [mode, setMode] = useState(knownMode(entry.mode) ? entry.mode : '')
      const [enabled, setEnabled] = useState(Boolean(entry.enabled))
      const [clear, setClear] = useState(false)
      const password = useRef(null)
      const tokenId = useId()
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
        if (advanced.current && advancedErrors.has(error)) advanced.current.open = true
        actions.current?.scrollIntoView?.({ block: 'nearest' })
      }, [error])
      const field = (key, props = {}) => (
        <label className="a2a-field">
          {t(key)}
          <Input className="a2a-input" name={key} defaultValue={entry[key] ?? ''} {...props} />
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
          enabled,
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
            <Checkbox
              label={t(inbound ? 'turnOn' : 'enabled')}
              checked={enabled}
              onChange={setEnabled}
              disabled={busy}
            />
            {inbound ? (
              <>
                <Permissions mode={mode} onChange={setMode} disabled={busy} t={t} />
                {(!knownMode(mode) || !knownMode(entry.mode)) && (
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
                <Input
                  className="a2a-input a2a-secret"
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
                  <Button
                    variant="outline"
                    className="a2a-outline"
                    size="sm"
                    type="button"
                    onClick={() => {
                      if (!clear) password.current.value = ''
                      setClear(!clear)
                    }}
                  >
                    {t(clear ? 'undo' : 'clear')}
                  </Button>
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
                  <div className="a2a-grid a2a-model-pair">
                    {field('provider', { placeholder: t('default') })}
                    {field('model', { placeholder: t('default') })}
                  </div>
                  {field('publicUrl', { type: 'url', placeholder: t('default') })}
                  <label className="a2a-field">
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
              <Button size="sm" variant="outline" className="a2a-outline" type="button" onClick={onCancel}>
                {t('cancel')}
              </Button>
              <Button
                size="sm"
                variant="primary"
                icon={<IconSaveOutlineRegular />}
                type="submit"
                disabled={busy || (inbound && !knownMode(mode))}
              >
                {t('save')}
              </Button>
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
      useLayoutEffect(() => {
        // The native top layer avoids clipping inside the plugin detail page.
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
              <Button size="sm" icon={<IconCloseOutlineRegular />} onClick={close}>
                {t('close')}
              </Button>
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
                          <li key={key}>
                            <Tag>{t(key)}</Tag>
                          </li>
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
                            <Tag tone="neutral">{name}</Tag>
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
      const language = useSyncExternalStore(
        useCallback(fn => locale.subscribe?.(fn) ?? (() => {}), [locale]),
        () => locale.getSnapshot?.()?.active || 'en',
      )
      const [data, setData] = useState(null)
      const [editing, edit] = useState(null)
      const [pendingDelete, setPendingDelete] = useState(null)
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const [results, setResults] = useState({})
      const [selectedId, select] = useState(null)
      const selected = selectedId ? data?.agents.find(peer => peer.id === selectedId) : null
      const lastInboundAt = useMemo(
        () => (data?.lastInbound ? new Date(data.lastInbound.at).toLocaleString(language) : ''),
        [data?.lastInbound?.at, language],
      )
      const close = useCallback(() => select(null), [])
      function cacheResult(peer, result) {
        setResults(prev => ({ ...prev, [peer.id]: result }))
      }
      const active = useRef(null)
      async function run(payload = { action: 'get' }) {
        if (active.current) return
        const controller = new AbortController()
        active.current = controller
        // Confirmation belongs to this exact snapshot, never to a reused id after refresh.
        setPendingDelete(null)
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
        setPendingDelete(null)
        edit(value)
        setError('')
      }
      const disabled = busy || !!editing
      function action(key, handler) {
        const Icon = actionIcons[key]
        return (
          <Button
            size="sm"
            variant={key === 'add' ? 'primary' : 'outline'}
            icon={Icon && <Icon size={16} />}
            disabled={disabled || (!data && key !== 'refresh')}
            className={key === 'add' ? undefined : key === 'remove' ? 'a2a-outline a2a-danger' : 'a2a-outline'}
            aria-haspopup={key === 'remove' ? 'dialog' : undefined}
            onClick={handler}
          >
            {t(key)}
          </Button>
        )
      }
      function peerBadge(peer, result) {
        if (!result) {
          return (
            <Tag className="a2a-badge" tone={peer.enabled ? 'success' : 'neutral'}>
              {t(peer.enabled ? 'enabled' : 'disabled')}
            </Tag>
          )
        }
        const count = result.skills?.length || 0
        const amount = count === 1 ? t('oneSkill') : t('skillCount').replace('#', count)
        const label = result.online ? `${t('online')} · ${amount}` : t('testFailed')
        const hint = result.online ? t('viewSkills') : `${t('viewError')} · ${failureText(result, t)}`
        return (
          <Tooltip label={hint} side="top" portal>
            <Button
              size="sm"
              variant="outline"
              className={`a2a-badge ${result.online ? 'a2a-up' : 'a2a-alert'}`}
              disabled={disabled || !!pendingDelete}
              aria-haspopup="dialog"
              onClick={() => select(peer.id)}
            >
              <span>{label}</span>
              <IconChevronRightOutlineRegular size={14} />
            </Button>
          </Tooltip>
        )
      }
      const editor = (entry, inbound = false) => (
        <Editor {...{ entry, inbound, t, busy, error }} onSave={run} onCancel={() => change(null)} />
      )
      return (
        <div className="wc-a2a" lang={language}>
          <div className="a2a-row a2a-toolbar">
            <h3>{t('outbound')}</h3>
            <div className="a2a-actions">
              <Tooltip label={t('refreshAll')} side="top" portal>
                {action('refresh', () => run())}
              </Tooltip>
              {action('add', () => change('new'))}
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
              {editing === 'new' && editor(defaultPeer)}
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
                          {action('remove', () => setPendingDelete(current => current ?? a))}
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
                      <Tag
                        className="a2a-badge"
                        tone={!data.server.enabled ? 'neutral' : data.online ? 'success' : 'warning'}
                      >
                        {t(!data.server.enabled ? 'serverDisabled' : data.online ? 'online' : 'offline')}
                      </Tag>
                    </div>
                    <span>
                      {t('mode')} ·{' '}
                      {data.server.mode === 'full'
                        ? <FullModeHint t={t} />
                        : t(knownMode(data.server.mode) ? data.server.mode : 'unknownMode')}
                    </span>
                    {!knownMode(data.server.mode) && <span className="a2a-warning">{t('fullWarning')}</span>}
                    <span>
                      {t('last')} ·{' '}
                      {data.lastInbound ? `${data.lastInbound.address} · ${lastInboundAt}` : t('never')}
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
              {pendingDelete && data.agents.includes(pendingDelete) && (
                <Modal
                  open
                  title={t('confirm')}
                  tone="warning"
                  closeLabel={t('close')}
                  onClose={() => setPendingDelete(null)}
                  className="a2a-confirm"
                  footer={
                    <>
                      <Button variant="outline" data-modal-autofocus onClick={() => setPendingDelete(null)}>
                        {t('cancel')}
                      </Button>
                      <Button
                        variant="outline"
                        className="a2a-danger"
                        icon={<IconTrashOutlineRegular />}
                        disabled={disabled}
                        onClick={() => run({ action: 'delete', value: { id: pendingDelete.id } })}
                      >
                        {t('remove')}
                      </Button>
                    </>
                  }
                >
                  <div className="a2a-confirm-peer">
                    <strong>{pendingDelete.name}</strong>
                    <div>{pendingDelete.url}</div>
                  </div>
                </Modal>
              )}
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
        const name = 'plugins.bundle.config'
        ctx.effect(
          () =>
            ctx.slots.inject(name, () =>
              ctx.slots.register({ name, key: id }, ({ view }) =>
                view === 'page' ? <Settings t={t} locale={ctx.locale} /> : null,
              ),
            ),
          `dsh-a2a: ${name}`,
        )
      },
    }
  },
})
