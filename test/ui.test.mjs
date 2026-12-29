import { readFile } from 'node:fs/promises'
import test from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { createPortal } from 'react-dom'
import { createRoot } from 'react-dom/client'

// Host contracts used by the packed client. In particular, Button defaults to
// type=button, and a modal's footer is outside the settings form.
const h = React.createElement
const primitives = {
  Button: React.forwardRef(({ variant, size, icon, children, ...props }, ref) =>
    h('button', { type: 'button', ref, 'data-variant': variant, 'data-size': size, ...props }, icon, children),
  ),
  Input: React.forwardRef(({ className, ...props }, ref) =>
    h('span', { className, 'data-input': true }, h('input', { ref, ...props })),
  ),
  Checkbox: ({ label, checked, disabled, onChange }) =>
    h('label', null, h('input', {
      type: 'checkbox', checked, disabled, onChange: event => onChange(event.target.checked),
    }), label),
  Tag: ({ tone, className, children }) => h('span', { 'data-tone': tone, className }, children),
  Tooltip({ label, openOnClick, portal, disabled, children }) {
    // DSH associates the open bubble with its anchor and clears the pin when disabled.
    const id = React.useId()
    const [pinned, setPinned] = React.useState(false)
    React.useEffect(() => { if (disabled) setPinned(false) }, [disabled])
    const anchor = React.cloneElement(children, {
      'data-tooltip': label, 'data-open-on-click': openOnClick, 'data-portal': portal,
      'aria-describedby': pinned ? id : undefined,
      onClick(event) {
        children.props.onClick?.(event)
        if (openOnClick && !disabled) setPinned(!pinned)
      },
    })
    return h(React.Fragment, null, anchor,
      pinned && portal && createPortal(h('span', { id, role: 'tooltip' }, label), document.body),
    )
  },
  async writeClipboard(value) {
    try {
      await window.navigator.clipboard.writeText(value)
      return true
    } catch {
      return false
    }
  },
  Menu: ({ open, anchor, portal, minWidthFromAnchor, listClassName, children }) => h(React.Fragment, null, anchor,
    open && portal && createPortal(h('div', {
      role: 'menu', className: listClassName,
      'data-match-anchor-width': minWidthFromAnchor ? '' : undefined,
    }, children), document.body),
  ),
  IconCheckOutlineRegular: ({ size }) => h('svg', { width: size }),
  IconChevronDownOutlineRegular: ({ size, className }) =>
    h('svg', { width: size, height: size, className, 'aria-hidden': true, 'data-icon': 'dsw-icon-chevron-down-outline-regular' }),
  IconChevronRightOutlineRegular: () => h('svg'),
  IconCloseOutlineRegular: () => h('svg'),
  IconCopyOutlineRegular: () => h('svg'),
  IconEditOutlineRegular: () => h('svg'),
  IconInfoOutlineRegular: ({ size, ...props }) => h('svg', { width: size, 'data-icon': 'info', ...props }),
  IconLinkOutlineRegular: () => h('svg'),
  IconPlusOutlineRegular: () => h('svg'),
  IconRefreshOutlineRegular: () => h('svg'),
  IconSaveOutlineRegular: () => h('svg'),
  IconTrashOutlineRegular: () => h('svg'),
  Modal: ({ open, title, closeLabel, onClose, footer, children }) =>
    open && createPortal(
      h('div', { role: 'dialog', 'aria-modal': true, 'aria-label': title },
        title, h('button', { 'aria-label': closeLabel, onClick: onClose }), children, footer),
      document.body,
    ),
}

async function harness(t) {
  const dom = new JSDOM('<main></main>', { url: 'http://localhost/', runScripts: 'outside-only' })
  const { window } = dom
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true })
  // jsdom does not implement the browser's top layer or native dialog methods.
  window.HTMLDialogElement.prototype.showModal = function () {
    this.open = true
  }
  window.HTMLDialogElement.prototype.close = function () {
    this.open = false
  }
  let module,
    language = 'en',
    dictionaries
  window.__ModuleLoader__ = {
    load: m => {
      module = m
    },
  }
  window.eval(await readFile('client.js', 'utf8'))
  assert.equal(module.id, '@wuzicangjie/dsh-a2a')
  const plugin = module.factory(name => {
    if (name === '@deepseek-ai/dsh-client-ui-primitives') return primitives
    assert.equal(name, 'react')
    return React
  })
  const effects = [],
    slots = new Map(),
    subscribers = new Set(),
    injections = [],
    calls = []
  plugin.apply({
    effect: fn => effects.push(fn()),
    locale: {
      getSnapshot: () => ({ active: language }),
      subscribe: fn => {
        subscribers.add(fn)
        return () => subscribers.delete(fn)
      },
      register: (_, dict) => {
        dictionaries = dict
        return () => {}
      },
      bind: () => key => dictionaries[language][key],
    },
    slots: {
      inject: (name, fn) => {
        injections.push(name)
        return fn()
      },
      register: ({ name, key }, component) => {
        slots.set(name, { key, component })
        return () => slots.delete(name)
      },
    },
  })
  t.after(() => {
    effects.reverse().forEach(fn => fn())
    assert.equal(slots.size, 0)
    assert.equal(document.querySelector('style'), null)
    window.close()
    delete globalThis.document
    delete globalThis.window
  })
  const manifest = JSON.parse(await readFile('package.json', 'utf8'))
  assert.deepEqual(injections, ['plugins.bundle.config'])
  assert.deepEqual([...slots.keys()], ['plugins.bundle.config'])
  const config = slots.get('plugins.bundle.config')
  assert.equal(config.key, manifest.name)
  assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-plugin-manager'))
  assert.ok(!manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-settings'))
  assert.deepEqual(Object.keys(dictionaries.en).sort(), Object.keys(dictionaries.zh).sort())
  async function mount(locale, view = 'page') {
    language = locale
    const root = createRoot(document.querySelector('main'))
    await act(async () => root.render(React.createElement(config.component, { view })))
    return root
  }
  const setLanguage = locale => act(async () => {
    language = locale
    subscribers.forEach(fn => fn())
  })
  return { window, mount, calls, setLanguage }
}

test('bundle config only mounts and loads on the plugin detail page', async t => {
  const { window, mount, calls } = await harness(t)
  window.fetch = async (url, options) => {
    calls.push(options.signal)
    return new Promise(() => {})
  }
  for (const view of ['summary', 'unknown']) {
    const root = await mount('en', view)
    assert.equal(document.querySelector('main').childElementCount, 0)
    assert.equal(calls.length, 0)
    await act(async () => root.unmount())
  }
  const root = await mount('en')
  assert.match(document.body.textContent, /Outbound connections/)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].aborted, false)
  await act(async () => root.unmount())
  assert.equal(calls[0].aborted, true)
})

test('packed bundle settings: both languages, write-only token and preview', async t => {
  const { window, mount, calls } = await harness(t)
  const agent = {
    id: '1',
    enabled: true,
    name: 'lab',
    url: 'https://example.test',
    tokenRef: 'DSH_A2A_TEST',
    hasToken: true,
    timeoutSeconds: 30,
  }
  let failLoad = true,
    serverMode = 'safe',
    committedFailure = false
  window.fetch = async (url, options) => {
    assert.equal(url, '/dsh-a2a/api')
    const input = JSON.parse(options.body)
    calls.push(input)
    if (committedFailure) return { ok: false, json: async () => ({ code: 'committed' }) }
    if (failLoad) return { ok: false, json: async () => ({ code: 'credentials', error: 'unknown' }) }
    return {
      ok: true,
      json: async () =>
        input.action === 'test'
          ? {
              online: true,
              skills: ['Review'],
              capabilities: ['streaming'],
              description: '<script>external</script>',
            }
          : {
              server: { name: 'Local', mode: serverMode, enabled: false, timeoutSeconds: 1800, skills: [] },
              agents: [agent],
              lastInbound: { at: '2026-02-03T04:05:06Z', address: '127.0.0.1' },
            },
    }
  }
  for (const language of ['en', 'zh']) {
    const zh = language === 'zh'
    failLoad = true
    serverMode = 'safe'
    const button = label => [...document.querySelectorAll('button')].find(b => b.textContent === label)
    const root = await mount(language)
    assert.equal(button(zh ? '添加连接' : 'Add connection').disabled, true)
    assert.match(document.querySelector('[role=alert]').textContent, zh ? /凭据/ : /credentials/)
    failLoad = false
    await act(async () => button(zh ? '刷新' : 'Refresh').click())
    assert.equal(button(zh ? '添加连接' : 'Add connection').disabled, false)
    assert.ok(document.body.textContent.includes(new Date('2026-02-03T04:05:06Z').toLocaleString(language)))
    assert.match(document.body.textContent, zh ? /出站连接/ : /Outbound connections/)
    assert.match(document.body.textContent, zh ? /入站连接/ : /Inbound connections/)
    await act(async () => button(zh ? '测试连接' : 'Test connection').click())
    assert.equal(Boolean(document.querySelector('dialog')), false, 'drawer should be closed')
    const badge = document.querySelector('button.a2a-badge')
    assert.match(badge.dataset.tooltip, zh ? /查看技能/ : /View skills/)
    await act(async () => badge.click())
    assert.match(document.body.textContent, /Review/)
    assert.match(document.body.textContent, zh ? /流式传输/ : /Streaming/)
    assert.equal(
      document.querySelector('button.a2a-badge').textContent,
      zh ? '在线 · 1 项技能' : 'Online · 1 skill',
    )
    assert.match(document.body.textContent, zh ? /最近请求/ : /Last request/)
    assert.equal(document.querySelector('[name=allowCrossOriginToken]'), null)
    assert.equal(document.querySelector('script'), null)
    await act(async () => button(zh ? '关闭' : 'Close').click())
    await act(async () => button(zh ? '编辑' : 'Edit').click())
    const input = document.querySelector('input[type=password]')
    assert.match(document.body.textContent, /0600/)
    assert.equal(input.value, '')
    input.value = 'synthetic-secret'
    await act(async () => button(zh ? '保存' : 'Save').click())
    assert.equal(calls.at(-1).action, 'agent')
    assert.equal(calls.at(-1).token, 'synthetic-secret')
    assert.doesNotMatch(document.body.innerHTML, /synthetic-secret/)
    const editServer = [...document.querySelectorAll('button')]
      .filter(b => b.textContent === (zh ? '编辑' : 'Edit'))
      .at(-1)
    await act(async () => editServer.click())
    const mode = permissionButton()
    assert.equal(mode.textContent, zh ? '安全 · 只读' : 'Safe · read only')
    await act(async () => mode.click())
    await act(async () => permissionRows()[1].click())
    assert.ok(permissionHint(), 'choosing full must expose the help button')
    assert.match(permissionHint().dataset.tooltip, zh ? /本机工具/ : /local tools/)
    document.querySelector('textarea').value = 'Summarize\nReview'
    const toggle = document.querySelector('form input[type=checkbox]')
    await act(async () => toggle.click())
    document.querySelector('input[type=password]').value = 'local-key'
    await act(async () => button(zh ? '保存' : 'Save').click())
    assert.equal(calls.at(-1).action, 'server')
    assert.equal(calls.at(-1).value.enabled, true)
    assert.equal(calls.at(-1).value.mode, 'full')
    assert.deepEqual(calls.at(-1).value.skills, ['Summarize', 'Review'])
    for (serverMode of ['full', '•••', undefined, 'other', ['safe']]) {
      const full = serverMode === 'full'
      await act(async () => button(zh ? '刷新' : 'Refresh').click())
      const warning = zh ? /本机工具/ : /local tools/
      if (full) {
        assert.ok(!document.querySelector('.a2a-warning'))
        assert.ok(button(zh ? '完整' : 'Full'))
      } else {
        assert.match(document.body.textContent, zh ? /权限模式未知/ : /Unknown permission mode/)
        assert.match(document.querySelector('.a2a-warning').textContent, warning)
        assert.ok(!document.querySelector('button[data-open-on-click]'))
      }
      const edit = [...document.querySelectorAll('button')].filter(
        b => b.textContent === (zh ? '编辑' : 'Edit'),
      )
      await act(async () => edit.at(-1).click())
      const trigger = permissionButton()
      assert.match(trigger.textContent, full ? /Full|完整/ : /Unknown permission mode|权限模式未知/)
      assert.equal(Boolean(permissionHint()), full)
      if (full) assert.ok(!trigger.form.querySelector('.a2a-warning'))
      else assert.match(trigger.form.querySelector('.a2a-warning').textContent, warning)
      assert.equal(button(zh ? '保存' : 'Save').disabled, !full)
      assert.equal(trigger.form.checkValidity(), full)
      if (!full) {
        // Chromium excludes readonly controls from constraint validation, even checkboxes.
        assert.ok(!trigger.form.querySelector('[required][readonly]'))
        const count = calls.length
        await act(async () => trigger.form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })))
        await act(async () => trigger.click())
        assert.deepEqual(permissionRows().map(row => row.getAttribute('aria-checked')), ['false', 'false'])
        assert.ok(permissionRows()[1].querySelector('small'), 'unknown mode still explains the full option')
        assert.ok(document.activeElement === permissionRows()[0])
        await pressPermissionKey('End')
        await pressPermissionKey('Tab')
        assert.ok(!trigger.form.checkValidity())
        assert.equal(calls.length, count)
        await act(async () => trigger.click())
        await act(async () => permissionRows()[0].click())
        assert.ok(trigger.form.checkValidity())
        assert.equal(button(zh ? '保存' : 'Save').disabled, false)
        assert.match(trigger.form.querySelector('.a2a-warning').textContent, warning)
        assert.ok(!permissionHint())
        assert.equal(calls.length, count)
      }
      await act(async () => button(zh ? '取消' : 'Cancel').click())
    }
    committedFailure = true
    await act(async () => button(zh ? '编辑' : 'Edit').click())
    await act(async () => button(zh ? '保存' : 'Save').click())
    committedFailure = false
    assert.match(document.querySelector('[role=alert]').textContent, zh ? /已保存/ : /Settings saved/)
    assert.equal(document.querySelector('form'), null)
    assert.equal(button(zh ? '刷新' : 'Refresh').disabled, false)
    await act(async () => root.unmount())
  }
})

async function panel(t, language = 'en') {
  const { window, mount, calls, setLanguage } = await harness(t)
  const copied = []
  window.navigator.clipboard = { writeText: async value => copied.push(value) }
  const data = {
    server: {
      name: 'Local',
      mode: 'safe',
      enabled: false,
      timeoutSeconds: 1800,
      skills: [],
      cardUrl: 'https://relay.test/.well-known/agent-card.json',
      rpcUrl: 'https://relay.test/a2a',
    },
    online: false,
    agents: ['one', 'two'].map(id => ({
      id,
      name: id,
      enabled: true,
      url: `https://${id}.test`,
      timeoutSeconds: 30,
      tokenRef: 'DSH_A2A_' + 'A'.repeat(102) + '_TOKEN_',
      hasToken: true,
    })),
  }
  const state = { error: '' }
  window.fetch = async (_, options) => {
    const payload = JSON.parse(options.body)
    calls.push(payload)
    if (state.error) return { ok: false, json: async () => ({ code: state.error, error: state.message }) }
    if (payload.action === 'delete') data.agents = data.agents.filter(a => a.id !== payload.value.id)
    if (payload.action === 'server') Object.assign(data.server, payload.value)
    const result =
      payload.action === 'test'
        ? {
            online: true,
            remoteName: 'Research helper',
            description: 'result-' + payload.value.id,
            skills: Array.from({ length: 50 }, (_, i) => `mcp-harness-${i}`),
            capabilities: ['streaming', 'pushNotifications'],
          }
        : data
    return { ok: true, json: async () => structuredClone(result) }
  }
  const root = await mount(language)
  return { window, data, calls, copied, state, root, setLanguage }
}
const buttons = text => [...document.querySelectorAll('button')].filter(b => b.textContent === text)
const click = (text, index = 0) => act(async () => buttons(text).at(index).click())
const field = name => document.querySelector(`[name="${name}"]`)

const permissionHint = () => document.querySelector('form button[data-open-on-click]')
const permissionButton = () => document.querySelector('form button[aria-haspopup="menu"]')
const permissionRows = () => [...document.querySelectorAll('[role=menuitemradio]')]
const pressPermissionKey = (key, shiftKey = false) => act(async () => {
  const event = new window.KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true })
  document.activeElement.dispatchEvent(event)
  assert.equal(event.defaultPrevented, key !== 'Tab')
})

test('only the full inbound summary puts a pinnable DSH hint before the restriction', async t => {
  const { root, calls, data, setLanguage } = await panel(t)
  const section = document.querySelector('section:last-of-type')
  assert.match(section.textContent, /Permissions · Safe · read only/)
  assert.ok(!section.querySelector('[data-tooltip], .a2a-warning'))
  data.server.mode = 'full'
  await click('Refresh')
  const hostClick = t.mock.fn()
  document.addEventListener('click', hostClick)
  for (const language of ['en', 'zh']) {
    await setLanguage(language)
    const zh = language === 'zh'
    const trigger = section.querySelector('button[data-tooltip]')
    assert.ok(trigger, 'the full label must be a tooltip trigger')
    assert.equal(trigger.type, 'button')
    assert.equal(trigger.tabIndex, 0)
    assert.equal(trigger.textContent, zh ? '完整' : 'Full')
    assert.equal(trigger.lastElementChild.dataset.icon, 'info')
    assert.equal(trigger.lastElementChild.getAttribute('aria-hidden'), 'true')
    assert.equal(trigger.parentElement.textContent, zh
      ? '权限模式 · 完整 · 禁用 A2A 和派生工具'
      : 'Permissions · Full · no A2A or delegation')
    assert.equal(trigger.dataset.openOnClick, 'true')
    assert.equal(trigger.dataset.portal, 'true')
    assert.equal(trigger.dataset.tooltip, zh
      ? '持有令牌的人可以调用本机工具。是否需要审批，由 DSH 的审批策略决定。'
      : 'Anyone with the token can use local tools. DSH policy determines when approval is required.')
    trigger.focus()
    assert.ok(document.activeElement === trigger)
    await act(async () => trigger.click())
    assert.equal(hostClick.mock.callCount(), 0, 'activating a hint should not reach the host panel')
  }
  document.removeEventListener('click', hostClick)
  assert.deepEqual(calls.map(call => call.action), ['get', 'get'])
  await act(async () => root.unmount())
})

test('full access help is separate from the editor label and yields to scrolling and the menu', async t => {
  const { root, calls, data, setLanguage } = await panel(t)
  data.server.mode = 'full'
  await click('Refresh')
  const summaryHint = buttons('Full')[0].dataset.tooltip
  await click('Edit', -1)
  const trigger = permissionButton()
  const hint = permissionHint()
  assert.ok(hint, 'expected a help button next to the permissions label')
  assert.ok(trigger.labels[0].nextElementSibling === hint)
  assert.ok(!hint.closest('label'))
  assert.equal(hint.type, 'button')
  assert.equal(hint.tabIndex, 0)
  assert.equal(hint.textContent, '')
  assert.equal(hint.querySelector('[data-icon=info]').getAttribute('width'), '14')
  assert.equal(hint.getAttribute('aria-label'), 'About full access')
  assert.equal(hint.dataset.tooltip, summaryHint)
  assert.ok(!trigger.form.querySelector('.a2a-warning'))
  hint.focus()
  await act(async () => hint.click())
  assert.ok(document.querySelector('[role=tooltip]'))
  assert.equal(trigger.getAttribute('aria-expanded'), 'false')
  await act(async () => trigger.form.dispatchEvent(new window.Event('scroll')))
  assert.ok(!document.querySelector('[role=tooltip]'))
  assert.ok(document.activeElement === hint)
  await setLanguage('zh')
  assert.equal(hint.getAttribute('aria-label'), '完整模式说明')
  await act(async () => hint.click())
  assert.ok(document.querySelector('[role=tooltip]'))
  await act(async () => trigger.click())
  assert.ok(!document.querySelector('[role=tooltip]'))
  assert.ok(document.activeElement === permissionRows()[1])
  await act(async () => permissionRows()[0].click())
  assert.ok(document.activeElement === trigger)
  assert.ok(!permissionHint())
  assert.ok(!trigger.form.querySelector('.a2a-warning'))
  assert.deepEqual(calls.map(call => call.action), ['get', 'get'])
  await act(async () => root.unmount())
})

test('scrolling the full hint anchor away dismisses only its bubble and preserves focus', async t => {
  const { root, calls, data } = await panel(t)
  data.server.mode = 'full'
  await click('Refresh')
  const trigger = buttons('Full')[0]
  const tip = () => document.querySelector('[role=tooltip]')
  const scroll = target => act(async () => target.dispatchEvent(new window.Event('scroll')))
  trigger.focus()
  for (const target of [document.querySelector('main'), document, window]) {
    await click('Full')
    assert.ok(tip(), 'a single click must pin or reopen the hint')
    await scroll(tip())
    await scroll(document.querySelector('section:first-of-type'))
    assert.ok(tip(), 'reading the bubble or scrolling an unrelated pane must not dismiss it')
    await scroll(target)
    assert.ok(!tip(), 'the fixed bubble must not remain at the previous anchor coordinates')
    assert.ok(document.activeElement === trigger)
    assert.ok(!trigger.hasAttribute('aria-describedby'))
  }
  assert.deepEqual(calls.map(call => call.action), ['get', 'get'])
  await act(async () => root.unmount())
})

test('permissions menu uses the trigger width for the card and fills it with both options', async t => {
  const { root } = await panel(t)
  await click('Edit', -1)
  const trigger = permissionButton()
  await act(async () => trigger.click())
  const menu = document.querySelector('[role=menu]')
  const width = element => window.getComputedStyle(element).width
  assert.equal(width(trigger), '100%')
  assert.ok(menu.hasAttribute('data-match-anchor-width'), 'use the native anchor width minimum')
  assert.equal(window.getComputedStyle(menu).maxWidth, 'min(anchor-size(width), calc(100vw - 24px))',
    'long labels must not widen the native menu beyond the trigger')
  assert.equal(width(menu.querySelector('[role=group]')), '100%')
  assert.deepEqual(permissionRows().map(width), ['100%', '100%'])
  await act(async () => root.unmount())
})

test('viewport width changes cancel permissions without selecting the focused row or stealing focus', async t => {
  const { root, calls, data } = await panel(t)
  data.server.mode = 'full'
  await click('Refresh')
  await click('Edit', -1)
  const trigger = permissionButton()
  const focus = t.mock.method(trigger, 'focus')
  const resize = (width, height) => act(async () => {
    window.innerWidth = width
    window.innerHeight = height
    window.dispatchEvent(new window.Event('resize'))
  })
  await resize(680, 810)
  await act(async () => trigger.click())
  await pressPermissionKey('Home')
  const [safe] = permissionRows()
  assert.ok(document.activeElement === safe)
  await resize(680, 650)
  assert.ok(document.activeElement === safe && safe.isConnected, 'height-only changes leave the menu open')
  await resize(768, 650)
  assert.equal(trigger.getAttribute('aria-expanded'), 'false')
  assert.equal(permissionRows().length, 0)
  assert.ok(document.activeElement === trigger)
  assert.equal(focus.mock.calls.at(-1).arguments[0]?.preventScroll, true)
  assert.equal(trigger.textContent, 'Full · no A2A or delegation')

  await act(async () => trigger.click())
  await resize(768, 810)
  assert.ok(document.activeElement === permissionRows()[1], 'reopening uses the new viewport width')
  const cancel = buttons('Cancel')[0]
  cancel.focus()
  await resize(767, 810)
  assert.equal(permissionRows().length, 0)
  assert.ok(document.activeElement === cancel)
  assert.equal(focus.mock.callCount(), 1)
  assert.equal(trigger.textContent, 'Full · no A2A or delegation')
  assert.deepEqual(calls.map(call => call.action), ['get', 'get'])
  await act(async () => root.unmount())
})

test('permissions listen for resize only while open and release the listener on unmount', async t => {
  const { root } = await panel(t)
  const added = t.mock.method(window, 'addEventListener')
  const removed = t.mock.method(window, 'removeEventListener')
  const handlers = method => method.mock.calls.filter(call => call.arguments[0] === 'resize')
    .map(call => call.arguments[1])
  await click('Edit', -1)
  assert.equal(handlers(added).length, 0)
  await act(async () => permissionButton().click())
  assert.equal(handlers(added).length, 1)
  await pressPermissionKey('Tab')
  assert.deepEqual(handlers(removed), handlers(added))
  await act(async () => permissionButton().click())
  assert.equal(handlers(added).length, 2)
  await act(async () => root.unmount())
  assert.deepEqual(handlers(removed), handlers(added))
})

test('the full option includes a wrapping risk note that selects the option, not a separate action', async t => {
  const { root, calls, setLanguage } = await panel(t)
  await click('Edit', -1)
  const trigger = permissionButton()
  assert.ok(!permissionHint())
  // Clicking the explanation on the first pass selects full for the second pass.
  for (const [language, checked] of [['en', 'false'], ['zh', 'true']]) {
    await setLanguage(language)
    const zh = language === 'zh'
    await act(async () => trigger.click())
    const [safe, full] = permissionRows()
    assert.ok(!safe.querySelector('small'))
    assert.equal(full.getAttribute('aria-checked'), checked)
    const note = full.querySelector('small')
    assert.ok(note, 'the risk note must be inside the full option, even when safe is selected')
    assert.equal(note.textContent, zh ? '持有令牌的人可以调用本机工具。' : 'Token holders can use local tools.')
    assert.equal(window.getComputedStyle(note).display, 'block')
    assert.equal(window.getComputedStyle(note.parentElement).whiteSpace, 'normal')
    assert.equal(window.getComputedStyle(full).height, 'auto')
    await act(async () => note.click())
    assert.equal(trigger.getAttribute('aria-expanded'), 'false')
    assert.ok(document.activeElement === trigger)
    assert.equal(trigger.textContent, zh ? '完整 · 禁用 A2A 和派生工具' : 'Full · no A2A or delegation')
    assert.ok(permissionHint())
  }
  assert.deepEqual(calls.map(call => call.action), ['get'])
  await act(async () => root.unmount())
})

test('permissions menu keeps keyboard navigation separate from confirmation and submission', async t => {
  const { root, calls, setLanguage } = await panel(t)
  await click('Edit', -1)
  const trigger = permissionButton()
  assert.ok(trigger, 'expected a menu button for inbound permissions')
  assert.equal(trigger.type, 'button')
  assert.ok(trigger.form.checkValidity())
  assert.equal(trigger.getAttribute('aria-label'), 'Permissions: Safe · read only')
  const arrow = trigger.querySelector('[data-icon="dsw-icon-chevron-down-outline-regular"]')
  assert.ok(arrow, 'expected the official dropdown arrow')
  assert.equal(arrow.getAttribute('width'), '16')
  assert.equal(arrow.getAttribute('aria-hidden'), 'true')
  assert.equal(window.getComputedStyle(arrow).pointerEvents, 'none')
  field('provider').value = 'draft'
  field('token').value = 'unsaved'
  for (const shift of [false, true]) {
    trigger.focus()
    await pressPermissionKey(shift ? 'ArrowUp' : 'ArrowDown')
    assert.equal(trigger.getAttribute('aria-expanded'), 'true')
    assert.ok(document.querySelector('[role=menu] [role=group][aria-label="Permissions"]'))
    const [safe, full] = permissionRows()
    assert.ok(document.activeElement === safe)
    assert.equal(safe.querySelector('svg').getAttribute('width'), '14')
    assert.ok(permissionRows().every(row => row.tabIndex === -1 && row.type === 'button' && row.dataset.variant === 'ghost'))
    const heldEnter = new window.KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true })
    safe.dispatchEvent(heldEnter)
    assert.ok(heldEnter.defaultPrevented, 'a held Enter must not confirm on opening')
    await pressPermissionKey('ArrowUp')
    assert.ok(document.activeElement === full)
    await pressPermissionKey('ArrowDown')
    assert.ok(document.activeElement === safe)
    await pressPermissionKey('End')
    assert.ok(document.activeElement === full)
    assert.deepEqual(permissionRows().map(row => row.getAttribute('aria-checked')), ['true', 'false'])
    await pressPermissionKey('Tab', shift)
    assert.equal(trigger.getAttribute('aria-expanded'), 'false')
    assert.equal(trigger.textContent, 'Safe · read only')
    assert.ok(!document.querySelector('.a2a-warning'))
  }
  await act(async () => trigger.click())
  await act(async () => permissionRows()[1].click())
  await setLanguage('zh')
  assert.ok(document.activeElement === trigger)
  assert.equal(trigger.getAttribute('aria-label'), '权限模式: 完整 · 禁用 A2A 和派生工具')
  assert.ok(!document.querySelector('.a2a-warning'))
  assert.equal(permissionHint().getAttribute('aria-label'), '完整模式说明')
  await act(async () => trigger.click())
  assert.ok(document.activeElement === permissionRows()[1])
  await pressPermissionKey('Home')
  assert.ok(document.activeElement === permissionRows()[0])
  assert.equal(field('provider').value, 'draft')
  assert.equal(field('token').value, 'unsaved')
  assert.deepEqual(calls.map(call => call.action), ['get'])
  await act(async () => root.unmount())
})

test('only provider and model split their row equally', async t => {
  const { root } = await panel(t)
  await click('Add connection')
  const outbound = field('name').closest('.a2a-grid')
  assert.ok(outbound.contains(field('timeout')))
  assert.equal(window.getComputedStyle(outbound).gridTemplateColumns, 'minmax(0, 1fr) var(--a2a-action-width)')
  await click('Cancel')
  await click('Edit', -1)
  const pair = field('provider').closest('.a2a-grid')
  assert.deepEqual([...pair.querySelectorAll('input')].map(input => input.name), ['provider', 'model'])
  assert.equal(window.getComputedStyle(pair).gap, '12px')
  assert.equal(window.getComputedStyle(pair).gridTemplateColumns, 'repeat(2, minmax(0, 1fr))')
  await act(async () => root.unmount())
})

test('settings align paired actions and field frames across a live language change', async t => {
  const { root, setLanguage, calls } = await panel(t)
  const settings = document.querySelector('.wc-a2a')
  const style = element => window.getComputedStyle(element)
  await click('Add connection')
  field('name').value = 'draft'
  for (const [language, slot] of [['en', '144px'], ['zh', '104px']]) {
    await setLanguage(language)
    assert.equal(style(settings).getPropertyValue('--a2a-action-width'), slot)
    for (const row of settings.querySelectorAll('.a2a-actions')) {
      assert.equal(style(row).gap, '12px')
      for (const button of row.querySelectorAll('button')) {
        assert.equal(style(button).height, '34px')
        assert.equal(style(button).width, 'var(--a2a-action-width)')
        if (button.dataset.variant === 'outline') assert.equal(style(button).boxShadow, 'none')
      }
    }
    for (const name of ['name', 'timeout', 'url', 'token']) {
      const frame = field(name).parentElement
      assert.equal(style(frame).height, '34px')
      assert.equal(style(frame.closest('.a2a-field, .a2a-token')).gap, '6px')
    }
    assert.equal(field('name').value, 'draft')
  }
  assert.deepEqual(calls.map(call => call.action), ['get'])
  await act(async () => root.unmount())
})

test('DSH controls keep drafts through collapsed validation, cancel discards and submit saves once', async t => {
  const { root, calls } = await panel(t)
  await click('Edit')
  assert.ok(field('name').closest('[data-input]'))
  assert.equal(buttons('Save')[0].type, 'submit')
  assert.equal(buttons('Cancel')[0].type, 'button')
  const enabled = () => document.querySelector('form input[type=checkbox]')
  assert.equal(enabled().checked, true)
  await act(async () => enabled().click())
  field('name').value = 'discard'
  await click('Clear')
  await click('Cancel')
  assert.equal(calls.length, 1)
  await click('Edit')
  assert.equal(enabled().checked, true)
  assert.equal(field('name').value, 'one')
  assert.ok(buttons('Clear').length)
  await act(async () => enabled().click())
  await click('Save')
  assert.equal(calls.length, 2)
  assert.equal(calls.at(-1).value.enabled, false)
  assert.equal(calls.at(-1).clearToken, false)
  await click('Edit', -1)
  const advanced = field('timeout').closest('details')
  advanced.open = true
  field('timeout').value = '0'
  field('provider').value = 'provider-a'
  field('workspace').value = '/demo'
  field('model').value = 'demo-model'
  field('skills').value = 'Read\n Write '
  field('publicUrl').value = 'https://host.test'
  advanced.open = false
  await click('Save')
  assert.equal(advanced.open, true)
  assert.equal(calls.length, 2)
  field('timeout').value = '45'
  advanced.open = false
  await act(async () => enabled().click())
  assert.equal(advanced.open, false)
  await click('Save')
  assert.equal(calls.length, 3)
  assert.deepEqual(calls.at(-1).value, {
    name: 'Local', description: '', enabled: true, timeoutSeconds: 45, mode: 'safe',
    provider: 'provider-a', workspace: '/demo', model: 'demo-model',
    skills: ['Read', 'Write'], publicUrl: 'https://host.test',
  })
  await act(async () => root.unmount())
})

test('form errors stay by Save, credentials are exclusive, env ref is collapsed and copyable', async t => {
  const { root, data, state, copied, calls } = await panel(t)
  assert.ok(buttons('Delete')[0].classList.contains('a2a-danger'))
  await click('Edit')
  const section = document.querySelector('form').closest('section')
  assert.equal(section.querySelector('strong'), null)
  assert.doesNotMatch(section.textContent, /https:\/\/one.test/)
  const ref = section.querySelector('details')
  assert.equal(ref.open, false)
  assert.match(ref.querySelector('summary').textContent, /Env variable/)
  ref.open = true
  const refStyle = window.getComputedStyle(ref.querySelector('code'))
  assert.equal(refStyle.whiteSpace, 'nowrap')
  assert.equal(refStyle.overflow, 'hidden')
  assert.equal(refStyle.textOverflow, 'ellipsis')
  assert.equal(ref.querySelector('code').title, data.agents[0].tokenRef)
  assert.equal(refStyle.overflowWrap, 'normal')
  await click('Copy')
  assert.deepEqual(copied, [data.agents[0].tokenRef])
  assert.ok(buttons('Copied').length)
  assert.equal(calls.length, 1)
  const password = field('token')
  assert.equal(Boolean(field('clearToken')), false, 'no clear checkbox')
  assert.equal(buttons('Clear')[0].type, 'button')
  password.value = 'replace'
  await click('Clear')
  assert.equal(password.value, '')
  assert.equal(password.disabled, false)
  assert.match(password.placeholder, /clear.*sav/i)
  assert.equal(calls.length, 1)
  state.error = 'required'
  await click('Save')
  assert.equal(calls.at(-1).clearToken, true)
  assert.equal(calls.at(-1).token, '')
  await click('Undo')
  assert.match(password.placeholder, /keep/i)
  await click('Clear')
  password.value = 'second'
  await act(async () => password.dispatchEvent(new window.Event('input', { bubbles: true })))
  assert.equal(buttons('Clear').length, 1)
  assert.equal(buttons('Undo').length, 0)
  for (const [code, label] of [
    ['httpsRequired', /HTTPS/],
    ['tokenClearConflict', /clear/i],
  ]) {
    state.error = code
    await click('Save')
    assert.match(buttons('Save')[0].parentElement.querySelector('[role=alert]').textContent, label)
    assert.equal(calls.at(-1).clearToken, false)
    assert.equal(calls.at(-1).token, 'second')
    assert.equal(password.value, 'second')
  }
  await click('Cancel')
  await click('Add connection')
  assert.match(document.querySelector('form').textContent, /Save.*environment variable/i)
  assert.equal(document.querySelector('form code'), null)
  assert.equal(buttons('Clear').length, 0)
  await act(async () => root.unmount())
})

test('inbound badge, advanced fields, inline errors, help and copied endpoints in Chinese', async t => {
  const { root, data, state, copied } = await panel(t, 'zh')
  assert.match(document.body.textContent, /未启用/)
  assert.doesNotMatch(document.body.textContent, /离线|relay.test/)
  await click('编辑', -1)
  const advanced = field('timeout').closest('details')
  assert.equal(advanced.open, false)
  assert.equal(advanced.querySelector('summary').textContent, '高级设置')
  for (const key of ['workspace', 'provider', 'model', 'publicUrl', 'skills'])
    assert.ok(advanced.contains(field(key)))
  const toggle = document.querySelector('form input[type=checkbox]')
  assert.ok(toggle && !advanced.contains(toggle))
  for (const key of ['token', 'name', 'description'])
    assert.equal(advanced.contains(field(key)), false)
  state.error = 'dirError'
  await click('保存')
  assert.equal(advanced.open, true)
  assert.match(buttons('保存')[0].parentElement.querySelector('[role=alert]').textContent, /绝对路径/)
  await click('取消')
  state.error = ''
  Object.assign(data.server, { enabled: true, mode: 'full', provider: 'custom' })
  await click('刷新')
  assert.match(document.body.textContent, /离线/)
  assert.doesNotMatch(document.body.textContent, /relay.test/)
  data.online = true
  await click('刷新')
  assert.ok(!document.querySelector('.a2a-warning'))
  assert.match(buttons('完整')[0].dataset.tooltip, /本机工具/)
  assert.equal(document.querySelector('.a2a-alert'), null)
  assert.ok(document.body.textContent.includes(data.server.cardUrl))
  assert.ok(document.body.textContent.includes(data.server.rpcUrl))
  await click('复制')
  await click('复制')
  assert.deepEqual(copied, [data.server.cardUrl, data.server.rpcUrl])
  await click('编辑', -1)
  assert.equal(field('timeout').closest('details').open, true)
  assert.ok(!document.querySelector('.a2a-warning'))
  assert.match(permissionHint().dataset.tooltip, /本机工具/)
  await act(async () => root.unmount())
})

test('a background action cannot retarget an open confirmation, even when the locale changes', async t => {
  const { root, calls, setLanguage } = await panel(t)
  await click('Delete', 1)
  const modal = () => document.querySelector('[role=dialog][aria-modal=true]')
  await click('Delete', 0)
  await setLanguage('zh')
  assert.match(modal().getAttribute('aria-label'), /删除此连接/)
  assert.match(modal().textContent, /two.*https:\/\/two.test/)
  await act(async () => modal().querySelector('[aria-label="关闭"]').click())
  assert.ok(!modal())
  assert.equal(calls.length, 1)
  await click('编辑')
  field('name').value = 'draft'
  await act(async () => document.querySelector('input[type=checkbox]').click())
  await setLanguage('en')
  assert.equal(field('name').value, 'draft')
  await click('Save')
  assert.equal(calls.at(-1).value.name, 'draft')
  assert.equal(calls.at(-1).value.enabled, false)
  await act(async () => root.unmount())
})

test('delete requires a fresh confirmation of the named connection, never a refreshed row', async t => {
  const { root, data, calls } = await panel(t)
  const modal = () => document.querySelector('[role=dialog][aria-modal=true]')
  await click('Delete', 1)
  assert.deepEqual(calls.map(c => c.action), ['get'])
  assert.match(modal().textContent, /Delete this connection and its saved token/)
  assert.match(modal().textContent, /two.*https:\/\/two.test/)
  assert.equal(modal().querySelector('[data-modal-autofocus]').textContent, 'Cancel')
  await click('Cancel')
  assert.ok(!modal())
  assert.equal(calls.length, 1)
  await click('Delete', 1)
  const stale = modal().querySelector('.a2a-danger')
  data.agents.reverse()
  data.agents[0].url = 'https://replacement.test'
  await click('Refresh')
  assert.ok(!modal())
  await act(async () => stale.click())
  assert.deepEqual(calls.map(c => c.action), ['get', 'get'])
  await click('Delete')
  assert.match(modal().textContent, /two.*replacement.test/)
  await act(async () => modal().querySelector('.a2a-danger').click())
  assert.ok(!modal())
  assert.deepEqual(calls.slice(2), [{ action: 'delete', value: { id: 'two' } }])
  assert.equal(document.querySelector('section strong').textContent, 'one')
  await act(async () => root.unmount())
})

test('save and delete invalidate only the edited peer; no testing unsaved changes', async t => {
  const { root, calls } = await panel(t)
  async function checkPeer(index, id, cached = false) {
    const section = document.querySelectorAll('section')[index]
    if (!cached) await act(async () => section.querySelector('.a2a-actions button').click())
    assert.equal(Boolean(document.querySelector('dialog')), false, 'drawer should be closed')
    await act(async () => section.querySelector('button.a2a-badge').click())
    assert.ok(document.querySelector('dialog').textContent.includes('result-' + id))
    await click('Close')
  }
  await checkPeer(0, 'one')
  await checkPeer(1, 'two')
  await click('Edit', -1)
  await click('Save')
  await checkPeer(0, 'one', true)
  await checkPeer(1, 'two', true)
  await click('Edit')
  assert.ok(buttons('Test connection').every(b => b.disabled))
  await click('Save')
  assert.equal(document.querySelector('section').querySelector('button.a2a-badge'), null)
  await checkPeer(1, 'two', true)
  await checkPeer(0, 'one')
  await click('Delete', 1)
  await act(async () => document.querySelector('[role=dialog] .a2a-danger').click())
  await checkPeer(0, 'one', true)
  assert.equal(document.querySelectorAll('button.a2a-badge').length, 1)
  assert.equal(calls.filter(c => c.action === 'test').length, 3)
  await act(async () => root.unmount())
})

test('DSH toolbar, status tags and drawer actions preserve tooltip and clipboard feedback', async t => {
  const { root, data, calls } = await panel(t)
  const refresh = buttons('Refresh')[0]
  assert.equal(refresh.dataset.tooltip, 'Refresh all connections')
  assert.equal(refresh.dataset.size, 'sm')
  assert.ok(refresh.querySelector('svg'))
  assert.equal(buttons('Add connection')[0].dataset.variant, 'primary')
  assert.equal(document.querySelector('section .a2a-badge').dataset.tone, 'success')
  await click('Test connection')
  const status = buttons('Online · 50 skills')[0]
  assert.equal(status.getAttribute('aria-haspopup'), 'dialog')
  assert.ok(status.querySelector('svg'))
  await click('Online · 50 skills')
  assert.equal(document.querySelectorAll('.a2a-skills [data-tone]').length, 50)
  assert.equal(buttons('Close')[0].dataset.size, 'sm')
  await click('Close')
  data.server.enabled = data.online = true
  await click('Refresh')
  window.navigator.clipboard.writeText = async () => { throw Error('denied') }
  await click('Copy')
  assert.equal(buttons('Copied').length, 0)
  assert.match(document.querySelector('[role=alert]').textContent, /manually/)
  assert.equal(window.getSelection().toString(), data.server.cardUrl)
  assert.equal(calls.length, 3)
  await act(async () => root.unmount())
})

test('LAN copy falls back to selecting the full value and never claims success on denial', async t => {
  const { root, data } = await panel(t)
  delete window.navigator.clipboard
  data.server.enabled = data.online = true
  await click('Refresh')
  let selected
  document.execCommand = command => {
    if (command === 'copy') selected = window.getSelection().toString()
    return false
  }
  await click('Copy')
  assert.equal(selected, data.server.cardUrl)
  assert.equal(buttons('Copied').length, 0)
  assert.match(document.querySelector('[role=alert]').textContent, /manually/)
  await act(async () => root.unmount())
})

test('English and Chinese locale files have identical keys and no empty labels', async () => {
  const load = async lang => JSON.parse(await readFile(`locale/${lang}.json`, 'utf8'))
  const [en, zh] = await Promise.all([load('en'), load('zh')])
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort())
  for (const group of Object.keys(en)) {
    assert.deepEqual(Object.keys(en[group]).sort(), Object.keys(zh[group]).sort())
    for (const value of [...Object.values(en[group]), ...Object.values(zh[group])]) assert.ok(value.trim())
  }
})

test('outbound rows reserve the native small result button height before and after testing', async t => {
  const { root, state } = await panel(t)
  const heights = () => [...document.querySelectorAll('section > .a2a-row')]
    .map(row => window.getComputedStyle(row).minHeight)
  const inbound = heights().at(-1)
  assert.notEqual(inbound, '28px', 'the inbound tag needs no result button space')
  assert.deepEqual(heights(), ['28px', '28px', inbound])
  await click('Test connection')
  assert.deepEqual(heights(), ['28px', '28px', inbound])
  state.error = 'cardHttp'
  await click('Test connection')
  assert.deepEqual(heights(), ['28px', '28px', inbound])
  await act(async () => root.unmount())
})

test('tests update only the badge; cached success and failure open on demand without fetching', async t => {
  const { root, calls, state } = await panel(t)
  const sections = document.querySelectorAll('section')
  const inbound = sections[2]
  assert.ok(buttons('Refresh')[0].closest('.a2a-toolbar'))
  assert.equal(inbound.querySelector('.a2a-actions').textContent, 'Edit')
  assert.equal(inbound.querySelector('.a2a-row .a2a-badge').textContent, 'Disabled')
  assert.equal(sections[0].querySelector('.a2a-row .a2a-badge').textContent, 'Enabled')
  await click('Test connection')
  assert.equal(Boolean(document.querySelector('dialog')), false, 'drawer should be closed')
  assert.doesNotMatch(document.body.textContent, /mcp-|result-one|Streaming/)
  assert.match(buttons('Online · 50 skills')[0].dataset.tooltip, /View skills/)
  await click('Online · 50 skills')
  assert.equal(calls.length, 2)
  const dialog = document.querySelector('dialog[open]')
  assert.match(dialog.textContent, /Research helper/)
  assert.match(dialog.textContent, /https:\/\/one.test/)
  assert.match(dialog.textContent, /result-one/)
  assert.match(dialog.textContent, /Streaming/)
  assert.match(dialog.textContent, /Push notifications/)
  assert.equal(window.getComputedStyle(dialog).position, 'fixed')
  assert.equal(dialog.querySelectorAll('.a2a-skills li').length, 50)
  assert.equal(window.getComputedStyle(dialog.querySelector('.a2a-skills li')).whiteSpace, 'nowrap')
  assert.doesNotMatch(sections[0].textContent, /mcp-|result-one|Streaming/)
  assert.equal(sections[0].querySelector('.a2a-badge').textContent, 'Online · 50 skills')
  await click('Close')
  assert.equal(Boolean(document.querySelector('dialog')), false, 'drawer should be closed')
  await click('Online · 50 skills')
  assert.equal(calls.length, 2)
  await act(async () => document.querySelector('dialog').click())
  assert.equal(Boolean(document.querySelector('dialog')), false, 'drawer should be closed')
  state.error = 'cardHttp'
  state.message = 'HTTP 503'
  await click('Test connection', 1)
  assert.equal(Boolean(document.querySelector('dialog')), false, 'drawer should be closed')
  assert.equal(document.querySelector('[role=alert]'), null)
  assert.match(buttons('Connection failed')[0].dataset.tooltip, /View.*HTTP 503/)
  await click('Connection failed')
  assert.equal(calls.length, 3)
  assert.match(document.querySelector('dialog [role=alert]').textContent, /HTTP 503/)
  assert.equal(document.querySelector('.wc-a2a > [role=alert]'), null)
  assert.equal(sections[1].querySelector('.a2a-badge').textContent, 'Connection failed')
  await act(async () => window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' })))
  assert.equal(Boolean(document.querySelector('dialog')), false, 'drawer should be closed')
  await click('Connection failed')
  assert.match(document.querySelector('dialog').textContent, /HTTP 503/)
  assert.equal(calls.length, 3)
  await act(async () => root.unmount())
})

test('plugin artwork uses the transparent 36px grid and cyan to blue ramp', async () => {
  const { window } = new JSDOM(await readFile('icon.svg', 'utf8'), { contentType: 'image/svg+xml' })
  const svg = window.document.documentElement
  const attrs = (el, ...keys) => keys.map(key => el.getAttribute(key))
  assert.deepEqual(attrs(svg, 'viewBox', 'width', 'height', 'fill', 'role', 'aria-label'), [
    '0 0 36 36',
    '36',
    '36',
    'none',
    'img',
    'A2A',
  ])
  const gradient = svg.querySelector('#dsh-a2a-icon')
  assert.deepEqual(attrs(gradient, 'x1', 'y1', 'x2', 'y2', 'gradientUnits'), [
    '18',
    '7',
    '18',
    '29',
    'userSpaceOnUse',
  ])
  assert.deepEqual(
    [...gradient.querySelectorAll('stop')].map(s => s.getAttribute('stop-color')),
    ['#54ECE7', '#658EFF'],
  )
  assert.deepEqual(
    attrs(svg.querySelector('g'), 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin'),
    ['url(#dsh-a2a-icon)', '2.4', 'round', 'round'],
  )
  assert.equal(svg.querySelectorAll('circle').length, 2)
  assert.equal(svg.querySelector('rect'), null)
  window.close()
})

test('inbound clear and undo are local until save; typing a replacement cancels removal', async t => {
  const { root, calls, data } = await panel(t, 'zh')
  await click('编辑', -1)
  assert.equal(buttons('清除').length, 0)
  await click('取消')
  data.server.hasToken = true
  await click('刷新')
  await click('编辑', -1)
  assert.equal(Boolean(field('clearToken')), false, 'no clear checkbox')
  const password = field('token')
  assert.ok(password.closest('.a2a-token-row').contains(buttons('清除')[0]))
  await click('清除')
  assert.match(password.placeholder, /保存.*清除/)
  await click('撤销')
  assert.match(password.placeholder, /保留/)
  assert.equal(calls.length, 2)
  await click('清除')
  password.value = 'new-inbound'
  await act(async () => password.dispatchEvent(new window.Event('input', { bubbles: true })))
  assert.equal(buttons('撤销').length, 0)
  await click('保存')
  assert.equal(calls.at(-1).clearToken, false)
  assert.equal(calls.at(-1).token, 'new-inbound')
  await click('编辑', -1)
  await click('清除')
  await click('保存')
  assert.equal(calls.at(-1).clearToken, true)
  assert.equal(calls.at(-1).token, '')
  await act(async () => root.unmount())
})

test('ellipsis leaves the entire legacy name selectable for clipboard fallback', async t => {
  const { root, data } = await panel(t)
  delete window.navigator.clipboard
  let copied
  document.execCommand = action => {
    if (action === 'copy') copied = window.getSelection().toString()
    return true
  }
  await click('Edit')
  document.querySelector('details').open = true
  await click('Copy')
  assert.equal(copied, data.agents[0].tokenRef)
  assert.equal(buttons('Copied').length, 1)
  await act(async () => root.unmount())
})

test('settings avoid re-formatting lastInbound timestamp on unrelated UI interactions', async t => {
  const { window, root, data, setLanguage } = await panel(t)
  data.lastInbound = { at: '2026-02-03T04:05:06Z', address: '127.0.0.1' }
  await click('Refresh')
  const format = t.mock.method(window.Date.prototype, 'toLocaleString')
  await click('Test connection')
  await click('Online · 50 skills')
  await click('Close')
  await click('Delete', 1)
  await click('Cancel')
  await click('Edit')
  await click('Cancel')
  assert.equal(format.mock.callCount(), 0)
  await setLanguage('zh')
  assert.equal(format.mock.callCount(), 1)
  await act(async () => root.unmount())
})
