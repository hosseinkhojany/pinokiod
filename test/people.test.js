// People, their roles and what they reach (server/lib/people.js, server/lib/access.js,
// server/routes/people.js), through a real server on this computer.
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const express = require('express')
const { JSDOM } = require('jsdom')

void Headers // loads fetch now: go-get-folder-size (kernel/util) replaces the global clock fetch takes when it loads
const Shells = require('../kernel/shells')
const Store = require('../kernel/store')
const Access = require('../server/lib/access')
const Projects = require('../server/lib/projects')
const Workspaces = require('../server/lib/workspaces')
const registerFileRoutes = require('../server/routes/files')
const registerPeopleRoutes = require('../server/routes/people')
const registerProjectRoutes = require('../server/routes/projects')

const serverRoot = path.join(__dirname, '../server')
const read = (name) => fs.readFileSync(path.join(serverRoot, name), 'utf8')
const status = (code, message) => (error) => error.status === code && (!message || message.test(error.message))

async function setup(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'people-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
  const store = Object.assign(Object.create(Store.prototype), { root })
  fs.writeFileSync(path.join(root, 'config.json'), '{}')
  for (const app of ['notes', 'my paint', 'workspaces']) fs.mkdirSync(path.join(root, 'api', app), { recursive: true })
  const listApps = async () => fs.readdirSync(path.join(root, 'api')).map((id) => ({ id, title: id === 'notes' ? 'Notes <b>App</b>' : '' }))
  const kernel = { homedir: root, api: { listApps }, path: (...parts) => path.join(root, ...parts), store, peer: { peer_active: true }, shell: { shells: [], isPathWithin: Shells.prototype.isPathWithin } }
  const access = new Access({ kernel })
  const closed = []
  access.people.changed = (id) => closed.push(id)
  const projects = new Projects({ kernel, home: root })
  const workspaces = new Workspaces({ kernel, projects, home: root })
  const project = (name) => { fs.mkdirSync(path.join(root, name)); return projects.add(path.join(root, name)) }
  const [shop, secret] = [project('shop'), project('secret')]
  const workspace = (of, command = 'npm run dev') => {
    const item = { id: crypto.randomUUID(), project_id: of.id, path: path.join(root, 'pinokio-workspaces', of.name, 'x'), branch: 'x', command }
    fs.mkdirSync(item.path, { recursive: true })
    workspaces.save(item)
    return item
  }
  const all = { root, kernel, access, people: access.people, closed, projects, workspaces, shop, secret, open: workspace(shop), hidden: workspace(secret) }

  const app = express()
  app.set('views', path.join(serverRoot, 'views'))
  app.set('view engine', 'ejs')
  app.use(access.routes())
  app.use(express.json())
  const getPageContext = () => ({ theme: 'light', agent: 'web' })
  const ran = []
  const apps = {
    describe: async (id) => ({ id, name: id, description: '', missing: false, running: false, ready: false, url: '' }),
    start: async (id, href) => { if (!href) return { menu: [{ text: 'Go', href: 'go.js' }] }; ran.push(`start ${id} ${href}`); return { url: '' } },
    stop: async (id) => { ran.push(`stop ${id}`) },
  }
  registerProjectRoutes(app, { kernel, apps, projects, workspaces, getPageContext, audit: (req, what) => access.audit(req, what) })
  registerPeopleRoutes(app, { kernel, access, getPageContext })
  registerFileRoutes(app, {
    kernel, audit: (req, what) => access.audit(req, what), projectFolder: (person, folder) => access.people.folder(person, folder),
    exists: async (folder) => fs.existsSync(folder),
  })
  app.use((error, req, res, next) => res.status(error.status || 500).json({ error: error.message }))
  app.get('/shell/:id', (req, res) => res.json({ id: req.params.id, query: req.query }))
  app.all('*', (req, res) => res.send('PINOKIO'))
  const server = http.createServer(app)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  const { port } = server.address()
  // from this computer, or from another device with the cookie of a person
  const ask = (url, { as, method = 'GET', body, headers = {} } = {}) => new Promise((resolve, reject) => {
    const device = as === undefined ? {} : { host: '192.168.1.48:42010', 'x-forwarded-for': '192.168.1.9', cookie: as ? `pinokio_access=${as.token}` : '' }
    const text = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body)
    const type = typeof body === 'string' ? 'application/x-www-form-urlencoded' : 'application/json'
    const req = http.request({ host: '127.0.0.1', port, path: url, method, headers: { host: `localhost:${port}`, ...device, ...(text === undefined ? {} : { 'content-type': type }), ...headers } }, (res) => {
      let data = ''
      res.on('data', (chunk) => { data += chunk })
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: data, json: () => JSON.parse(data), page: () => new JSDOM(data).window.document }))
    })
    req.on('error', reject)
    req.end(text)
  })
  return { ...all, ask, ran }
}
const add = (all, role, name = role, projects = [all.shop.id]) => all.people.add({ name, role, projects })

// ---- the list ----------------------------------------------------------------
test('people are added, changed and removed, with a code of their own', async (t) => {
  const all = await setup(t)
  const { people, closed, shop, secret, kernel } = all
  const ann = people.add({ name: '  Ann   Lee ', role: 'developer', projects: [shop.id, 'unknown', shop.id] })
  assert.deepEqual([ann.name, ann.projects], ['Ann Lee', [shop.id]])
  assert.match(ann.code, /^[A-Z2-9]{8}$/)
  assert.match(ann.token, /^[0-9a-f]{64}$/)
  assert.notEqual(ann.code, all.access.login().code)
  for (const [input, code] of [[{ name: '', role: 'viewer' }, 400], [{ name: 'x'.repeat(61), role: 'viewer' }, 400], [{ name: 'B', role: 'owner' }, 400], [{ name: 'B', role: '__proto__' }, 400], [{ name: 'ann lee', role: 'viewer' }, 409], [undefined, 400]]) {
    assert.throws(() => people.add(input), status(code))
  }
  const changed = people.update(ann.id, { name: 'Ann Lee', role: 'viewer', projects: [secret.id] })
  assert.deepEqual([changed.role, changed.projects, changed.code], ['viewer', [secret.id], ann.code])
  assert.notEqual(people.renew(ann.id).token, ann.token)
  // kept over a restart
  assert.equal(new Access({ kernel }).people.get(ann.id).name, 'Ann Lee')
  people.remove(ann.id)
  assert.deepEqual([people.list(), closed], [[], [ann.id, ann.id, ann.id, ann.id]])
  for (const call of [() => people.update(ann.id, {}), () => people.renew(ann.id), () => people.remove(ann.id)]) assert.throws(call, status(404))
})

// ---- signing in ----------------------------------------------------------------
test('each code signs in as its own person, and a changed code signs out', async (t) => {
  const all = await setup(t)
  const { access, people, ask } = all
  const [admin, dev] = [add(all, 'admin'), add(all, 'developer')]
  const enter = async (code) => {
    const answer = await ask('/access', { as: null, method: 'POST', body: new URLSearchParams({ code, next: '/' }).toString() })
    return [answer.status, /pinokio_access=([0-9a-f]*)/.exec(String(answer.headers['set-cookie']))?.[1]]
  }
  assert.deepEqual(await enter(access.code()), [303, access.login().token])
  assert.deepEqual(await enter(Access.readable(admin.code).toLowerCase()), [303, admin.token])
  assert.deepEqual(await enter(dev.code), [303, dev.token])
  assert.deepEqual(await enter('AAAAAAAA'), [401, undefined])
  const who = (person) => access.who({ headers: { host: 'x', 'x-forwarded-for': '192.168.1.9', cookie: `pinokio_access=${person.token}` }, socket: { remoteAddress: '127.0.0.1' } })
  assert.deepEqual([access.login(), admin, dev, { token: '0'.repeat(64) }].map(who), ['signed in', 'signed in', 'person', ''])
  // an admin reaches all of Pinokio, a developer is sent to the projects
  assert.equal((await ask('/terminals/x', { as: admin })).text, 'PINOKIO')
  assert.deepEqual([(await ask('/', { as: dev })).headers.location, (await ask('/terminals/x', { as: dev })).status], ['/projects', 403])
  // rights are read live
  people.update(admin.id, { name: 'admin', role: 'viewer', projects: [] })
  assert.equal((await ask('/terminals/x', { as: admin })).status, 403)
  people.renew(dev.id)
  assert.equal((await ask('/projects', { as: dev })).status, 401)
  const fresh = people.get(dev.id)
  assert.equal((await ask('/projects', { as: fresh })).status, 200)
  const out = await ask('/access/sign-out', { as: fresh, method: 'POST', body: '' })
  assert.deepEqual([out.status, out.headers.location, /pinokio_access=;/.test(String(out.headers['set-cookie']))], [303, '/access', true])
  people.remove(dev.id)
  assert.equal((await ask('/projects', { as: fresh })).status, 401)
})

test('the super admin is built in, with a code that stays until the owner changes it', async (t) => {
  const all = await setup(t)
  const { access, people, ask, closed, kernel } = all
  const [admin, dev] = [add(all, 'admin'), add(all, 'developer')]
  const code = access.code()
  assert.equal(new Access({ kernel }).code(), code)
  assert.throws(() => people.add({ name: 'Super  Admin', role: 'viewer' }), status(409))
  for (const call of ['', '/new-code', '/remove']) assert.equal((await ask(`/people/super-admin${call}`, { method: 'POST', body: { name: 'x', role: 'viewer' } })).status, 404)
  // shown to the owner only
  const own = () => access.login()
  assert.ok((await ask('/people')).text.includes(code))
  assert.ok((await ask('/people', { as: own() })).text.includes(code))
  const seen = await ask('/people', { as: admin })
  assert.deepEqual([seen.status, seen.text.includes(code), !!seen.page().querySelector('[data-super-admin]')], [200, false, false])
  const change = (value, as) => ask('/people/super-admin/code', { as, method: 'POST', body: { code: value } })
  for (const as of [admin, dev]) assert.equal((await change('OWNCODE2027', as)).status, 403)
  for (const [bad, expected] of [['short', 400], ['', 400], [undefined, 400], ['x'.repeat(33), 400], ['--------------', 400], [dev.code, 409]]) assert.equal((await change(bad)).status, expected, String(bad))
  assert.equal(access.code(), code)
  // the device that changes it stays signed in, the others do not
  const before = own()
  closed.length = 0
  const answer = await change('own code 2027', before)
  assert.equal(answer.status, 200)
  assert.equal(/pinokio_access=([0-9a-f]+)/.exec(String(answer.headers['set-cookie']))[1], own().token)
  assert.deepEqual([access.code(), closed], ['OWNCODE2027', ['super-admin']])
  assert.deepEqual([(await ask('/people', { as: before })).status, (await ask('/people', { as: own() })).status, (await ask('/people', { as: admin })).status], [401, 200, 200])
  assert.deepEqual(people.recent(1)[0].what, 'changed the code of the super admin')
  assert.equal(fs.readFileSync(people.auditFile(), 'utf8').includes('OWNCODE'), false)
})

// ---- what is open ----------------------------------------------------------------
test('nothing of Pinokio is open to a developer or viewer but the named addresses', async (t) => {
  const all = await setup(t)
  const [dev, viewer] = [all.people.add({ name: 'developer', role: 'developer', projects: [all.shop.id], apps: ['notes'] }), add(all, 'viewer')]
  // every route of the server, with a real id where one is expected
  const files = ['index.js', ...fs.readdirSync(path.join(serverRoot, 'routes')).map((name) => `routes/${name}`), 'lib/agent_jobs.js', 'lib/brain.js']
  const routes = files.flatMap((file) => [...read(file).matchAll(/^(?!\s*\/\/).*?\b(?:app|router)\.(get|post|put|delete|use|all)\(\s*(["'`])(\/[^"'`]*)\2/gm)]
    .map(([, method, , url]) => [method, `${{ 'routes/projects.js': '/projects', 'routes/people.js': '/people' }[file] || ''}${url}`]))
  assert.ok(routes.length > 250, `found ${routes.length}`)
  const open = new Set()
  for (const [method, url] of routes) {
    for (const id of [all.shop.id, all.open.id, `workspace-${all.open.id}`, 'x']) {
      const real = url.replace(':workspace', all.open.id).replace(':app', 'notes').replace(/:\w+/g, id).replace(/\*/g, 'x')
      for (const verb of ['use', 'all'].includes(method) ? ['GET', 'POST'] : [method.toUpperCase()]) if (all.people.may(dev, verb, real)) open.add(`${verb} ${url}`)
    }
  }
  const base = '/projects/:id'
  assert.deepEqual([...open].sort(), [
    'GET /api/files/list', 'GET /api/files/read', 'GET /api/files/search', 'POST /api/files/delete', 'POST /api/files/rename', 'POST /api/files/save',
    `GET ${base}`, `GET ${base}/workspaces/:workspace`, `GET ${base}/workspaces/:workspace/files`, `GET ${base}/workspaces/:workspace/status`, 'GET /shell/:id', 'GET /xterm_config',
    'GET /projects/apps/:app/status', 'POST /projects/apps/:app/start', 'POST /projects/apps/:app/stop',
    `POST ${base}/workspaces`, `POST ${base}/workspaces/:workspace/delete`, `POST ${base}/workspaces/:workspace/start`, `POST ${base}/workspaces/:workspace/stop`,
  ].sort())
  for (const [method, url] of [
    ['GET', '/Projects'], ['GET', '/projects/'], ['GET', '/projects/folders'], ['POST', '/projects/open'], ['POST', '/projects/clone'], ['POST', `/projects/${all.shop.id}/remove`],
    ['POST', `/projects/${all.shop.id}/reveal`], ['GET', `/projects/${all.shop.id}/../../info/shells`], ['GET', `/projects/${all.shop.id}/`], ['GET', '/shell/x'],
    ['GET', `/shell/workspace-${all.open.id}-terminal/x`], ['DELETE', `/projects/${all.shop.id}`], ['GET', '/people'], ['POST', '/people'], ['POST', '/access/new-code'], ['GET', '/info/home-server'],
  ]) {
    assert.equal(all.people.may(dev, method, url), false, `${method} ${url}`)
    assert.equal((await all.ask(url, { as: dev, method, body: method === 'POST' ? {} : undefined })).status, 403, `${method} ${url}`)
  }
  // the files the pages are made of, and no others
  assert.equal((await all.ask('/style.css', { as: viewer })).status, 200)
  assert.equal((await all.ask('/config.json', { as: viewer })).status, 403)
})

test('people see only the projects they were given, and a viewer changes nothing', async (t) => {
  const all = await setup(t)
  const { ask, shop, secret, open, hidden } = all
  const [dev, viewer, nobody] = [add(all, 'developer'), add(all, 'viewer'), add(all, 'viewer', 'new', [])]
  const links = async (as) => [...(await ask('/projects', { as })).page().querySelectorAll('.task-list-link')].map((node) => node.getAttribute('href'))
  assert.deepEqual(await links(undefined), [`/projects/${shop.id}`, `/projects/${secret.id}`])
  assert.deepEqual([await links(dev), await links(viewer), await links(nobody)], [[`/projects/${shop.id}`], [`/projects/${shop.id}`], []])
  for (const as of [dev, viewer]) {
    assert.equal((await ask(`/projects/${shop.id}/workspaces/${open.id}/status`, { as })).json().workspace.id, open.id)
    for (const url of [`/projects/${secret.id}`, `/projects/${secret.id}/workspaces/${hidden.id}`, `/projects/${secret.id}/workspaces/${hidden.id}/status`, `/shell/workspace-${hidden.id}?session=${hidden.id}`]) {
      assert.equal((await ask(url, { as })).status, 403, url)
    }
    // a workspace of another project, asked for through one's own
    assert.equal((await ask(`/projects/${shop.id}/workspaces/${hidden.id}/status`, { as })).status, 404)
    assert.equal((await ask(`/projects/${shop.id}/workspaces/${hidden.id}/delete`, { as, method: 'POST', body: { force: true } })).status, as === dev ? 404 : 403)
  }
  assert.ok(fs.existsSync(hidden.path))
  for (const action of ['start', 'stop', 'delete']) assert.equal((await ask(`/projects/${shop.id}/workspaces/${open.id}/${action}`, { as: viewer, method: 'POST', body: { command: 'x', force: true } })).status, 403)
  assert.equal((await ask(`/projects/${shop.id}/workspaces/${open.id}/stop`, { as: dev, method: 'POST', body: {} })).json().ok, true)
  // another website, with the cookie of a developer
  assert.equal((await ask(`/projects/${shop.id}/workspaces/${open.id}/stop`, { as: dev, method: 'POST', body: {}, headers: { origin: 'https://evil.example' } })).status, 403)
})

test('the pages offer what the role can use', async (t) => {
  const all = await setup(t)
  const { ask, shop, open } = all
  all.kernel.shell.shells.push({ id: all.workspaces.shellId(open), path: open.path })
  const [dev, viewer] = [add(all, 'developer'), add(all, 'viewer', '<b>Vi</b>')]
  const at = `/projects/${shop.id}/workspaces/${open.id}`
  const page = async (as) => (await ask(at, { as })).page()
  const has = (document, selector) => !!document.querySelector(selector)
  const seen = (document) => ['iframe.project-files', '[data-workspace-delete]', 'a[href*="-terminal?"]', '[data-project-tools]', '.main-sidebar', '[action="/access/sign-out"]'].map((selector) => has(document, selector))
  assert.deepEqual(seen(await page(undefined)), [true, true, false, true, true, false])
  assert.deepEqual(seen(await page(dev)), [true, true, true, false, false, true])
  const own = await page(viewer)
  assert.deepEqual(seen(own), [false, false, false, false, false, true])
  assert.equal(own.querySelector('.task-list-link, a[href^="/shell/"]').getAttribute('href').split('?')[0], `/shell/workspace-${open.id}`)
  assert.match(own.querySelector('header').textContent, /<b>Vi<\/b>/)
  const project = (await ask(`/projects/${shop.id}`, { as: viewer })).page()
  // the Create dialog is not theirs, and a workspace is not made an app
  const makeApp = async (url, as) => /Make an app/.test((await ask(url, { as })).text)
  assert.deepEqual([await makeApp(`/projects/${shop.id}`), await makeApp(`/projects/${shop.id}`, dev), await makeApp(`/projects/${shop.id}`, viewer), await makeApp(at)], [true, false, false, false])
  assert.deepEqual(['[data-project-remove]', 'iframe.project-files'].map((selector) => has(project, selector)), [false, false])
  assert.equal(has((await ask('/projects', { as: dev })).page(), '[data-project-dialog]'), false)
})

test('people see the apps they were given: a developer starts and stops them, a viewer opens them', async (t) => {
  const all = await setup(t)
  const { ask, people, ran } = all
  const give = (role, name, apps) => people.add({ name, role, projects: [], apps })
  const [dev, viewer, nobody] = [give('developer', 'Dee', ['my paint', 'workspaces', 'unknown', '..', 'notes/x']), give('viewer', 'Vi', ['my paint']), give('developer', 'new')]
  assert.deepEqual([dev.apps, viewer.apps, nobody.apps], [['my paint', 'workspaces'], ['my paint'], []])
  const rows = async (as) => [...(await ask('/projects', { as })).page().querySelectorAll('[data-app]')].map((row) => [JSON.parse(row.dataset.app).id, row.hasAttribute('data-app-run')])
  assert.deepEqual([await rows(dev), await rows(viewer), await rows(nobody), await rows(undefined)], [[['my paint', true], ['workspaces', true]], [['my paint', false]], [], []])
  const at = (app, action) => `/projects/apps/${encodeURIComponent(app)}/${action}`
  const post = (app, action, as, body = {}) => ask(at(app, action), { as, method: 'POST', body })
  for (const as of [dev, viewer]) assert.equal((await ask(at('my paint', 'status'), { as })).json().app.id, 'my paint')
  assert.equal((await ask(at('workspaces', 'status'), { as: dev })).json().app.id, 'workspaces')
  // a choice is only shown; what was chosen is started
  assert.deepEqual((await post('my paint', 'start', dev)).json().menu, [{ text: 'Go', href: 'go.js' }])
  assert.equal((await post('my paint', 'start', dev, { href: 'go.js' })).json().app.id, 'my paint')
  assert.equal((await post('my paint', 'stop', dev)).status, 200)
  for (const [app, action, as] of [['my paint', 'start', viewer], ['my paint', 'stop', viewer], ['notes', 'start', dev], ['notes', 'stop', dev], ['my paint', 'start', nobody], ['my paint', 'remove', dev], ['../api/my paint', 'start', dev]]) {
    assert.equal((await post(app, action, as)).status, 403, `${app} ${action}`)
  }
  for (const url of [at('notes', 'status'), '/projects/apps/%E0%A4%A/status', '/projects/apps/my%20paint', '/projects/apps/my%20paint/status/']) assert.equal((await ask(url, { as: dev })).status, 403, url)
  assert.equal((await post('my paint', 'stop', dev, 'x=1')).status, 400)
  assert.deepEqual(ran, ['start my paint go.js', 'stop my paint'])
  assert.deepEqual(people.recent().map(({ who, what }) => `${who}: ${what}`), ['Dee: stopped the app my paint', 'Dee: started the app my paint'])
  // rights are read live, and somebody from before there were apps has none
  people.save(people.list().map(({ apps, ...person }) => person), dev.id)
  assert.equal((await ask(at('my paint', 'status'), { as: dev })).status, 403)
  assert.deepEqual([(await ask('/projects', { as: dev })).status, (await ask('/people')).status], [200, 200])
})

test('the People page gives apps by their title', async (t) => {
  const all = await setup(t)
  const { ask, people } = all
  const { person } = (await ask('/people', { method: 'POST', body: { name: 'Bo', role: 'viewer', projects: [all.shop.id], apps: ['notes'] } })).json()
  assert.deepEqual(person.apps, ['notes'])
  assert.equal(people.recent(1)[0].what, 'added Bo, viewer of shop, the app notes')
  const page = (await ask('/people')).page()
  const form = page.querySelector(`[data-person="${person.id}"]`)
  assert.deepEqual([...form.querySelectorAll('[name=apps]')].map((box) => [box.value, box.hasAttribute('checked')]), [['my paint', false], ['notes', true], ['workspaces', false]])
  assert.match(form.closest('.person').textContent, /Projects: shop\s+·\s+My Apps: Notes <b>App<\/b>/)
})

test('developers edit the files of their projects, without a workspace, and no others', async (t) => {
  const all = await setup(t)
  const { ask, root, shop, secret, open, hidden } = all
  const [dev, viewer] = [add(all, 'developer', 'Dee'), add(all, 'viewer')]
  fs.writeFileSync(path.join(shop.path, 'a.txt'), 'one')
  fs.writeFileSync(path.join(secret.path, 'a.txt'), 'secret')
  const encode = (folder) => Buffer.from(folder).toString('base64')
  const query = (folder, file) => `?${new URLSearchParams({ workspace: 'x', root: encode(folder), path: file })}`
  const get = (folder, file, as = dev) => ask(`/api/files/read${query(folder, file)}`, { as })
  const post = (action, folder, body, as = dev) => ask(`/api/files/${action}`, { as, method: 'POST', body: { workspace: 'x', root: encode(folder), ...body } })
  assert.equal((await get(shop.path, 'a.txt')).json().content, 'one')
  assert.equal((await post('save', shop.path, { path: 'a.txt', content: 'two' })).status, 200)
  assert.equal(fs.readFileSync(path.join(shop.path, 'a.txt'), 'utf8'), 'two')
  assert.equal((await post('rename', shop.path, { path: 'a.txt', name: 'b.txt' })).status, 200)
  assert.deepEqual((await ask(`/api/files/list${query(shop.path, '')}`, { as: dev })).json().entries.map((item) => item.name), ['b.txt'])
  assert.equal((await ask(`/api/files/list${query(open.path, '')}`, { as: dev })).status, 200)
  // search: by part of the name, in sub folders, not in node_modules, and only in the projects of the developer
  for (const folder of ['src', 'node_modules']) fs.mkdirSync(path.join(shop.path, folder))
  for (const file of ['src/Deep.txt', 'node_modules/deep.txt']) fs.writeFileSync(path.join(shop.path, file), '')
  const search = (folder, text, as = dev) => ask(`/api/files/search${query(folder, '')}&q=${encodeURIComponent(text)}`, { as })
  assert.deepEqual((await search(shop.path, 'DEEP')).json().entries.map((item) => item.path), ['src/Deep.txt'])
  assert.equal((await search(shop.path, ' ')).status, 400)
  assert.equal((await search(secret.path, 'a')).status, 403)
  // the owner, who is not asked for a project
  assert.equal((await ask(`/api/files/read${query(secret.path, 'a.txt')}`)).status, 200)
  // folders of others, above, or not a project
  for (const folder of [secret.path, hidden.path, root, path.join(shop.path, '..'), path.join(shop.path, '..', 'secret'), path.join(root, 'nope'), '']) {
    assert.equal((await get(folder, 'a.txt')).status, 403, folder)
    assert.equal((await post('save', folder, { path: 'a.txt', content: 'x' })).status, 403, folder)
    assert.equal((await post('delete', folder, { path: 'a.txt' })).status, 403, folder)
  }
  assert.equal((await ask('/api/files/read?workspace=x&path=a.txt', { as: dev })).status, 403)
  for (const file of ['../secret/a.txt', '..\\secret\\a.txt', 'x/../../secret/a.txt']) assert.equal((await get(shop.path, file)).status, 400, file)
  // a link in the repository that leads out of it
  fs.symlinkSync(secret.path, path.join(shop.path, 'link'), 'junction')
  assert.equal((await get(shop.path, 'link/a.txt')).status, 400)
  assert.equal((await post('save', shop.path, { path: 'link/a.txt', content: 'x' })).status, 400)
  assert.equal((await post('delete', shop.path, { path: 'link' })).status, 400)
  assert.equal(fs.readFileSync(path.join(secret.path, 'a.txt'), 'utf8'), 'secret')
  // a viewer
  assert.equal((await get(shop.path, 'b.txt', viewer)).status, 403)
  assert.equal((await post('save', shop.path, { path: 'b.txt', content: 'x' }, viewer)).status, 403)
  // the page of the editor
  const page = (project, place, as) => ask(`/projects/${project}/workspaces/${place}/files`, { as })
  assert.deepEqual([(await page(shop.id, shop.id, dev)).status, (await page(shop.id, shop.id, viewer)).status, (await page(secret.id, secret.id, dev)).status, (await page(shop.id, secret.id, dev)).status], [200, 403, 403, 404])
  assert.equal((await page(shop.id, shop.id, dev)).text.includes('files-app-open-explorer"'), false)
  assert.equal((await post('delete', shop.path, { path: 'b.txt' })).status, 200)
  assert.deepEqual(all.people.recent().map(({ who, what }) => `${who}: ${what}`), ['Dee: deleted shop/b.txt', 'Dee: renamed shop/a.txt to b.txt', 'Dee: edited shop/a.txt'])
})

test('developers run commands and terminals in the folder of their project', async (t) => {
  const all = await setup(t)
  const { ask, people, shop, secret } = all
  const [dev, viewer] = [add(all, 'developer'), add(all, 'viewer')]
  const terminal = `shell/workspace-${shop.id}-terminal?session=${crypto.randomUUID()}`
  const run = { method: 'kernel.bin.exec', mode: 'run', client: { cols: 80, rows: 24 } }
  assert.deepEqual(people.socketRequest(dev, { ...run, id: terminal }), { ...run, id: terminal, path: shop.path, input: true })
  assert.equal(people.socketRequest(viewer, { ...run, id: terminal }), null)
  assert.equal(people.socketRequest(dev, { ...run, id: terminal.replace(shop.id, secret.id) }), null)
  assert.equal((await ask(`/${terminal}`, { as: dev })).json().query.path, encodeURIComponent(shop.path))
  assert.equal((await ask(`/${terminal}`, { as: viewer })).status, 403)
  const page = (await ask(`/projects/${shop.id}`, { as: dev })).page()
  assert.equal(page.querySelector('iframe.project-files').getAttribute('src'), `/projects/${shop.id}/workspaces/${shop.id}/files`)
  assert.ok(page.querySelector(`a[href^="/shell/workspace-${shop.id}-terminal"]`))
  // what the owner runs, and their earlier sessions, are not for others
  assert.equal(page.querySelector('[data-project-sessions]'), null)
  assert.equal((await ask(`/projects/${shop.id}`, { as: viewer })).page().querySelector('iframe.project-files'), null)
  assert.equal((await ask(`/projects/${shop.id}/workspaces/${shop.id}/start`, { as: viewer, method: 'POST', body: { command: 'x' } })).status, 403)
  assert.equal((await ask(`/projects/${shop.id}/workspaces/${shop.id}/delete`, { as: dev, method: 'POST', body: { force: true } })).ok, undefined)
  assert.ok(fs.existsSync(shop.path))
})

// ---- shells --------------------------------------------------------------------
test('the address of a shell page can not choose the folder or command', async (t) => {
  const all = await setup(t)
  const { ask, open } = all
  const [dev, viewer] = [add(all, 'developer'), add(all, 'viewer')]
  const session = crypto.randomUUID()
  const extra = '&path=C%3A%5C&message=calc&env.PATH=x&venv=x&shell=x&input=1&callback=x'
  const query = async (url, as) => (await ask(url + extra, { as })).json().query
  assert.deepEqual(await query(`/shell/workspace-${open.id}-terminal?session=${session}`, dev), { session, path: encodeURIComponent(open.path), input: '1' })
  assert.deepEqual(await query(`/shell/workspace-${open.id}?session=${open.id}`, viewer), { session: open.id, path: encodeURIComponent(open.path), message: 'npm%20run%20dev' })
  assert.equal((await ask(`/shell/workspace-${open.id}-terminal?session=${session}`, { as: viewer })).status, 403)
  for (const bad of ['', '?session=', '?session=a%20b%26c', '?session=x&session=y']) assert.equal((await ask(`/shell/workspace-${open.id}-terminal${bad}`, { as: dev })).status, 403, bad)
})

test('a websocket message is made anew from what is allowed', async (t) => {
  const all = await setup(t)
  const { people, open, hidden } = all
  const [dev, viewer] = [add(all, 'developer'), add(all, 'viewer')]
  const output = `shell/workspace-${open.id}?session=${open.id}`
  const terminal = `shell/workspace-${open.id}-terminal?session=${crypto.randomUUID()}`
  const method = 'kernel.bin.exec'
  const evil = { path: 'C:\\', message: 'calc', env: { A: 1 }, on: [], shell: 'x', uri: '/x', response: {}, params: { id: 'other' } }
  const listen = { id: output, method, mode: 'listen' }
  assert.deepEqual(people.socketRequest(viewer, { ...evil, ...listen }), listen)
  for (const request of [
    { id: output, method, mode: 'run' }, { id: output, key: '\u0003' }, { id: output, resize: { cols: 1, rows: 1 } }, { method: 'kernel.bin.shell_kill', params: { id: output } }, { id: terminal, method, mode: 'listen' },
  ]) assert.equal(people.socketRequest(viewer, request), null, JSON.stringify(request))

  const client = { cols: 80, rows: 24 }
  assert.deepEqual(people.socketRequest(dev, { ...evil, id: output, method, mode: 'run', client }), { id: output, method, mode: 'run', path: open.path, message: 'npm run dev', client })
  assert.deepEqual(people.socketRequest(dev, { ...evil, id: terminal, method, mode: 'run', client: { cols: 'x', rows: 1e9 } }), { id: terminal, method, mode: 'run', path: open.path, input: true, client: { cols: 1, rows: 1000 } })
  assert.deepEqual(people.socketRequest(dev, { ...evil, id: terminal, key: 'ls\r' }), { id: terminal, key: 'ls\r', paste: false })
  assert.deepEqual(people.socketRequest(dev, { method: 'kernel.bin.shell_kill', params: { id: terminal } }), { kill: terminal })
  assert.deepEqual(people.socketRequest(dev, { id: terminal, resize: client }), { id: terminal, resize: client })
  for (const request of [
    null, 1, 'x', [], {}, evil, { uri: '~/api/x/start.js' }, { method: 'shell.run', params: { message: 'calc' } }, { method: 'fs.write', params: { path: 'x', text: 'y' } }, { method: 'kernel.notifications' },
    { id: terminal, method: 'shell.run', params: { message: 'calc' } }, { id: terminal, emit: 'x' }, { id: 'shell/other', key: 'x' }, { id: output.replace(open.id, hidden.id), key: 'x' },
    { id: `shell/workspace-${hidden.id}-terminal?session=${crypto.randomUUID()}`, method, mode: 'run' }, { id: `shell/workspace-${open.id}?session=${crypto.randomUUID()}`, method, mode: 'run' },
    { id: `${terminal}\n`, key: 'x' }, { id: `${terminal}&x=1`, key: 'x' }, { method: 'kernel.bin.shell_kill', params: { id: 'shell/other' } }, { id: { toString: () => terminal }, key: 'x' },
  ]) assert.equal(people.socketRequest(dev, request), null, JSON.stringify(request))
  // the socket hands on nothing else
  assert.match(read('socket.js'), /if \(who === "person"\) \{[\s\S]{0,400}?if \(!req\) return\s*\} else if \(isBinary\)/)
})

// ---- the page and the log --------------------------------------------------------
test('only the owner and admins manage people, from the pages of Pinokio', async (t) => {
  const all = await setup(t)
  const { ask, people, shop } = all
  const [admin, dev] = [add(all, 'admin'), add(all, 'developer')]
  const post = (url, body = {}, more = {}) => ask(`/people${url}`, { method: 'POST', body, ...more })
  const made = (await post('', { name: 'Bo', role: 'viewer', projects: [shop.id] })).json()
  assert.deepEqual([made.ok, made.person.projects, made.person.code, made.person.token], [true, [shop.id], undefined, undefined])
  const { id } = made.person
  assert.equal((await post(`/${id}`, { name: 'Bo', role: 'developer', projects: [] }, { as: admin })).json().person.role, 'developer')
  assert.equal((await post('', { name: 'Eve', role: 'admin' }, { as: dev })).status, 403)
  // a page of another website, and one of an app on this computer
  for (const origin of ['https://evil.example', 'http://localhost:7860']) assert.equal((await post('', { name: 'Eve', role: 'admin' }, { headers: { origin } })).status, 403)
  assert.equal((await ask('/people', { method: 'POST', body: 'name=Eve&role=admin' })).status, 400)
  const page = (await ask('/people')).page()
  assert.deepEqual([...page.querySelectorAll('[data-person-name]')].map((node) => node.dataset.personName), ['admin', 'developer', 'Bo'])
  assert.ok(page.body.textContent.includes(Access.readable(people.get(id).code)))
  assert.equal((await ask('/people')).text.includes(people.get(id).token), false)
  // the rule for Claude Code: shown for a developer only, and kept by a form without it
  const rule = async () => (await ask('/people')).page().querySelector('[data-person-name=Bo] [data-person-rule]')
  await post(`/${id}`, { name: 'Bo', role: 'developer', projects: [], rule: 'Only </textarea><b>docs' })
  assert.deepEqual([(await rule()).hidden, (await rule()).querySelector('textarea').value], [false, 'Only </textarea><b>docs'])
  await post(`/${id}`, { name: 'Bo', role: 'viewer', projects: [] })
  assert.deepEqual([(await rule()).hidden, people.get(id).rule], [true, 'Only </textarea><b>docs'])
  assert.equal((await post(`/${id}/remove`)).json().ok, true)
  assert.equal((await post(`/${id}/remove`)).status, 404)
})

test('the log says who did what', async (t) => {
  const all = await setup(t)
  const { ask, people, shop, open } = all
  const dev = add(all, 'developer', 'Dee')
  await ask('/access', { as: null, method: 'POST', body: `code=${dev.code}` })
  await ask('/access', { as: null, method: 'POST', body: 'code=nope' })
  await ask(`/projects/${shop.id}/workspaces/${open.id}/stop`, { as: dev, method: 'POST', body: {} })
  await ask(`/shell/workspace-${open.id}-terminal?session=${crypto.randomUUID()}`, { as: dev })
  await ask('/people', { method: 'POST', body: { name: 'Bo', role: 'viewer', projects: [shop.id] } })
  await ask('/people', { method: 'POST', body: { name: 'Bo', role: 'viewer' } }) // refused, so not in the log
  assert.deepEqual(people.recent().map(({ who, what }) => [who, what]), [
    ['This computer', 'added Bo, viewer of shop'], ['Dee', `opened a terminal in ${open.path}`], ['Dee', 'stopped shop, workspace x'], ['Unknown: 192.168.1.9', 'entered a wrong code'], ['Dee', 'signed in'],
  ])
  assert.equal(fs.readFileSync(people.auditFile(), 'utf8').includes(dev.code), false)
  fs.writeFileSync(people.auditFile(), `${'x'.repeat(1024 * 1024)}\n`)
  people.audit('a', 'b'.repeat(999))
  assert.deepEqual(people.recent().map(({ what }) => what.length), [300])
})
