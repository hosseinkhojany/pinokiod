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
const view = (name, data) => ejs.renderFile(path.join(server, 'views', name), { theme: 'light', agent: 'web', person: null, ...data })
const list = (data = {}) => view('projects.ejs', { items: [], add: false, defaultParent: '/me/pinokio-projects', ...data })
const project = (data = {}, place = {}) => view('project.ejs', {
  project: { id: 'p1', name: 'demo', path: '/me/demo', missing: false, git: true, branch: 'main', remote: '', kinds: [], launcher: false, branches: [], ...data },
  workspace: null,
  place: { ...workspace(), id: 'p1', path: '/me/demo', main: true, ...place },
  workspaces: [],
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
    answer: (to) => (to.startsWith('/projects/folders') ? folders(to) : ok ? { ok, project: { id: 'p1' } } : { ok, error: 'Folder not found: /me/demo' }),
  })
  await page.until(() => shown(page, 'path').length)
  assert.equal(page.$('[data-project-dialog]').hidden, false)
  page.type('path', '/me/demo')
  page.submit('open')
  await page.until(() => !page.$('[data-project-error]').hidden)
  assert.equal(page.$('[data-project-error]').textContent, 'Folder not found: /me/demo')
  assert.equal(page.$('[name=path]').disabled, false)
  ok = true
  page.submit('open')
  await page.until(() => page.went.length)
  assert.deepEqual(page.calls.at(-1), ['/projects/open', { path: '/me/demo' }])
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
      if (to.startsWith('/projects/folders')) return folders(to)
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
  assert.deepEqual(page.calls.find(([to]) => to === '/projects/clone'), ['/projects/clone', { url: 'https://github.com/owner/repo', parent: '/me/pinokio-projects', name: 'repo' }])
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

// the folders of a computer, as /projects/folders tells them
const disk = {
  '': { path: '/me', parent: '/', items: [['code', true], ['notes.txt', false]], more: 0 },
  '/me': { path: '/me', parent: '/', items: [['code', true], ['notes.txt', false]], more: 0 },
  '/me/code': { path: '/me/code', parent: '/me', items: [], more: 0 },
  '/': { path: '/', parent: '', items: [['me', true]], more: 7 },
}
const folders = (to) => {
  const listed = disk[new URL(to, 'http://x').searchParams.get('path')]
  return listed ? { ok: true, ...listed, items: listed.items.map(([name, folder]) => ({ name, folder, path: `${listed.path}/${name}`.replace('//', '/') })) } : { ok: false, error: 'Folder not found' }
}
const shown = (page, name) => [...page.$(`[data-project-folders=${name}]`).querySelectorAll('.project-folders-item')].map((node) => [node.tagName, node.textContent])

test('Open local folder shows folders and files, and a click goes into a folder and picks it', async (t) => {
  const page = await run(t, await list({ add: true }), { answer: folders })
  const click = (text) => [...page.$('[data-project-folders=path]').querySelectorAll('button')].find((node) => node.textContent === text).click()
  await page.until(() => shown(page, 'path').length)
  assert.deepEqual(shown(page, 'path'), [['BUTTON', 'Up one folder'], ['BUTTON', 'code'], ['DIV', 'notes.txt']])
  assert.equal(page.$('.project-folders-path').textContent, '/me')
  // nothing is picked yet, so Open can not add the whole user folder by accident
  assert.equal(page.$('[name=path]').value, '')
  click('code')
  await page.until(() => page.$('[name=path]').value === '/me/code')
  assert.deepEqual(shown(page, 'path'), [['BUTTON', 'Up one folder'], ['DIV', 'This folder is empty.']])
  click('Up one folder')
  await page.until(() => page.$('[name=path]').value === '/me')
  click('Up one folder')
  await page.until(() => page.$('[name=path]').value === '/')
  assert.deepEqual(shown(page, 'path'), [['BUTTON', 'me'], ['DIV', '7 more are not shown. Type the path to get to them.']])
  // a typed path shows that folder; a wrong one says so and keeps the list
  const typed = (value) => { page.type('path', value); page.$('[name=path]').dispatchEvent(new page.window.Event('change')) }
  typed('/me/code')
  await page.until(() => page.$('.project-folders-path').textContent === '/me/code')
  typed('/nope')
  await page.until(() => !page.$('[data-project-error]').hidden)
  assert.equal(page.$('[data-project-error]').textContent, 'Folder not found')
  assert.equal(page.$('.project-folders-path').textContent, '/me/code')
})

test('the clone form shows the folders on request, and keeps the suggested one until another is picked', async (t) => {
  const page = await run(t, await list({ add: true }), { answer: folders })
  const browse = page.$('[data-project-browse]')
  const box = page.$('[data-project-folders=parent]')
  page.$('[data-project-mode=clone]').click()
  assert.deepEqual([box.hidden, browse.getAttribute('aria-expanded')], [true, 'false'])
  browse.click()
  await page.until(() => shown(page, 'parent').length)
  assert.deepEqual([box.hidden, browse.getAttribute('aria-expanded')], [false, 'true'])
  assert.equal(page.$('[name=parent]').value, '/me/pinokio-projects')
  box.querySelectorAll('button')[1].click()
  await page.until(() => page.$('[name=parent]').value === '/me/code')
  browse.click()
  assert.equal(box.hidden, true)
})

test('names of folders and files are text, never markup', async (t) => {
  const name = '<img src=x onerror=alert(1)>'
  const page = await run(t, await list({ add: true }), { answer: () => ({ ok: true, path: name, parent: '', items: [{ name, path: name, folder: true }, { name, path: name, folder: false }], more: 0 }) })
  await page.until(() => shown(page, 'path').length)
  assert.deepEqual(shown(page, 'path'), [['BUTTON', name], ['DIV', name]])
  assert.equal(page.$('[data-project-folders=path] img'), null)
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

// ---- workspaces ---------------------------------------------------------------
function workspace(data = {}) { return ({ id: 'w1', project_id: 'p1', path: '/me/ws', branch: 'x', command: 'npm run dev', missing: false, running: false, terminals: 0, shell: '/shell/workspace-w1?session=w1&path=%2Fme%2Fws', main: false, ...data }) }
const workspacePage = (data) => view('project.ejs', {
  project: { id: 'w1', name: 'demo', path: '/me/ws', missing: false, git: true, branch: 'x', remote: '', kinds: [], launcher: false, branches: [] },
  workspace: workspace(data),
  place: workspace(data),
  workspaces: [],
})
// what the page asks, and the answers to it; the plugin menu is not of interest here
async function runWorkspace(t, data, { answers = {}, confirm } = {}) {
  let now = workspace(data)
  const page = await run(t, await workspacePage(data), {
    confirm,
    answer: (to, sent) => {
      if (to === '/api/plugin/menu') return { ok: true, menu: [] }
      if (to.endsWith('/start')) now = { ...now, running: true, command: sent.command }
      if (to.endsWith('/stop')) now = { ...now, running: false, terminals: 0 }
      const action = to.split('/').pop()
      return answers[action] ? answers[action](sent) : { ok: true, workspace: now }
    },
  })
  const opened = []
  page.window.PinokioAgentBar = { openShell: (shell, folder) => opened.push([shell.href, folder]) }
  const asked = () => page.calls.map(([to]) => to.split('/').pop()).filter((to) => to !== 'menu')
  const button = (text) => [...page.window.document.querySelectorAll('button')].find((node) => node.textContent.trim() === text)
  const badge = () => page.$('[data-workspace-status]').textContent
  return { ...page, opened, asked, button, badge }
}

test('Create workspace sends the branch and goes to the new workspace, or says why not', async (t) => {
  let ok = false
  const page = await run(t, await project({ branches: ['main', 'dev'] }), { answer: (to) => (to.endsWith('/workspaces') ? (ok ? { ok, workspace: { id: 'w1' } } : { ok, error: 'taken' }) : { menu: [] }) })
  assert.deepEqual([...page.window.document.querySelectorAll('#project-branches option')].map((node) => node.value), ['main', 'dev'])
  const create = () => page.$('[data-workspace-new]').dispatchEvent(new page.window.Event('submit', { cancelable: true }))
  page.type('branch', 'x')
  create()
  await page.until(() => !page.$('[data-project-error]').hidden)
  assert.deepEqual([page.$('[data-project-error]').textContent, page.$('[data-workspace-new] button').disabled], ['taken', false])
  ok = true
  create()
  await page.until(() => page.went.length)
  assert.deepEqual(page.calls.at(-1), ['/projects/p1/workspaces', { branch: 'x' }])
  assert.deepEqual(page.went, ['/projects/p1/workspaces/w1'])
  assert.equal(new JSDOM(await project({ git: false })).window.document.querySelector('[data-workspace-new]'), null)
})

test('Start runs the command and shows it, Restart and Stop follow', async (t) => {
  const page = await runWorkspace(t, {})
  const hidden = (text) => page.button(text).classList.contains('task-hidden')
  assert.deepEqual([page.badge(), hidden('Stop'), hidden('Show output')], ['Stopped', true, true])
  page.type('command', 'npm start')
  const submit = () => page.$('[data-workspace-run]').dispatchEvent(new page.window.Event('submit', { cancelable: true }))
  submit()
  await page.until(() => page.button('Restart') && !page.button('Restart').disabled && !page.button('Stop').disabled)
  assert.deepEqual(page.calls.find(([to]) => to.endsWith('/start')), ['/projects/p1/workspaces/w1/start', { command: 'npm start' }])
  assert.deepEqual([hidden('Stop'), hidden('Show output')], [false, false])
  assert.deepEqual([page.badge(), page.opened], ['Running', [['/shell/workspace-w1?session=w1&path=%2Fme%2Fws', '/me/ws']]])
  submit()
  await page.until(() => page.opened.length === 2 && !page.button('Stop').disabled)
  assert.deepEqual(page.asked(), ['start', 'status', 'stop', 'start', 'status'])
  page.button('Stop').click()
  await page.until(() => page.button('Start') && !page.button('Start').disabled)
  assert.deepEqual([page.badge(), hidden('Stop')], ['Stopped', true])
})

test('a project runs without a workspace, and Stop leaves its terminals alone', async (t) => {
  let running = true
  const page = await run(t, await project({}, { running, terminals: 2 }), {
    confirm: false,
    answer: (to) => {
      if (to.endsWith('/stop')) running = false
      return to === '/api/plugin/menu' ? { menu: [] } : { ok: true, workspace: workspace({ id: 'p1', main: true, running, terminals: 2 }) }
    },
  })
  const stop = page.$('[data-workspace-stop]')
  assert.equal(stop.classList.contains('task-hidden'), false)
  stop.click() // no question: "confirm" above would answer it with no
  await page.until(() => page.$('[data-workspace-status]').textContent === 'Stopped')
  assert.ok(page.calls.some(([to]) => to === '/projects/p1/workspaces/p1/stop'))
  // two terminals are open, but this does not stop them
  assert.equal(stop.classList.contains('task-hidden'), true)
  assert.equal(page.$('a[href="/projects/p1/workspaces/p1/files"]').textContent, 'Edit files')
})

test('open terminals are named before they are stopped, and the status follows Pinokio', async (t) => {
  const page = await runWorkspace(t, { terminals: 2 }, { confirm: false })
  assert.equal(page.$('[data-workspace-terminals]').textContent, '2 terminals open')
  page.button('Stop').click()
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(page.asked(), [])
  const ended = await runWorkspace(t, { running: true }, { answers: { status: () => ({ ok: true, workspace: workspace() }) } })
  assert.equal(ended.badge(), 'Running')
  await ended.until(() => ended.badge() === 'Stopped')
})

test('Delete workspace asks, and asks again when work would be lost', async (t) => {
  const no = await runWorkspace(t, {}, { confirm: false })
  no.button('Delete workspace').click()
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(no.asked(), [])
  const asked = []
  const page = await runWorkspace(t, {}, { answers: { delete: (sent) => (sent.force ? { ok: true } : { ok: false, error: 'changes', changes: [' M a.txt', '?? b'] }) } })
  page.window.Swal.fire = async ({ title, text }) => { asked.push([title, text]); return { isConfirmed: asked.length < 3 } }
  page.button('Delete workspace').click()
  await page.until(() => page.went.length)
  assert.match(asked[0][1], /\/me\/ws .*\.env.*branch and its commits stay/)
  assert.equal(asked[1][1], ' M a.txt\n?? b')
  assert.deepEqual([page.calls.filter(([to]) => to.endsWith('/delete')).map(([, sent]) => sent), page.went], [[{}, { force: true }], ['/projects/p1']])
  // the second question answered with no
  const kept = await runWorkspace(t, {}, { answers: { delete: () => ({ ok: false, error: 'changes', changes: ['x'] }) } })
  let times = 0
  kept.window.Swal.fire = async () => ({ isConfirmed: (times += 1) === 1 })
  kept.button('Delete workspace').click()
  await kept.until(() => times === 2 && !kept.button('Delete workspace').disabled)
  assert.deepEqual([kept.went, kept.$('[data-project-error]').hidden], [[], true])
})
