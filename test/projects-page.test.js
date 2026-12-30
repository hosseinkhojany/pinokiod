// The Projects pages (server/views/projects.ejs, project.ejs, server/public/projects.js), and the
// two ways to them: the Welcome screen and the sidebar.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const ejs = require('ejs')
const { JSDOM } = require('jsdom')

const server = path.resolve(__dirname, '../server')
const read = (name) => fs.readFileSync(path.join(server, name), 'utf8')
const view = (name, data) => ejs.renderFile(path.join(server, 'views', name), { theme: 'light', agent: 'web', ...data })
const list = (data = {}) => view('projects.ejs', { items: [], add: false, defaultParent: '/me/pinokio-projects', ...data })
const project = (data = {}) => view('project.ejs', {
  project: { id: 'p1', name: 'demo', path: '/me/demo', missing: false, git: true, branch: 'main', remote: '', kinds: [], launcher: false, ...data },
})

async function run(t, html, { url = 'http://localhost:42000/projects', answer = () => ({ ok: true }), confirm = true } = {}) {
  const calls = []
  const went = []
  // only the page itself: the sidebar and the bars have tests of their own
  const body = html.replace(/<script[\s\S]*?<\/script>/g, '')
  const dom = new JSDOM(body, { url, runScripts: 'outside-only', pretendToBeVisual: true })
  t.after(() => dom.window.close())
  const { window } = dom
  window.fetch = async (to, options) => {
    const sent = options && options.body ? JSON.parse(options.body) : undefined
    calls.push([to, sent])
    const payload = await answer(to, sent)
    return { ok: payload.ok !== false, status: 200, json: async () => payload }
  }
  window.Swal = { fire: async () => ({ isConfirmed: confirm }) }
  // jsdom cannot leave a page: where the script goes is written down instead
  const script = read('public/projects.js').replace(/location\.href = /g, 'window.went = ')
  Object.defineProperty(window, 'went', { set: (value) => went.push(value) })
  window.eval(script)
  const $ = (selector) => window.document.querySelector(selector)
  const until = async (check) => { while (!check()) await new Promise((resolve) => setTimeout(resolve, 10)) }
  const type = (name, value) => {
    $(`[name=${name}]`).value = value
    $(`[name=${name}]`).dispatchEvent(new window.Event('input', { bubbles: true }))
  }
  const submit = (form) => $(`[data-project-form=${form}]`).dispatchEvent(new window.Event('submit', { cancelable: true }))
  return { window, $, calls, went, until, type, submit }
}

test('Welcome offers Explore, Create and Open / Clone Project', () => {
  const source = read('views/index.ejs')
  const welcome = source.slice(source.indexOf('<h1>Welcome.</h1>'))
  const block = welcome.slice(0, welcome.indexOf('</div>\n  <% } %>'.replace('\n', source.includes('\r\n') ? '\r\n' : '\n')))
  const { document } = new JSDOM(block).window
  assert.deepEqual([...document.querySelectorAll('.btn')].map((node) => node.textContent.trim()), ['Explore', 'Create', 'Open / Clone Project'])
  assert.equal(document.querySelector('a[href="/projects?add=1"]').textContent.trim(), 'Open / Clone Project')
})

test('the sidebar has Projects after My Apps, marked on its own pages', async () => {
  const { document } = new JSDOM(await list()).window
  const links = [...document.querySelectorAll('.main-sidebar a.main-sidebar-action')].map((node) => node.getAttribute('href'))
  assert.equal(links[links.indexOf('/home') + 1], '/projects')
  assert.equal(document.querySelector('a#projects').getAttribute('aria-current'), 'page')
})

test('names and paths are shown as text, never as markup', async () => {
  const bad = '"><img src=x onerror=alert(1)>'
  for (const html of [
    await list({ items: [{ id: 'p1', name: bad, path: bad, branch: bad }], defaultParent: bad }),
    await project({ name: bad, path: bad, branch: bad, remote: bad }),
  ]) assert.doesNotMatch(html, /<img src=x/)
})

test('a missing folder offers only Remove', async (t) => {
  const page = await run(t, await project({ missing: true }))
  assert.match(page.window.document.body.textContent, /Folder not found/)
  assert.equal(page.$('.home-shell-button[data-shell-folder="/me/demo"]'), null)
  assert.equal(page.$('[data-project-reveal]'), null)
  assert.ok(page.$('[data-project-remove]'))
  assert.deepEqual(page.calls, [])
})

test('Open sends the path and goes to the project, or says what is wrong', async (t) => {
  let ok = false
  const page = await run(t, await list({ add: true }), {
    answer: () => (ok ? { ok, project: { id: 'p1' } } : { ok, error: 'Folder not found: /me/demo' }),
  })
  assert.equal(page.$('[data-project-dialog]').hidden, false)
  page.type('path', '/me/demo')
  page.submit('open')
  await page.until(() => !page.$('[data-project-error]').hidden)
  assert.equal(page.$('[data-project-error]').textContent, 'Folder not found: /me/demo')
  assert.equal(page.$('[name=path]').disabled, false)
  ok = true
  page.submit('open')
  await page.until(() => page.went.length)
  assert.deepEqual(page.calls[1], ['/projects/open', { path: '/me/demo' }])
  assert.deepEqual(page.went, ['/projects/p1'])
})

test('the project name follows the URL until the user types one', async (t) => {
  const page = await run(t, await list({ add: true }))
  for (const [url, name] of [
    ['https://github.com/owner/repo.git', 'repo'], ['git@host:tool.git', 'tool'], ['https://host/a/my%20app/', 'my-20app'],
  ]) {
    page.type('url', url)
    assert.equal(page.$('[name=name]').value, name)
  }
  page.type('name', 'mine')
  page.type('url', 'https://github.com/owner/other')
  assert.equal(page.$('[name=name]').value, 'mine')
})

test('Clone shows progress, can be cancelled, and stays open until it ends', async (t) => {
  let status = 'running'
  const page = await run(t, await list({ add: true }), {
    answer: (to) => {
      if (to === '/projects/clone') return { ok: true, job: 'j1' }
      if (to.endsWith('/cancel')) { status = 'cancelled'; return { ok: true } }
      return { ok: true, status, progress: 'Receiving objects: 40%', error: status === 'cancelled' ? 'Clone cancelled.' : '' }
    },
  })
  page.$('[data-project-mode=clone]').click()
  assert.ok(page.$('[data-project-form=open]').classList.contains('task-hidden'))
  const cancel = page.$('[data-project-cancel]')
  assert.ok(cancel.classList.contains('task-hidden'))
  page.type('url', 'https://github.com/owner/repo')
  page.submit('clone')
  await page.until(() => /40%/.test(page.$('[data-project-progress]').textContent))
  assert.deepEqual(page.calls[0], ['/projects/clone', { url: 'https://github.com/owner/repo', parent: '/me/pinokio-projects', name: 'repo' }])
  page.$('.task-tool-sheet-backdrop').click()
  assert.equal(page.$('[data-project-dialog]').hidden, false)
  assert.equal(cancel.classList.contains('task-hidden'), false)
  cancel.click()
  await page.until(() => !page.$('[data-project-error]').hidden)
  assert.equal(page.$('[data-project-error]').textContent, 'Clone cancelled.')
  assert.ok(cancel.classList.contains('task-hidden'))
  assert.deepEqual(page.went, [])
  page.$('[data-project-close]').click()
  assert.equal(page.$('[data-project-dialog]').hidden, true)
})

test('Browse is offered only on the computer Pinokio runs on', async (t) => {
  const html = await list()
  for (const [url, offered] of [
    ['http://localhost:42000/projects', true], ['http://127.0.0.1:42000/projects', true], ['https://pinokio.localhost/projects', true],
    ['http://192.168.1.5:42000/projects', false], ['https://box.tail1.ts.net/projects', false], ['https://localhost.example.com/projects', false],
  ]) {
    const page = await run(t, html, { url })
    assert.equal(page.$('[data-project-browse=path]').classList.contains('task-hidden'), !offered, url)
  }
})

test('the folder picker fills in the path, and leaves the dialog usable while it is open or when it fails', async (t) => {
  const page = await run(t, await list({ add: true }))
  let answer
  page.window.Socket = class { run(rpc, ondata) { assert.equal(rpc.method, 'kernel.bin.filepicker'); answer = ondata; return new Promise(() => {}) } close() {} }
  const browse = page.$('[data-project-browse=path]')
  browse.click()
  assert.deepEqual([browse.disabled, page.$('[name=path]').disabled, page.$('[data-project-close]').disabled], [true, false, false])
  answer({ type: 'result', data: { paths: ['/me/picked'] } })
  await page.until(() => !browse.disabled)
  assert.equal(page.$('[name=path]').value, '/me/picked')
  browse.click()
  answer({ type: 'error', data: {} })
  await page.until(() => !browse.disabled)
  assert.match(page.$('[data-project-error]').textContent, /Type the path instead/)
  assert.equal(page.$('[name=path]').value, '/me/picked')
})

test('a project opens in the desktop editors, with its folder', async (t) => {
  const page = await run(t, await project({ path: '/me/a b&c' }), {
    answer: () => ({ menu: [
      { title: 'VS Code', category: 'ide', href: '/pinokio/run/plugin/vscode/pinokio.js' },
      { title: 'Codex', category: 'cli', href: '/pinokio/run/plugin/codex/pinokio.js' },
    ] }),
  })
  const opened = []
  page.window.PinokioAgentBar = { openShell: (shell, folder) => opened.push([shell.href, folder]) }
  const editor = () => [...page.window.document.querySelectorAll('[data-project-tools] button')].slice(2)
  await page.until(() => editor().length)
  assert.deepEqual(editor().map((node) => node.textContent), ['VS Code'])
  editor()[0].click()
  assert.deepEqual(opened, [['/pinokio/run/plugin/vscode/pinokio.js?cwd=%2Fme%2Fa+b%26c', '/me/a b&c']])
})

test('Remove asks first', async (t) => {
  const no = await run(t, await project({ missing: true }), { confirm: false })
  no.$('[data-project-remove]').click()
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(no.calls, [])
  const yes = await run(t, await project({ missing: true }))
  yes.$('[data-project-remove]').click()
  await yes.until(() => yes.went.length)
  assert.deepEqual([yes.calls, yes.went], [[['/projects/p1/remove', {}]], ['/projects']])
})
