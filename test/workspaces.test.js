// Workspaces (server/lib/workspaces.js, and their routes in server/routes/projects.js), with real
// folders and the real git program. Pinokio's shells are played by a list.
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
const Shells = require('../kernel/shells')
const Store = require('../kernel/store')
const Projects = require('../server/lib/projects')
const Workspaces = require('../server/lib/workspaces')
const registerProjectRoutes = require('../server/routes/projects')

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, stdio: 'pipe' }).toString().trim()
const status = (code, message) => (error) => error.status === code && (!message || message.test(error.message))
const write = (file, content = '') => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content) }

async function setup(t, { commit = true } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'workspaces-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
  write(path.join(root, 'pinokio/gitconfig'))
  write(path.join(root, 'config/config.json'), '{}')
  const store = Object.assign(Object.create(Store.prototype), { root: path.join(root, 'config') })
  const shells = []
  const kernel = { homedir: path.join(root, 'pinokio'), envs: { ...process.env }, store }
  delete kernel.envs.GIT_CONFIG_GLOBAL
  kernel.git = new Git(kernel)
  kernel.shell = {
    shells,
    isPathWithin: Shells.prototype.isPathWithin,
    kill: ({ id }) => { shells.splice(shells.findIndex((shell) => shell.id === id), 1) },
  }
  kernel.api = { process: async (request) => { 
      const shell = { id: request.id, path: request.path, message: request.message }
      shells.push(shell)
      setTimeout(() => { shell.ptyProcess = {} }, 150)
    },
  }
  const folder = path.join(root, 'app')
  write(path.join(folder, 'a.txt'), 'one')
  write(path.join(folder, '.gitignore'), '.env\n')
  git(folder, 'init', '-q', '-b', 'main')
  if (commit) { git(folder, 'add', '.'); git(folder, 'commit', '-qm', 'one') }
  const projects = new Projects({ kernel, home: root })
  const project = await projects.open(folder)
  const again = () => new Workspaces({ kernel, projects, home: root })
  return { root, folder, kernel, shells, projects, project, workspaces: again(), again }
}

test('work in a workspace does not change the project, and shares its history', async (t) => {
  const { root, folder, project, workspaces, again } = await setup(t)
  git(folder, 'branch', 'fix/login')
  const known = await workspaces.create(project.id, ' fix/login ')
  const fresh = await workspaces.create(project.id, 'try-it')
  assert.equal(known.path, path.join(root, 'pinokio-workspaces/app/fix-login'))
  assert.deepEqual([known, fresh].map((item) => git(item.path, 'branch', '--show-current')), ['fix/login', 'try-it'])
  write(path.join(fresh.path, 'a.txt'), 'two')
  git(fresh.path, 'commit', '-qam', 'two')
  assert.equal(fs.readFileSync(path.join(folder, 'a.txt'), 'utf8'), 'one')
  assert.equal(git(folder, 'status', '--porcelain'), '')
  assert.equal(git(folder, 'log', '-1', '--format=%s', 'try-it'), 'two')
  // after a restart of Pinokio
  assert.deepEqual(again().of(project.id).map((item) => item.branch), ['fix/login', 'try-it'])
  // the branch is read live
  git(fresh.path, 'checkout', '-q', '-b', 'renamed')
  assert.equal((await workspaces.inspect(fresh)).branch, 'renamed')
  // two branches can give the same folder name
  assert.equal((await workspaces.create(project.id, 'fix-login')).path, path.join(root, 'pinokio-workspaces/app/fix-login-2'))
})

test('a branch of the remote is used, and one below it is not mistaken for it', async (t) => {
  const { root, folder, projects, workspaces } = await setup(t)
  git(folder, 'branch', 'dev')
  git(folder, 'branch', 'topic/a')
  git(root, 'clone', '-q', folder, 'clone')
  const project = await projects.open(path.join(root, 'clone'))
  assert.deepEqual((await projects.describe(project)).branches.sort(), ['dev', 'main', 'topic/a'])
  const dev = await workspaces.create(project.id, 'dev')
  assert.equal(git(dev.path, 'rev-parse', '--abbrev-ref', 'dev@{upstream}'), 'origin/dev')
  await assert.rejects(workspaces.create(project.id, 'nope..'), status(400, /valid branch name/))
  // "topic" can be a new branch as far as this check goes; git itself allows it here
  const topic = await workspaces.create(project.id, 'topic')
  assert.equal(git(topic.path, 'branch', '--show-current'), 'topic')
})

test('what can not become a workspace says why, and leaves nothing behind', async (t) => {
  const { root, project, projects, workspaces } = await setup(t)
  await assert.rejects(workspaces.create(project.id, ''), status(400, /Enter a branch/))
  for (const bad of ['-x', 'a b', '--detach', 'a..b']) await assert.rejects(workspaces.create(project.id, bad), status(400), bad)
  await assert.rejects(workspaces.create(project.id, 'main'), (error) => error.status === 409 && error.message.includes(`main is open already, in ${path.join(root, 'app')}.`))
  await assert.rejects(workspaces.create('unknown', 'x'), status(404))
  write(path.join(root, 'plain/a.txt'))
  await assert.rejects(workspaces.create((await projects.open(path.join(root, 'plain'))).id, 'x'), status(400, /not a git repository/i))
  assert.deepEqual(workspaces.list(), [])
  assert.deepEqual(fs.readdirSync(path.join(root, 'pinokio-workspaces/app')), [])
  const empty = await setup(t, { commit: false })
  await assert.rejects(empty.workspaces.create(empty.project.id, 'x'), status(400, /first commit/))
})

test('making a workspace runs no hook of the repository', async (t) => {
  const { root, folder, project, workspaces } = await setup(t)
  const ran = path.join(root, 'ran.txt').replace(/\\/g, '/')
  for (const hook of ['post-checkout', 'fsmonitor']) {
    write(path.join(folder, '.git/hooks', hook), `#!/bin/sh\necho ${hook} >> "${ran}"\n`)
    fs.chmodSync(path.join(folder, '.git/hooks', hook), 0o755)
  }
  git(folder, 'config', 'core.fsmonitor', '.git/hooks/fsmonitor')
  const workspace = await workspaces.create(project.id, 'x')
  await workspaces.changes(workspace)
  assert.equal(fs.existsSync(ran), false)
  git(folder, 'checkout', '-q', '-b', 'proof')
  assert.equal(fs.existsSync(ran), true, 'the hooks do work when git is run plainly')
})

test('start, stop and status follow the shells of Pinokio', async (t) => {
  const { folder, shells, project, workspaces, again } = await setup(t)
  const { id, path: place } = await workspaces.create(project.id, 'x')
  const look = async () => { const { running, terminals } = await again().inspect(workspaces.get(project.id, id)); return { running, terminals } }
  assert.deepEqual(await look(), { running: false, terminals: 0 })
  for (const bad of ['', '  ', 'a\nb', undefined]) await assert.rejects(workspaces.start(project.id, id, bad), status(400))
  const started = await workspaces.start(project.id, id, ' npm run dev ')
  assert.deepEqual([started.running, shells[0].path, shells[0].message], [true, place, 'npm run dev'])
  assert.ok(shells[0].ptyProcess, 'answers when the process is there, not before')
  // the page that shows this shell, and not a second one
  const url = new URL(started.shell, 'http://x')
  assert.equal(`shell/${decodeURIComponent(url.pathname.slice('/shell/'.length))}?session=${url.searchParams.get('session')}`, shells[0].id)
  assert.equal(url.searchParams.get('path'), place)
  await assert.rejects(workspaces.start(project.id, id, 'x'), status(409, /runs already/))
  shells.push({ id: 'shell/a', path: path.join(place, 'src') }, { id: 'shell/b', path: folder }, { id: 'shell/c', path: `${place}-2` }, { id: 'shell/d', path: place, done: true })
  assert.deepEqual(await look(), { running: true, terminals: 1 })
  // the command ended by itself
  shells.shift()
  assert.deepEqual(await look(), { running: false, terminals: 1 })
  workspaces.stop(project.id, id)
  assert.deepEqual(shells.map((shell) => shell.id), ['shell/b', 'shell/c', 'shell/d'])
  assert.equal(again().get(project.id, id).command, 'npm run dev')
})

test('the folder of a project runs a command without a workspace', async (t) => {
  const { root, folder, shells, project, projects, workspaces } = await setup(t)
  const id = project.id
  const main = await workspaces.inspect(workspaces.get(id, id))
  assert.deepEqual([main.path, main.branch, main.main, main.running], [folder, 'main', true, false])
  assert.equal((await workspaces.start(id, id, 'npm run dev')).running, true)
  assert.equal(projects.get(id).command, 'npm run dev')
  assert.deepEqual(workspaces.list(), [])
  // somebody else's terminal in the same folder
  shells.push({ id: 'shell/a', path: path.join(folder, 'src') })
  workspaces.stop(id, id)
  assert.deepEqual(shells.map((shell) => shell.id), ['shell/a'])
  // never deleted
  await assert.rejects(workspaces.delete(id, id, { force: true }), status(400))
  assert.ok(fs.existsSync(path.join(folder, 'a.txt')))
  // Git is not needed for this
  write(path.join(root, 'plain/a.txt'))
  const plain = await projects.open(path.join(root, 'plain'))
  assert.equal((await workspaces.start(plain.id, plain.id, 'run')).running, true)
})

test('deleting keeps the branch, and asks before work is lost', async (t) => {
  const { folder, shells, project, workspaces } = await setup(t)
  const { id, path: place } = await workspaces.create(project.id, 'x')
  write(path.join(place, 'a.txt'), 'two')
  git(place, 'commit', '-qam', 'two')
  write(path.join(place, 'a.txt'), 'three')
  write(path.join(place, 'new.txt'))
  fs.rmSync(path.join(place, '.gitignore'))
  await workspaces.start(project.id, id, 'run')
  await assert.rejects(workspaces.delete(project.id, id), (error) => {
    assert.deepEqual([error.status, error.changes], [409, ['deleted: .gitignore', 'changed: a.txt', 'new: new.txt']])
    return true
  })
  // refused: nothing was stopped or deleted
  assert.equal(shells.length, 1)
  assert.ok(fs.existsSync(path.join(place, 'new.txt')))
  git(place, 'checkout', '-q', '--detach')
  await assert.rejects(workspaces.delete(project.id, id), (error) => /commits can be lost/.test(error.changes[0]))
  await workspaces.delete(project.id, id, { force: true })
  assert.deepEqual([shells.length, fs.existsSync(place), workspaces.list()], [0, false, []])
  assert.equal(git(folder, 'log', '-1', '--format=%s', 'x'), 'two')
  assert.equal(git(folder, 'worktree', 'list', '--porcelain').match(/^worktree /gm).length, 1)
  // the branch is free again
  await workspaces.create(project.id, 'x')
})

test('a workspace without changes is deleted at once, links in it are not followed', async (t) => {
  const { root, project, workspaces } = await setup(t)
  const { id, path: place } = await workspaces.create(project.id, 'x')
  write(path.join(root, 'outside/keep.txt'), 'keep')
  write(path.join(place, '.env'), 'ignored by git')
  fs.appendFileSync(path.join(place, '.gitignore'), 'link\n')
  git(place, 'commit', '-qam', 'ignore link')
  fs.symlinkSync(path.join(root, 'outside'), path.join(place, 'link'), 'junction')
  await workspaces.delete(project.id, id)
  assert.equal(fs.existsSync(place), false)
  assert.equal(fs.readFileSync(path.join(root, 'outside/keep.txt'), 'utf8'), 'keep')
})

test('a workspace whose folder or project is gone can still be deleted', async (t) => {
  const { folder, project, workspaces } = await setup(t)
  const lost = await workspaces.create(project.id, 'lost')
  fs.rmSync(lost.path, { recursive: true, force: true })
  assert.deepEqual((({ missing, branch }) => [missing, branch])(await workspaces.inspect(lost)), [true, 'lost'])
  await assert.rejects(workspaces.start(project.id, lost.id, 'x'), status(404))
  await workspaces.delete(project.id, lost.id)
  const orphan = await workspaces.create(project.id, 'orphan')
  fs.rmSync(folder, { recursive: true, force: true })
  await assert.rejects(workspaces.delete(project.id, orphan.id), (error) => /can't tell/.test(error.changes[0]))
  await workspaces.delete(project.id, orphan.id, { force: true })
  assert.deepEqual([workspaces.list(), fs.existsSync(orphan.path)], [[], false])
})

test('a delete that could not finish can be repeated, and frees the branch', async (t) => {
  const { folder, kernel, project, workspaces } = await setup(t)
  const { id, path: place } = await workspaces.create(project.id, 'x')
  // Pinokio is still starting
  const { envs } = kernel
  kernel.envs = {}
  await assert.rejects(workspaces.delete(project.id, id, { force: true }), status(503))
  assert.ok(fs.existsSync(place))
  kernel.envs = envs
  // git fails after the folder is gone
  const run = workspaces.git
  workspaces.git = async (where, ...args) => { if (args[0] === 'worktree') throw Object.assign(new Error('locked'), { status: 400 }); return run.call(workspaces, where, ...args) }
  await assert.rejects(workspaces.delete(project.id, id), /locked/)
  assert.deepEqual([fs.existsSync(place), workspaces.list().length], [false, 1])
  workspaces.git = run
  await workspaces.delete(project.id, id)
  const again = await workspaces.create(project.id, 'x')
  // somebody already made git forget it
  git(folder, 'worktree', 'remove', '--force', again.path)
  await workspaces.delete(project.id, again.id)
  assert.deepEqual(workspaces.list(), [])
})

test('only folders of workspaces are ever deleted', async (t) => {
  const { root, folder, project, workspaces } = await setup(t)
  for (const place of [folder, root, path.join(root, 'pinokio-workspaces'), path.join(root, 'pinokio-workspaces/app'), path.join(root, 'pinokio-workspaces/app/../../app')]) {
    workspaces.save({ id: 'w', project_id: project.id, path: place, branch: 'x', command: '' })
    await assert.rejects(workspaces.delete(project.id, 'w', { force: true }), status(400), place)
  }
  assert.ok(fs.existsSync(path.join(folder, 'a.txt')))
})

// ---- the routes and pages ---------------------------------------------------
async function serve(t, { kernel, projects, workspaces }) {
  const app = express()
  app.set('views', path.resolve(__dirname, '../server/views'))
  app.set('view engine', 'ejs')
  app.use(express.json())
  registerProjectRoutes(app, { kernel, projects, workspaces, getPageContext: () => ({ theme: 'light', agent: 'web' }) })
  const server = http.createServer(app)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  const url = `http://127.0.0.1:${server.address().port}/projects`
  const post = async (to, body = {}, headers = {}) => {
    const response = await fetch(url + to, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) })
    return { status: response.status, ...(await response.json()) }
  }
  const page = async (to) => new JSDOM(await (await fetch(url + to)).text()).window.document
  return { url, post, page }
}

test('the routes create, run and delete, and answer only the pages of Pinokio', async (t) => {
  const all = await setup(t)
  const { url, post, page } = await serve(t, all)
  const home = `/${all.project.id}`
  const { workspace } = await post(`${home}/workspaces`, { branch: 'x' })
  const at = `${home}/workspaces/${workspace.id}`
  assert.equal((await post(`${home}/workspaces`, { branch: 'x' })).status, 409)
  assert.equal((await post(`${at}/start`, { command: 'run' })).workspace.running, true)
  assert.equal((await (await fetch(`${url}${at}/status`)).json()).workspace.running, true)
  assert.equal((await post(`${home}/remove`)).status, 409)
  let list = await page(home)
  assert.equal(list.querySelector(`a[href="/projects${at}"] .task-badge`).textContent, 'Running')
  // main and x are open already, so they are not offered
  git(all.folder, 'branch', 'free')
  assert.deepEqual([...(await page(home)).querySelectorAll('#project-branches option')].map((node) => node.value), ['free'])
  for (const headers of [{ Origin: 'https://evil.example' }, { 'Sec-Fetch-Site': 'cross-site' }]) {
    for (const to of [`${home}/workspaces`, `${at}/start`, `${at}/stop`, `${at}/delete`]) assert.equal((await post(to, { command: 'x', force: true }, headers)).status, 403)
    assert.equal((await fetch(url + at, { headers })).status, 403)
  }
  const own = await page(at)
  assert.match(own.querySelector('.task-title').textContent, /app\s+x/)
  assert.equal(own.querySelector('[data-project-api]').dataset.projectApi, `/projects${at}`)
  assert.equal(own.querySelector('.home-shell-button').dataset.shellFolder, workspace.path)
  assert.equal(own.querySelector('[data-project-remove]'), null)
  assert.equal((await post(`${at}/stop`)).ok, true)
  assert.equal(all.shells.length, 0)
  write(path.join(workspace.path, 'new.txt'))
  const refused = await post(`${at}/delete`)
  assert.deepEqual([refused.status, refused.changes], [409, ['new: new.txt']])
  assert.equal((await post(`${at}/delete`, { force: 'yes' })).status, 409)
  assert.equal((await post(`${at}/delete`, { force: true })).ok, true)
  assert.equal((await fetch(url + at)).status, 404)
  assert.equal((await post(`${home}/remove`)).ok, true)
})
