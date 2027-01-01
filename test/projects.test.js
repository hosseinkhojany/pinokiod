// Projects (server/lib/projects.js, server/routes/projects.js): opening a folder and cloning a
// repository, with real folders, the real git program and a Git server on this computer.
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const express = require('express')
const { JSDOM } = require('jsdom')

void Headers // loads fetch now: go-get-folder-size (kernel/util) replaces the global clock fetch takes when it loads
const Git = require('../kernel/git')
const Store = require('../kernel/store')
const Projects = require('../server/lib/projects')
const registerProjectRoutes = require('../server/routes/projects')

const windows = process.platform === 'win32'
const slashes = (value) => value.replace(/\\/g, '/')

function temp(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'projects-')))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
  return dir
}
function make(root, files) {
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true })
    fs.writeFileSync(path.join(root, name), content)
  }
  return root
}
// the real store, on a config.json of the test's own
function storeIn(dir) {
  const store = Object.create(Store.prototype)
  store.root = dir
  return store
}
function setup(t) {
  const root = temp(t)
  const kernel = {
    homedir: make(path.join(root, 'pinokio'), { gitconfig: '' }),
    envs: { ...process.env, NO_PROXY: '127.0.0.1' },
    shell: { shells: [] },
    store: storeIn(make(path.join(root, 'config'), { 'config.json': '{"home":"kept"}' })),
  }
  delete kernel.envs.GIT_CONFIG_GLOBAL
  kernel.git = new Git(kernel)
  return { root, kernel, projects: new Projects({ kernel, home: root }) }
}
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, stdio: 'pipe' })
const status = (code, message) => (error) => error.status === code && (!message || message.test(error.message))
async function serve(t, handler) {
  const server = http.createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  return { server, url: `http://127.0.0.1:${server.address().port}` }
}
async function settled(projects, id) {
  for (;;) {
    const job = projects.job(id)
    if (job.status !== 'running') return job
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}
// every file and folder with its content and time
function snapshot(root) {
  return fs.readdirSync(root, { recursive: true }).sort().map((name) => {
    const stat = fs.statSync(path.join(root, name))
    return [name, stat.mtimeMs, stat.isFile() ? fs.readFileSync(path.join(root, name), 'base64') : '']
  })
}

// ---- opening a folder -------------------------------------------------------
test('an ordinary folder becomes a project, once', async (t) => {
  const { root, kernel, projects } = setup(t)
  const folder = make(path.join(root, 'My App'), { 'package.json': '{}', 'App.csproj': '' })
  const project = await projects.open(`  ${folder}  `)
  assert.equal(project.path, folder)
  assert.equal(project.name, 'My App')
  assert.equal((await projects.open(folder + path.sep)).id, project.id)
  if (windows) assert.equal((await projects.open(folder.toUpperCase())).id, project.id)
  assert.equal(projects.list().length, 1)
  assert.deepEqual(Object.keys(kernel.store.get('projects')[0]), ['id', 'path', 'name', 'added_at'])
  assert.equal(kernel.store.get('home'), 'kept')

  const seen = await projects.describe(project)
  assert.deepEqual([seen.missing, seen.git, seen.launcher, seen.kinds], [false, false, false, ['Node.js', '.NET']])
})

test('what is not a usable folder is refused', async (t) => {
  const { root, projects } = setup(t)
  const file = path.join(make(root, { 'file.txt': '' }), 'file.txt')
  await assert.rejects(projects.open(path.join(root, 'nowhere')), status(404))
  await assert.rejects(projects.open(file), status(400, /not a folder/))
  await assert.rejects(projects.open(path.parse(root).root), status(400, /whole disk/))
  for (const value of ['', 'relative/folder', '../up', undefined, null, 7, {}, `${root}\0`]) {
    await assert.rejects(projects.open(value), status(400), String(value))
  }
  if (windows) {
    for (const value of ['\\\\127.0.0.1\\share', '//127.0.0.1/share', '\\\\?\\C:\\Windows']) {
      await assert.rejects(projects.open(value), status(400, /Network/), value)
    }
  }
  assert.deepEqual(projects.list(), [])
})

test('a folder is listed for picking: folders first, then files, without hidden ones', async (t) => {
  const { root, projects } = setup(t)
  const folder = make(path.join(root, 'work'), { 'b.txt': '', 'app10/x': '', 'app2/x': '', '.git/config': '', '$Recycle.Bin/x': '', 'A.md': '' })
  fs.symlinkSync(path.join(folder, 'app2'), path.join(folder, 'link'), 'junction')
  const before = snapshot(folder)
  const listed = await projects.browse(folder)
  assert.deepEqual([listed.path, listed.parent, listed.more], [folder, root, 0])
  assert.deepEqual(listed.items.map((item) => [item.name, item.folder]), [['app2', true], ['app10', true], ['link', true], ['A.md', false], ['b.txt', false]])
  assert.equal(listed.items[0].path, path.join(folder, 'app2'))
  assert.deepEqual(snapshot(folder), before)
  // the user's own folder at first
  for (const nothing of [undefined, '', ['x', 'y']]) assert.equal((await projects.browse(nothing)).path, root)
  await assert.rejects(projects.browse(path.join(root, 'nope')), status(404))
  await assert.rejects(projects.browse(path.join(folder, 'b.txt')), status(400))
  await assert.rejects(projects.browse('work'), status(400))
  if (windows) await assert.rejects(projects.browse('\\\\server\\share'), status(400, /Network/))
})

test('the top of a disk has no folder above it, and shows the other disks', async (t) => {
  const { projects } = setup(t)
  const { root } = path.parse(os.tmpdir())
  const { path: listed, parent, items } = await projects.browse(root)
  assert.deepEqual([listed, parent], [root, ''])
  assert.equal(items.some((item) => item.path === root), false)
  assert.ok(items.some((item) => item.folder))
})

test('a very full folder is cut off, and says so', async (t) => {
  const { root, projects } = setup(t)
  const folder = make(path.join(root, 'full'), Object.fromEntries(Array.from({ length: 1003 }, (_, i) => [`f${i}`, ''])))
  const { items, more } = await projects.browse(folder)
  assert.deepEqual([items.length, items.at(-1).name, more], [1000, 'f999', 3])
})

test('projects are there after a restart, and removing one leaves its folder', async (t) => {
  const { root, kernel, projects } = setup(t)
  const one = await projects.open(make(path.join(root, 'one'), { 'a.txt': 'a' }))
  const two = await projects.open(make(path.join(root, 'two'), { 'b.txt': 'b' }))
  const again = new Projects({ kernel: { ...kernel, store: storeIn(kernel.store.root) }, home: root })
  assert.deepEqual(again.list(), [one, two])
  again.remove(one.id)
  assert.deepEqual(projects.list(), [two])
  assert.equal(fs.readFileSync(path.join(root, 'one', 'a.txt'), 'utf8'), 'a')
  assert.throws(() => again.remove(one.id), status(404))
})

test('a folder that went away is said to be missing and is not made again', async (t) => {
  const { root, projects } = setup(t)
  const project = await projects.open(make(path.join(root, 'gone'), { 'a.txt': '' }))
  fs.rmSync(project.path, { recursive: true })
  assert.equal((await projects.describe(project)).missing, true)
  await assert.rejects(projects.reveal(project), status(404))
  assert.equal(fs.existsSync(project.path), false)
})

test('opening and showing a repository runs nothing in it and changes nothing', async (t) => {
  const { root, projects, kernel } = setup(t)
  const marker = path.join(root, 'ran')
  const run = `require("fs").writeFileSync(${JSON.stringify(marker)}, "")`
  const repo = make(path.join(root, 'trap'), {
    'pinokio.js': run,
    'install.js': run,
    'package.json': JSON.stringify({ scripts: { preinstall: 'node install.js', postinstall: 'node install.js' } }),
  })
  git(repo, 'init', '-b', 'work')
  git(repo, 'add', '.')
  git(repo, 'commit', '-m', 'first')
  git(repo, 'remote', 'add', 'origin', 'https://someone:s3cret@example.com/a/b.git')
  git(repo, 'config', 'core.fsmonitor', `touch '${slashes(marker)}'; false`)
  const before = snapshot(repo)

  const project = await projects.open(repo)
  const app = await pages(t, kernel, projects)
  const html = await (await fetch(`${app}/projects/${project.id}`)).text()
  await (await fetch(`${app}/projects`)).text()
  assert.equal(fs.existsSync(marker), false)
  assert.deepEqual(snapshot(repo), before)

  assert.match(html, /work/)
  assert.match(html, /Pinokio launcher/)
  assert.match(html, /https:\/\/example\.com\/a\/b\.git/)
  assert.doesNotMatch(html, /s3cret|someone/)
  assert.doesNotMatch(JSON.stringify(kernel.store.get('projects')), /example\.com/)

  // the trap is a real one: the git program does run it
  git(repo, 'status')
  assert.equal(fs.existsSync(marker), true)
})

// ---- cloning ----------------------------------------------------------------
test('only plain Git addresses without a secret are cloned', () => {
  for (const url of [
    'https://github.com/owner/repo', 'http://host:8080/a.git', 'ssh://git@host:22/a/b.git',
    'git@github.com:owner/repo.git', ' https://github.com/owner/repo ',
  ]) assert.equal(Projects.parseCloneUrl(url), url.trim())
  for (const url of [
    '', undefined, {}, 'repo', '/etc', 'C:\\repo', '../repo', '--upload-pack=calc', '-u', 'file:///etc', 'git://host/a',
    'ext::sh -c calc', 'ext::calc', 'a@ext::calc', 'https://', 'https://host/a b', 'https://host/a\nb',
    'ssh://-oProxyCommand=calc/a', '-oProxyCommand=calc@host:a', 'git@-oProxyCommand=calc:a',
    'https://token@github.com/a/b', 'https://user:pass@github.com/a/b', 'ssh://git:pass@host/a',
  ]) assert.throws(() => Projects.parseCloneUrl(url), status(400), String(url))
})

test('a repository is cloned, checked out and listed', async (t) => {
  const { root, projects } = setup(t)
  const source = make(path.join(root, 'source'), { 'readme.md': 'hello' })
  git(source, 'init', '-b', 'main')
  git(source, 'add', '.')
  git(source, 'commit', '-m', 'first')
  git(root, 'clone', '--bare', source, 'www/repo.git')
  git(path.join(root, 'www/repo.git'), 'update-server-info')
  const { url } = await serve(t, (req, res) => {
    const file = path.join(root, 'www', new URL(req.url, 'http://x').pathname)
    fs.readFile(file, (error, data) => (error ? res.writeHead(404).end() : res.end(data)))
  })

  // the default folder is made on first use
  const id = await projects.clone({ url: `${url}/repo.git`, parent: projects.defaultParent, name: 'repo' })
  const job = await settled(projects, id)
  assert.equal(job.error, '')
  assert.equal(job.status, 'done')
  assert.equal(job.project.path, path.join(root, 'pinokio-projects', 'repo'))
  assert.equal(fs.readFileSync(path.join(job.project.path, 'readme.md'), 'utf8'), 'hello')
  const seen = await projects.describe(projects.get(job.project.id))
  assert.deepEqual([seen.git, seen.branch, seen.remote], [true, 'main', `${url}/repo.git`])
})

test('a folder that is already there is never touched', async (t) => {
  const { root, projects } = setup(t)
  make(path.join(root, 'full'), { 'mine.txt': 'mine' })
  fs.mkdirSync(path.join(root, 'empty'))
  for (const name of ['full', 'empty']) {
    await assert.rejects(projects.clone({ url: 'http://127.0.0.1:1/a.git', parent: root, name }), status(409))
  }
  assert.equal(fs.readFileSync(path.join(root, 'full/mine.txt'), 'utf8'), 'mine')
  assert.ok(fs.existsSync(path.join(root, 'empty')))
})

test('a bad name or destination starts no clone', async (t) => {
  const { root, projects } = setup(t)
  const url = 'http://127.0.0.1:1/a.git'
  for (const name of ['', '.', '..', '../up', 'a/b', 'a\\b', 'a b', '$(calc)', undefined]) {
    await assert.rejects(projects.clone({ url, parent: root, name }), status(400), String(name))
  }
  await assert.rejects(projects.clone({ url, parent: path.join(root, 'nowhere'), name: 'a' }), status(404))
  await assert.rejects(projects.clone({ url, parent: 'relative', name: 'a' }), status(400))
  await assert.rejects(projects.clone(), status(400))
  assert.equal(projects.jobs.size, 0)
})

test('a failed clone says why, removes its folder and lists nothing', async (t) => {
  const { root, projects } = setup(t)
  const { url } = await serve(t, (req, res) => {
    if (req.url.startsWith('/private')) res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="x"' })
    else res.writeHead(404)
    res.end()
  })
  const marker = path.join(root, 'ran')
  const missing = await settled(projects, await projects.clone({ url: `${url}/$(touch\${IFS}${slashes(marker)})\`calc\`.git`, parent: root, name: 'a' }))
  assert.equal(missing.status, 'failed')
  assert.match(missing.error, /not found/i)
  assert.equal(fs.existsSync(marker), false)
  const denied = await settled(projects, await projects.clone({ url: `${url}/private.git`, parent: root, name: 'b' }))
  assert.match(denied.error, /needs a login/)
  assert.equal(fs.existsSync(path.join(root, 'a')) || fs.existsSync(path.join(root, 'b')), false)
  assert.deepEqual(projects.list(), [])
})

test('cancelling stops git and what it started, and removes the folder', async (t) => {
  const { root, projects } = setup(t)
  let closed
  const disconnected = new Promise((resolve) => { closed = resolve })
  let asked
  const connected = new Promise((resolve) => { asked = resolve })
  // never answers
  const { url } = await serve(t, (req) => { req.socket.on('close', closed); asked() })
  const id = await projects.clone({ url: `${url}/a.git`, parent: root, name: 'a' })
  await connected
  assert.equal(projects.job(id).status, 'running')
  projects.cancel(id)
  const job = await settled(projects, id)
  assert.equal(job.status, 'cancelled')
  // the download runs in a child of git: its connection is gone too
  await disconnected
  assert.throws(() => process.kill(projects.jobs.get(id).pid, 0))
  assert.equal(fs.existsSync(path.join(root, 'a')), false)
  assert.deepEqual(projects.list(), [])
  projects.cancel(id) // once more does nothing
})

test('a clone waits for Pinokio to know its tools, and says when git is not there', async (t) => {
  const { root, kernel, projects } = setup(t)
  const wanted = { url: 'http://127.0.0.1:1/a.git', parent: root, name: 'a' }
  kernel.envs = {}
  await assert.rejects(projects.clone(wanted), status(503))
  assert.equal(fs.existsSync(path.join(root, 'a')), false)
  kernel.envs = { PATH: root }
  const job = await settled(projects, await projects.clone(wanted))
  assert.match(job.error, /Git was not found/)
  assert.equal(fs.existsSync(path.join(root, 'a')), false)
})

test('a git.exe lying in the destination folder is not run', { skip: !windows }, async (t) => {
  const { root, kernel, projects } = setup(t)
  // Windows looks in the folder a program is started in before PATH, unless told not to
  const kept = process.env.NoDefaultCurrentDirectoryInExePath
  delete process.env.NoDefaultCurrentDirectoryInExePath
  delete kernel.envs.NoDefaultCurrentDirectoryInExePath
  t.after(() => { if (kept !== undefined) process.env.NoDefaultCurrentDirectoryInExePath = kept })
  fs.copyFileSync(path.join(process.env.SystemRoot, 'System32', 'where.exe'), path.join(root, 'git.exe'))
  const job = await settled(projects, await projects.clone({ url: 'http://127.0.0.1:1/a.git', parent: root, name: 'a' }))
  assert.match(job.error, /unable to access/)
})

// ---- the routes -------------------------------------------------------------
async function pages(t, kernel, projects) {
  const app = express()
  app.set('views', path.resolve(__dirname, '../server/views'))
  app.set('view engine', 'ejs')
  app.use(express.json())
  registerProjectRoutes(app, { kernel, projects, getPageContext: () => ({ theme: 'light', agent: 'web' }) })
  return (await serve(t, app)).url
}

test('the routes open, clone, follow, cancel and remove', async (t) => {
  const { root, kernel, projects } = setup(t)
  const url = await pages(t, kernel, projects)
  const post = async (to, body = {}) => {
    const response = await fetch(url + to, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    return { status: response.status, ...(await response.json()) }
  }
  const folder = make(path.join(root, '<b>&'.replace(/[<>]/g, windows ? '_' : '$&')), { 'a.txt': '' })
  const { project } = await post('/projects/open', { path: folder })
  assert.equal(project.path, folder)
  const listed = await (await fetch(`${url}/projects/folders?path=${encodeURIComponent(folder)}`)).json()
  assert.deepEqual([listed.ok, listed.path, listed.items], [true, folder, [{ name: 'a.txt', path: path.join(folder, 'a.txt'), folder: false }]])
  assert.equal((await fetch(`${url}/projects/folders?path=nope`)).status, 400)
  assert.equal((await post('/projects/open', { path: 'nope' })).status, 400)
  assert.equal((await post('/projects/open', [])).status, 400)

  const { job } = await post('/projects/clone', { url: 'http://127.0.0.1:1/a.git', parent: root, name: 'a' })
  await settled(projects, job)
  const told = await (await fetch(`${url}/projects/clone/${job}`)).json()
  assert.deepEqual([told.ok, told.status, told.project], [true, 'failed', null])
  assert.equal((await post(`/projects/clone/${job}/cancel`)).ok, true)
  assert.equal((await fetch(`${url}/projects/clone/unknown`)).status, 404)

  assert.equal((await post('/projects/unknown/remove')).status, 404)
  assert.equal((await post(`/projects/${project.id}/remove`)).ok, true)
  assert.equal((await fetch(`${url}/projects/${project.id}`)).status, 404)
  assert.ok(fs.existsSync(folder))
})

test('the page of a project offers to make an app of it, without touching the folder', async (t) => {
  const { root, kernel, projects } = setup(t)
  const folder = make(path.join(root, "Ann's shop & co"), { 'package.json': '{}' })
  const project = await projects.open(folder)
  const url = await pages(t, kernel, projects)
  const link = async () => {
    const page = new JSDOM(await (await fetch(`${url}/projects/${project.id}`)).text()).window.document
    return [...page.querySelectorAll('a.task-button')].find((node) => node.textContent.trim() === 'Make an app')
  }
  // what common.js reads to fill in the Create dialog
  const params = new URLSearchParams((await link()).getAttribute('href'))
  assert.deepEqual([params.has('universal'), params.get('type'), params.get('name')], [true, 'create_app', 'Ann-s-shop-co'])
  assert.ok(params.get('prompt').split('\n').includes(folder))
  assert.deepEqual(fs.readdirSync(folder), ['package.json'])
  // a name with no letter that a folder name can have: the dialog proposes one
  assert.equal(new URLSearchParams(Projects.makeAppUrl({ name: '\u0641\u0631\u0648\u0634', path: folder })).get('name'), '')
  fs.rmSync(folder, { recursive: true })
  assert.equal(await link(), undefined)
})

test('other websites can neither read nor change projects', async (t) => {
  const { root, kernel, projects } = setup(t)
  const project = await projects.open(make(path.join(root, 'mine'), { 'a.txt': '' }))
  const url = await pages(t, kernel, projects)
  const json = { 'Content-Type': 'application/json' }
  for (const headers of [{ Origin: 'https://evil.example' }, { 'Sec-Fetch-Site': 'cross-site' }]) {
    assert.equal((await fetch(`${url}/projects`, { headers })).status, 403)
    assert.equal((await fetch(`${url}/projects/${project.id}`, { headers })).status, 403)
    assert.equal((await fetch(`${url}/projects/folders`, { headers })).status, 403)
    for (const to of ['open', 'clone', `${project.id}/remove`, `${project.id}/reveal`]) {
      assert.equal((await fetch(`${url}/projects/${to}`, { method: 'POST', headers: { ...json, ...headers }, body: '{}' })).status, 403)
    }
  }
  const form = await fetch(`${url}/projects/${project.id}/remove`, { method: 'POST', body: new URLSearchParams({ a: 'b' }) })
  assert.equal(form.status, 400)
  assert.equal(projects.list().length, 1)
})

test('without a Pinokio home the list sends the user to Settings', async (t) => {
  const { kernel, projects } = setup(t)
  const url = await pages(t, { ...kernel, homedir: undefined }, projects)
  const response = await fetch(`${url}/projects`, { redirect: 'manual' })
  assert.equal(response.headers.get('location'), '/home?mode=settings')
})
