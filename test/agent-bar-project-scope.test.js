// On the page of a project (an element with data-project-path), the docked bar
// (server/public/agent-bar-panel.js) shows the windows and tabs of that project
// only. The others wait, as saved, and come back on any other page.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const { JSDOM, ResourceLoader } = require('jsdom')

const script = (name) => fs.readFileSync(path.resolve(__dirname, '../server/public', name), 'utf8')
const STORE = 'pinokio.agentBar.dock.tabs'

class TerminalPage extends ResourceLoader {
  fetch() {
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

const shop = { key: 'shell/shop_dev?session=a', kind: 'shell', label: 'Shell', open: true, z: 2, shellId: 'shell/shop_dev', shellSession: 'a', rootPath: 'C:/work/shop', placeKind: 'workspace', placeName: 'shop', folder: '' }
const pinokio = { key: 'shell/pinokio_dev?session=b', kind: 'shell', label: 'Shell', open: true, z: 1, shellId: 'shell/pinokio_dev', shellSession: 'b', rootPath: 'C:/work/pinokio', placeKind: 'workspace', placeName: 'pinokio', folder: '' }
const running = [
  { id: shop.key, path: 'C:\\work\\shop', start_time: 1 },
  { id: pinokio.key, path: 'C:\\work\\pinokio', start_time: 2 },
]

async function page(t, projectPath) {
  const box = projectPath ? `<section data-project-path="${projectPath}"></section>` : ''
  const dom = new JSDOM(`<!doctype html><body class="main-sidebar-page"><header class="navheader"><h1><div class="flexible"></div></h1></header>${box}</body>`, {
    url: 'http://127.0.0.1:42000/projects/1',
    resources: new TerminalPage(),
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  })
  t.after(() => dom.window.close())
  const { window } = dom
  window.innerWidth = 1760
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  window.Element.prototype.getBoundingClientRect = () => ({ left: 300, top: 8, right: 900, bottom: 40, width: 600, height: 32 })
  window.sessionStorage.setItem(STORE, JSON.stringify([shop, pinokio]))
  window.fetch = async (url) => {
    if (url === '/info/shells') return { ok: true, json: async () => running }
    return { ok: true, json: async () => ({ menu: [{ href: '/pinokio/run/plugin/codex/pinokio.js', title: 'Codex', default: true }], projectShell: { items: [] } }) }
  }
  for (const name of ['agent-bar.js', 'shell-sessions.js', 'agent-bar-panel.js']) window.eval(script(name))
  await window.PinokioAgentBar.ready
  return {
    window,
    frames: () => Array.from(window.document.querySelectorAll('.agent-bar-panel__frame')),
    saved: () => JSON.parse(window.sessionStorage.getItem(STORE)),
  }
}

test('a project page shows only the window of that project, and keeps the others', { timeout: 5000 }, async (t) => {
  const p = await page(t, 'C:\\work\\shop')
  await until(() => p.frames().length >= 1)
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(p.frames().length, 1)
  assert.match(p.frames()[0].dataset.url, /shop_dev/)
  assert.equal(p.window.document.querySelectorAll('.agent-dock__tab').length, 1)
  const saved = p.saved()
  assert.deepEqual(saved.map((tab) => tab.key).sort(), [pinokio.key, shop.key].sort())
  assert.equal(saved.find((tab) => tab.key === pinokio.key).open, true, 'the other project keeps its window for later')
})

test('a page that is not a project shows all windows', { timeout: 5000 }, async (t) => {
  const p = await page(t, '')
  await until(() => p.frames().length === 2)
  assert.equal(p.frames().length, 2)
})
