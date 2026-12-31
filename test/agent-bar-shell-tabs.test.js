// A shell window of the docked bar (server/public/agent-bar-panel.js) holds more
// shells of its folder as tabs along its top: "+" adds one, a tab shows one, the
// x closes one (the shell keeps running), and the tabs come back with the window.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const { JSDOM, ResourceLoader } = require('jsdom')

const script = (name) => fs.readFileSync(path.resolve(__dirname, '../server/public', name), 'utf8')
const STORE = 'pinokio.agentBar.dock.tabs'
const HOST = 'shell/demo_bash?session=one'

const EARLIER = { uri: 'claude:c1', name: 'Fix the login', provider_label: 'Claude', url: '/shell/terminals-claude-c1?path=C%3A%5Cwork%5Cshop&session=c1&message=claude', resume_capable: true, timestamp: 1 }
// a terminal in a project: a folder outside Pinokio, whose path is part of its name
const PROJECT = 'C:/work/shop'
const inProject = (session) => ({ id: `shell//c/work/shop_dev.cmd.plain?session=${session}`, path: 'C:\\work\\shop', shell: 'cmd.exe', start_time: 1 })
const pageOf = (session) => `/shell/%2Fc%2Fwork%2Fshop_dev.cmd.plain?session=${session}`

class TerminalPage extends ResourceLoader {
  fetch() {
    // jsdom aborts what is still loading when a test ends
    return Object.assign(Promise.resolve(Buffer.from('<!doctype html><div id="terminal"><textarea></textarea></div>')), { abort() {} })
  }
}

const until = async (check) => {
  for (let i = 0; i < 100; i += 1) {
    const value = check()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return check()
}

async function page(t, tabs, running) {
  const dom = new JSDOM('<!doctype html><body class="main-sidebar-page"><header class="navheader"><h1><div class="flexible"></div></h1></header></body>', {
    url: 'http://127.0.0.1:42000/home',
    resources: new TerminalPage(),
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  })
  t.after(() => dom.window.close())
  const { window } = dom
  window.innerWidth = 1760
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  window.Element.prototype.getBoundingClientRect = () => ({ left: 300, top: 8, right: 900, bottom: 40, width: 600, height: 32 })
  window.sessionStorage.setItem(STORE, JSON.stringify(tabs))
  window.fetch = async (url) => {
    if (url === '/info/shells') return { ok: true, json: async () => running }
    if (url.startsWith('/home?')) return { ok: true, json: async () => ({ items: [EARLIER] }) }
    return { ok: true, json: async () => ({
      menu: [{ href: '/pinokio/run/plugin/codex/pinokio.js', title: 'Codex', default: true }],
      projectShell: { items: [{ href: '/shell/demo_bash?path=%2Fhome%2Fapi%2Fdemo&session=one', title: 'Bash' }] },
    }) }
  }
  for (const name of ['agent-bar.js', 'busy.js', 'shell-sessions.js', 'agent-bar-panel.js']) window.eval(script(name))
  await window.PinokioAgentBar.ready
  const { document } = window
  const view = {
    window,
    document,
    frames: () => Array.from(document.querySelectorAll('.agent-bar-panel__frame')),
    shown: () => view.frames().filter((frame) => !frame.hidden),
    strip: () => Array.from(document.querySelectorAll('.agent-dock__strip-tab')),
    saved: () => JSON.parse(window.sessionStorage.getItem(STORE)),
  }
  return view
}

const hostTab = { key: HOST, kind: 'shell', label: 'Shell', open: true, z: 1, shellId: 'shell/demo_bash', shellSession: 'one', rootPath: '/home/api/demo', placeKind: 'app', placeName: 'demo', folder: 'demo' }
const listed = [{ id: HOST, path: '/home/api/demo' }]

test('+ adds a shell of the same folder as a tab, and shows it', { timeout: 5000 }, async (t) => {
  const p = await page(t, [hostTab], listed)
  await until(() => p.frames().length === 1)
  const add = await until(() => p.document.querySelector('.agent-dock__strip-add'))
  assert.ok(add, 'a shell window has the + button')
  assert.equal(p.strip().length, 1)
  assert.equal(p.strip()[0].querySelector('.agent-dock__strip-x'), null, 'the first shell is closed with the window')

  add.click()
  await until(() => p.frames().length === 2)
  assert.equal(p.strip().length, 2)
  assert.equal(p.strip()[1].dataset.active, 'true')
  assert.equal(p.shown().length, 1)
  const fresh = new URL(p.shown()[0].getAttribute('src'), 'http://127.0.0.1:42000')
  assert.equal(fresh.pathname, '/shell/demo_bash')
  assert.equal(fresh.searchParams.get('path'), '/home/api/demo')
  assert.notEqual(fresh.searchParams.get('session'), 'one', 'a session of its own')
  assert.equal(p.saved()[0].members.length, 1)
})

test('a tab shows its shell and hides the others; the x closes one and the shell keeps running', { timeout: 5000 }, async (t) => {
  const p = await page(t, [hostTab], listed)
  const add = await until(() => p.document.querySelector('.agent-dock__strip-add'))
  add.click()
  await until(() => p.frames().length === 2)
  const [own, added] = p.frames()

  p.strip()[0].querySelector('.agent-dock__strip-main').click()
  assert.deepEqual([own.hidden, added.hidden], [false, true])
  assert.equal(p.strip()[0].dataset.active, 'true')
  assert.equal(p.saved()[0].active, HOST)

  p.strip()[1].querySelector('.agent-dock__strip-main').click()
  assert.deepEqual([own.hidden, added.hidden], [true, false])

  p.strip()[1].querySelector('.agent-dock__strip-x').click()
  assert.equal(p.frames().length, 1)
  assert.equal(p.strip().length, 1)
  assert.equal(p.shown()[0], own, 'the neighbour is shown')
  assert.equal(p.saved()[0].members.length, 0)
})

test('the tabs come back with the window, and a shell that ended does not', { timeout: 5000 }, async (t) => {
  const alive = { key: 'shell/demo_bash?session=two', kind: 'shell', label: 'Shell', shellId: 'shell/demo_bash', shellSession: 'two', rootPath: '/home/api/demo', placeKind: 'app', placeName: 'demo', folder: 'demo', url: '/shell/demo_bash?session=two' }
  const gone = Object.assign({}, alive, { key: 'shell/demo_bash?session=three', shellSession: 'three', url: '/shell/demo_bash?session=three' })
  const p = await page(t, [Object.assign({}, hostTab, { members: [alive, gone], active: alive.key })], [
    ...listed,
    { id: alive.key, path: '/home/api/demo' },
  ])
  await until(() => p.frames().length === 2)
  assert.equal(p.strip().length, 2, 'the one that ended is not brought back (loading it would start it again)')
  assert.equal(p.shown().length, 1)
  assert.equal(p.shown()[0].getAttribute('src'), alive.url, 'the one that was showing is showing')
})

test('an agent window has no tabs and no +', { timeout: 5000 }, async (t) => {
  const agent = { key: '/plugin/codex/pinokio.js|/home/brain|s1', kind: 'agent', open: true, z: 1 }
  const p = await page(t, [agent], [{ id: 'agent', group: '/home/plugin/codex/pinokio.js?cwd=/home/brain&session=s1' }])
  await until(() => p.frames().length === 1)
  assert.equal(p.document.querySelector('.agent-dock__strip').hidden, true)
  assert.equal(p.document.querySelector('.agent-dock__strip-add'), null)
})

test('the terminals of a project share one window, as its tabs', { timeout: 5000 }, async (t) => {
  const p = await page(t, [], [inProject('one'), inProject('two')])
  await until(() => p.document.querySelector('.agent-bar__running-count')?.textContent === '2')
  const { openShell } = p.window.PinokioAgentBar
  assert.equal(openShell({ href: pageOf('one'), label: 'Shell' }, 'C:\\work\\shop'), true)
  assert.equal(openShell({ href: pageOf('two'), label: 'Shell' }, 'C:\\work\\shop'), true)
  assert.equal(openShell({ href: pageOf('one'), label: 'Shell' }, 'C:\\work\\shop'), true)
  assert.equal(p.document.querySelectorAll('.agent-bar-panel').length, 1)
  assert.deepEqual(p.frames().map((frame) => frame.getAttribute('src')), [pageOf('one'), pageOf('two')])
  assert.equal(p.shown()[0].getAttribute('src'), pageOf('one'), 'the one that was asked for is showing')
})

test('the list in a window opens an earlier session as a tab, by its name', { timeout: 5000 }, async (t) => {
  const p = await page(t, [], [inProject('one')])
  await until(() => p.document.querySelector('.agent-bar__running-count')?.textContent === '1')
  p.window.PinokioAgentBar.openShell({ href: pageOf('one'), label: 'Shell' }, PROJECT)
  p.document.querySelector('.agent-dock__strip-list').click()
  const row = await until(() => p.document.querySelector(`.agent-dock__sessions a[href="${EARLIER.url}"]`))
  row.click()
  assert.equal(p.document.querySelector('.agent-dock__sessions').hidden, true)
  assert.equal(p.shown()[0].getAttribute('src'), EARLIER.url)
  assert.equal(p.strip()[1].textContent, 'Fix the login')
})

test('the tabs of a project come back when the first shell has ended', { timeout: 5000 }, async (t) => {
  const tab = (session) => ({ key: `shell//c/work/shop_dev.cmd.plain?session=${session}`, kind: 'shell', label: 'Shell', shellId: 'shell//c/work/shop_dev.cmd.plain', shellSession: session, rootPath: PROJECT, placeKind: 'workspace', placeName: 'shop', folder: '', url: pageOf(session) })
  const p = await page(t, [{ ...tab('one'), open: true, z: 1, active: tab('one').key, members: [tab('two'), tab('three')] }], [inProject('two'), inProject('three')])
  await until(() => p.frames().length === 2)
  assert.deepEqual(p.frames().map((frame) => frame.getAttribute('src')), [pageOf('two'), pageOf('three')])
  assert.equal(p.shown()[0].getAttribute('src'), pageOf('two'))
})

test('Stop takes away the tab of that shell only, also when it is the first', { timeout: 8000 }, async (t) => {
  const running = [inProject('one'), inProject('two'), inProject('three')]
  const p = await page(t, [], running)
  await until(() => p.document.querySelector('.agent-bar__running-count')?.textContent === '3')
  const stopped = []
  p.window.Socket = class { run({ params }) { stopped.push(params.id.split('=')[1]); return Promise.resolve() } close() {} }
  for (const session of ['one', 'two', 'three']) p.window.PinokioAgentBar.openShell({ href: pageOf(session), label: 'Shell' }, PROJECT)
  // removed windows stay on the page until they have faded away
  const frames = () => [...p.document.querySelectorAll('.agent-bar-panel[data-open="true"] .agent-bar-panel__frame')].map((frame) => frame.getAttribute('src'))
  const stop = async () => {
    const button = p.document.querySelector('.agent-bar-panel[data-open="true"] .agent-dock__stop')
    button.click()
    await new Promise((resolve) => setTimeout(resolve, 650)) // a double-click does not stop
    button.click()
  }
  await stop()
  await until(() => frames().length === 2)
  assert.deepEqual([stopped, frames()], [['three'], [pageOf('one'), pageOf('two')]])
  running.pop()
  p.document.querySelector('.agent-dock__strip-main').click()
  await stop()
  await until(() => frames().length === 1)
  assert.deepEqual([stopped, frames()], [['three', 'one'], [pageOf('two')]])
})

test('a window says that it is opening until the page of its session is there', { timeout: 5000 }, async (t) => {
  const p = await page(t, [], [inProject('one')])
  await until(() => p.document.querySelector('.agent-bar__running-count')?.textContent === '1')
  p.window.PinokioAgentBar.openShell({ href: pageOf('one'), label: 'Shell' }, PROJECT)
  const loading = p.document.querySelector('.agent-dock__loading')
  assert.equal(loading.hidden, false)
  await until(() => loading.hidden)
  assert.equal(loading.hidden, true)
})
