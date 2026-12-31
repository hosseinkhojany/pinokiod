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

async function run(t, html, { url = 'http://localhost:42000/projects', answer = () => ({ ok: true }), confirm = true, before = [] } = {}) {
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
    const json = async () => {
      await new Promise(setImmediate)
      if (!window.document) await new Promise(() => {}) // the test is over: a closed page gets no answers
      return payload
    }
    return { ok: payload.ok !== false, status: 200, json }
  }
  window.Swal = { fire: async () => ({ isConfirmed: confirm }) }
  // jsdom cannot leave a page: where the script goes is written down instead
  const script = read('public/projects.js').replace(/location\.href = /g, 'window.went = ')
  Object.defineProperty(window, 'went', { set: (value) => went.push(value) })
  for (const name of ['busy.js', ...before]) window.eval(read(`public/${name}`))
  window.eval(script)
  const $ = (selector) => window.document.querySelector(selector)
  const until = async (check) => {
    for (let i = 0; !check(); i += 1) {
      assert.ok(i < 500, `waited too long for ${check}`)
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }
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
  const editor = () => [...page.window.document.querySelectorAll('[data-project-tools] button')].slice(1)
  await page.until(() => editor().length)
  assert.deepEqual(editor().map((node) => node.textContent), ['VS Code'])
  editor()[0].click()
  assert.deepEqual(opened, [['/pinokio/run/plugin/vscode/pinokio.js?cwd=%2Fme%2Fa+b%26c', '/me/a b&c']])
})

test('the terminals and earlier sessions of a project are listed, and open in the docked window', async (t) => {
  const page = await run(t, await project(), {
    before: ['shell-sessions.js'],
    answer: (to) => {
      if (to === '/info/shells') return [{ id: 'shell//me/demo_dev.bash.plain?session=s1', path: '/me/demo', shell: '/bin/bash', start_time: Date.now() }]
      if (to.startsWith('/home?')) return { items: [{ uri: 'claude:c1', name: 'Fix the login', provider_label: 'Claude', url: '/shell/terminals-claude-c1?session=c1', resume_capable: true, timestamp: Date.now() }] }
      return { ok: true, menu: [] }
    },
  })
  const opened = []
  page.window.PinokioAgentBar = { openShell: (shell, folder) => opened.push([shell.href, shell.said, folder]) }
  const rows = () => [...page.window.document.querySelectorAll('[data-project-sessions] .sessions-row')]
  await page.until(() => rows().length === 2)
  assert.ok(page.calls.some(([to]) => to.startsWith('/home?') && new URLSearchParams(to.slice(6)).get('workspace') === '/me/demo'))
  rows().forEach((row) => row.click())
  assert.deepEqual(opened, [['/shell/%2Fme%2Fdemo_dev.bash.plain?session=s1', '', '/me/demo'], ['/shell/terminals-claude-c1?session=c1', 'Fix the login', '/me/demo']])
  assert.deepEqual(page.went, [])
})

test('the files are closed until somebody opens them', async () => {
  const { document } = new JSDOM(await project()).window
  const files = document.querySelector('iframe.project-files')
  assert.equal(files.closest('details').open, false)
  assert.equal(files.getAttribute('loading'), 'lazy')
})

test('a button shows that the backend is at work, what came of it, and can be pressed again', async (t) => {
  let answer
  const page = await run(t, await project(), { answer: (to) => (to.endsWith('/reveal') ? new Promise((resolve) => { answer = resolve }) : { menu: [] }) })
  const button = page.$('[data-project-reveal]')
  const [done, error] = [page.$('[data-project-done]'), page.$('[data-project-error]')]
  const look = () => [button.disabled, button.getAttribute('aria-busy'), button.querySelector('i').className.includes('fa-spin'), done.hidden, error.hidden]
  const idle = [false, null, false]
  assert.match(page.$('[data-project-editors]').textContent, /Looking for editors/)
  await page.until(() => !page.$('[data-project-editors]'))
  button.click()
  button.click()
  assert.deepEqual(look(), [true, 'true', true, true, true])
  assert.equal(page.calls.filter(([to]) => to.endsWith('/reveal')).length, 1, 'a second press asks for nothing')
  answer({ ok: true })
  await page.until(() => !button.disabled)
  assert.deepEqual(look(), [...idle, false, true])
  button.click()
  answer({ ok: false, error: 'No such folder' })
  await page.until(() => !button.disabled)
  assert.deepEqual([...look(), error.textContent], [...idle, true, false, 'No such folder'])
})

test('Remove stays at work until the list opens, and is free again after an error', async (t) => {
  let ok = false
  const page = await run(t, await project({ missing: true }), { answer: () => ({ ok, error: 'busy' }) })
  const button = page.$('[data-project-remove]')
  button.click()
  await page.until(() => !page.$('[data-project-error]').hidden)
  assert.equal(button.disabled, false)
  ok = true
  button.click()
  await page.until(() => page.went.length)
  assert.deepEqual([button.disabled, button.textContent.trim()], [true, 'Remove from list'])
  page.window.dispatchEvent(new page.window.Event('pageshow')) // Back in the browser
  assert.deepEqual([button.disabled, button.querySelector('i')], [false, null])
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
  return { ...page, opened, asked, button }
}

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
