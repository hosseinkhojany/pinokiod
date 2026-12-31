// The apps a developer or viewer was given: what the server tells of them (server/index.js) and the
// list on their page (server/public/given-apps.js). Who may ask is in people.test.js.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const { JSDOM } = require('jsdom')
const Server = require('../server/index.js')
const AppRegistry = require('../server/lib/app_registry')
const Anywhere = require('../kernel/anywhere')
const { buildServeConfig } = require('../kernel/anywhere/serve')

const read = (name) => fs.readFileSync(path.resolve(__dirname, '../server/public', name), 'utf8')

test('the address of an app is the one that works on the device that asks', async () => {
  const root = path.resolve('/managed')
  const script = path.join(root, 'api', 'paint', 'start.js')
  const anywhere = new Anywhere({})
  Object.assign(anywhere, {
    config: { enabled: true }, targets: [], appTargets: () => [], lastServeError: null,
    lastStatus: { Self: { DNSName: 'pinokio.tail1.ts.net.' } },
    lastServe: buildServeConfig({ dnsName: 'pinokio.tail1.ts.net', targets: [{ listen: 43000, target: 7860 }] }),
  })
  const kernel = {
    anywhere,
    path: (...parts) => path.join(root, ...parts),
    api: { listApps: async () => [], exists: async (dir) => dir === path.join(root, 'api', 'paint'), meta: async () => ({ title: 'Paint', description: 'Draws' }), running: {} },
    memory: { local: {} },
    peer: { host: '192.168.1.48', info: { '192.168.1.48': { port_mapping: { 7860: 42010 }, router_info: [{ internal_port: 7860, external_router: ['paint.home.localhost'] }] } } },
  }
  const server = Object.assign(Object.create(Server.prototype), { kernel, appRegistry: new AppRegistry({ kernel }) })
  const lan = { protocol: 'http', host: '192.168.1.48:42000' }
  const ask = async (source = lan) => { const { running, ready, url } = await server.describeGivenApp('paint', source); return [running, ready, url] }

  assert.deepEqual(await server.describeGivenApp('gone', lan), { id: 'gone', name: 'gone', missing: true })
  assert.equal((await server.describeGivenApp('..', lan)).missing, true)
  assert.deepEqual(await server.describeGivenApp('paint', lan), { id: 'paint', name: 'Paint', description: 'Draws', missing: false, running: false, ready: false, url: '' })
  kernel.api.running[script] = true
  assert.deepEqual(await ask(), [true, false, ''])
  kernel.memory.local[script] = { url: 'http://127.0.0.1:7860/ui' }
  assert.deepEqual(await ask(), [true, true, 'http://192.168.1.48:42010/ui'])
  assert.deepEqual(await ask({ protocol: 'https', host: 'pinokio.home.localhost' }), [true, true, 'https://paint.home.localhost/ui'])
  assert.deepEqual(await ask({ protocol: 'https', host: 'pinokio.tail1.ts.net' }), [true, true, 'https://pinokio.tail1.ts.net:43000/ui'])
  // no other device reaches this one
  kernel.memory.local[script] = { url: 'http://127.0.0.1:9999' }
  assert.deepEqual(await ask(), [true, true, ''])
})

const stopped = { id: 'my paint', name: 'Paint', missing: false, running: false, ready: false, url: '' }
const starting = { ...stopped, running: true }
const open = { ...starting, ready: true, url: 'http://192.168.1.48:42010/' }

function run(t, app, { mayRun = true, answer = () => ({ app }) } = {}) {
  const dom = new JSDOM(`<div data-app ${mayRun ? 'data-app-run' : ''}><span data-app-state></span><p data-app-note></p><div data-app-error hidden></div><div data-app-actions></div></div>`,
    { url: 'http://192.168.1.48:42000/projects', runScripts: 'outside-only', pretendToBeVisual: true })
  t.after(() => dom.window.close())
  const { window } = dom
  const calls = []
  const timers = []
  window.setTimeout = (action, ms) => { if (ms === 500) setImmediate(action); else timers.push(action) }
  window.document.querySelector('[data-app]').dataset.app = JSON.stringify(app)
  window.fetch = async (url, options) => {
    calls.push([url.replace('/projects/apps/my%20paint/', ''), options && JSON.parse(options.body)])
    const payload = await answer(calls.at(-1))
    return { ok: !payload.error, status: 500, json: async () => ({ ok: !payload.error, ...payload }) }
  }
  for (const name of ['busy.js', 'given-apps.js']) window.eval(read(name))
  const $ = (name) => window.document.querySelector(`[data-app-${name}]`)
  const buttons = () => [...$('actions').children].map((node) => node.textContent)
  const settle = async () => { for (let i = 0; i < 60; i += 1) await new Promise(setImmediate) }
  return {
    calls, $, buttons, settle,
    seen: () => [$('state').textContent, buttons()],
    press: async (label) => { [...$('actions').children].find((node) => node.textContent === label).click(); await settle() },
    poll: async () => { timers.shift()(); await settle() },
  }
}

test('each state shows what the role can do', async (t) => {
  const seen = (app, mayRun) => run(t, app, { mayRun }).seen()
  assert.deepEqual([stopped, starting, open, { ...open, url: '' }, { ...stopped, missing: true }].map((app) => seen(app, true)),
    [['Stopped', ['Start']], ['Running', ['Stop']], ['Running', ['Open', 'Stop']], ['Running', ['Stop']], ['Not found', []]])
  assert.deepEqual([stopped, starting, open].map((app) => seen(app, false)), [['Stopped', []], ['Running', []], ['Running', ['Open']]])
  const page = run(t, open)
  assert.deepEqual(['href', 'target', 'rel'].map((name) => page.$('actions').firstChild.getAttribute(name)), [open.url, '_blank', 'noopener'])
})

test('Start is at work until the app runs, and Open comes by itself', async (t) => {
  let now = stopped
  let free
  const page = run(t, stopped, { answer: async ([action]) => { if (action === 'start') await new Promise((resolve) => { free = resolve }); return { app: now } } })
  await page.press('Start')
  const button = page.$('actions').firstChild
  assert.deepEqual([button.disabled, button.getAttribute('aria-busy')], [true, 'true'])
  free()
  await new Promise(setImmediate)
  now = starting
  await page.settle()
  assert.deepEqual(page.seen(), ['Running', ['Stop']])
  assert.match(page.$('note').textContent, /Open shows here/)
  now = open
  await page.poll()
  assert.deepEqual(page.seen(), ['Running', ['Open', 'Stop']])
  now = stopped
  await page.press('Stop')
  assert.deepEqual([page.seen(), page.$('note').textContent], [['Stopped', ['Start']], 'Stopped.'])
})

test('an app that does not say what to start gives a choice', async (t) => {
  const page = run(t, stopped, { answer: ([action, body]) => (action === 'start' && !body.href ? { app: stopped, menu: [{ text: 'Go', href: 'go.js' }, { text: '', href: 'x.js' }] } : { app: action === 'start' ? starting : stopped }) })
  await page.press('Start')
  assert.deepEqual([page.buttons(), page.$('note').textContent], [['Go', 'x.js'], 'Choose what to start:'])
  await page.poll()
  assert.deepEqual(page.buttons(), ['Go', 'x.js'])
  await page.press('Go')
  assert.deepEqual([page.calls.at(-1), page.seen()], [['start', { href: 'go.js' }], ['Running', ['Stop']]])
})

test('what goes wrong is said, and the button works again', async (t) => {
  const failed = run(t, stopped, { answer: () => ({ error: 'No disk space.' }) })
  await failed.press('Start')
  assert.deepEqual([failed.$('error').hidden, failed.$('error').textContent, failed.$('actions').firstChild.disabled], [false, 'No disk space.', false])
  const ended = run(t, stopped)
  await ended.press('Start')
  assert.match(ended.$('note').textContent, /ended right away/)
  assert.deepEqual(ended.seen(), ['Stopped', ['Start']])
  const later = run(t, starting, { answer: () => ({ app: stopped }) })
  await later.poll()
  assert.deepEqual([later.seen(), later.$('note').textContent], [['Stopped', ['Start']], 'It has ended.'])
})
