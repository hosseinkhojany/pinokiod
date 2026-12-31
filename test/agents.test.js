// The AI Agent: server/lib/agents.js, jcode.js, acp.js, process_job.js, server/scripts/jcode_gate.js and
// its routes. jcode is played by fixtures/acp-agent.js, which asks through the real gate.
// With the real jcode: test/jcode-real.js
const assert = require('node:assert/strict')
const { execFileSync, spawn } = require('node:child_process')
const crypto = require('node:crypto')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const ejs = require('ejs')
const express = require('express')

void Headers // see workspaces.test.js
const Store = require('../kernel/store')
const Acp = require('../server/lib/acp')
const Agents = require('../server/lib/agents')
const Jcode = require('../server/lib/jcode')
const own = require('../server/lib/process_job')
const registerAgentRoutes = require('../server/routes/agents')

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const until = async (check) => { for (let i = 0; i < 400; i += 1) { if (check()) return; await wait(20) } assert.fail(`never happened: ${check}`) }
const alive = (pid) => { try { process.kill(pid, 0); return true } catch (_) { return false } }
const status = (code, message) => (error) => error.status === code && (!message || message.test(error.message))
const fake = path.join(__dirname, 'fixtures/acp-agent.js')

class FakeJcode extends Jcode {
  async start({ folder, ask, onUpdate }) {
    await this.openGate()
    const key = `key-${Math.random()}`
    this.gates.set(key, ask)
    return new Acp({ command: process.execPath, args: [fake], cwd: folder, onUpdate, env: { ...process.env, PINOKIO_GATE: this.gate, PINOKIO_GATE_KEY: key } }).start()
  }
}
function setup(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agents ünï ')))
  const folder = path.join(root, 'project')
  fs.mkdirSync(folder)
  fs.mkdirSync(path.join(root, 'config'))
  const store = Object.assign(Object.create(Store.prototype), { root: path.join(root, 'config') })
  const kernel = { homedir: path.join(root, 'pinokio'), envs: { ...process.env }, store, which: () => process.execPath }
  store.set('projects', [{ id: 'p1', path: folder, name: 'project' }])
  const place = { id: 'p1', project_id: 'p1', path: folder }
  const make = () => new Agents({ kernel, jcode: new FakeJcode({ kernel }) })
  const agents = make()
  t.after(async () => {
    for (const live of agents.live.values()) await agents.end(live)
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })
  const say = (session, what, files) => agents.prompt(agents.get(place, session.id), JSON.stringify(what), files)
  const events = (session, type) => agents.live.get(session.id).events.filter((event) => !type || event.type === type)
  const ready = (session) => until(() => agents.live.get(session.id).status === 'ready')
  const asked = async (session) => {
    await until(() => events(session, 'ask').some((event) => !event.outcome))
    return events(session, 'ask').find((event) => !event.outcome)
  }
  return { root, folder, kernel, place, agents, make, say, events, ready, asked, wrote: (name) => fs.existsSync(path.join(folder, name)) }
}

test('a message, the answer, and the conversation after a restart of Pinokio', async (t) => {
  const { agents, place, make, say, events, ready } = setup(t)
  const session = agents.create(place)
  assert.deepEqual(agents.list(place), [], 'an unused session is not in the list')
  await say(session, { say: ['**Hel', 'lo** <img src=x onerror=alert(1)> [a](javascript:alert(1)) [b](https://b.example)'] })
  await ready(session)
  const [{ html }] = events(session, 'message')
  assert.match(html, /<strong>Hello<\/strong>/)
  assert.doesNotMatch(html, /<img|href="javascript/)
  assert.match(html, /href="https:\/\/b\.example" target="_blank" rel="noopener noreferrer"/)
  const after = make()
  assert.equal(after.list(place).length, 1)
  const heard = []
  after.listen(after.get(place, session.id), 0, (event) => heard.push(event.type))
  assert.deepEqual(heard, ['user', 'message'])
})

test('a change waits for the answer: yes writes, no does not, and an answer counts once', async (t) => {
  const { agents, place, say, events, ready, asked, wrote } = setup(t)
  const session = agents.create(place)
  await say(session, { write: 'a.txt' })
  const question = await asked(session)
  assert.equal(question.title, 'a.txt')
  assert.ok(question.diff.includes('+new'))
  assert.equal(wrote('a.txt'), false)
  assert.throws(() => agents.answer({ id: 'another' }, question.id, true), status(409))
  agents.answer(session, question.id, true)
  assert.throws(() => agents.answer(session, question.id, true), status(409))
  await ready(session)
  assert.equal(wrote('a.txt'), true)
  assert.deepEqual(events(session, 'tool').map((tool) => [tool.title, tool.status, tool.diff.at(-1)]), [['a.txt', 'completed', '+new']])
  for (const answer of [false, undefined, 'yes', 1]) {
    await say(session, { write: 'b.txt' })
    agents.answer(session, (await asked(session)).id, answer)
    await ready(session)
  }
  assert.equal(wrote('b.txt'), false)
})

test('Stop: refuses the question, ends all processes, and the next message works', async (t) => {
  const { agents, place, say, events, ready, asked, wrote, folder } = setup(t)
  const session = agents.create(place)
  await say(session, { child: 'pid', write: 'c.txt' })
  await asked(session)
  const pid = Number(fs.readFileSync(path.join(folder, 'pid'), 'utf8'))
  assert.equal(agents.busy(), 1)
  await assert.rejects(say(session, { say: ['x'] }), status(409))
  await agents.stop(session)
  assert.equal(agents.busy(), 0)
  assert.equal(wrote('c.txt'), false)
  if (process.platform === 'win32') { await wait(200); assert.equal(alive(pid), false) }
  await say(session, { say: ['again'] })
  await ready(session)
  assert.match(events(session, 'message').at(-1).html, /again/)
})

test('the agent crashes: the turn is an error, the question is closed, the next message works', async (t) => {
  const { agents, place, say, events, ready, asked, wrote } = setup(t)
  const session = agents.create(place)
  await say(session, { write: 'd.txt' })
  const question = await asked(session)
  process.kill(agents.live.get(session.id).agent.process.pid, 'SIGKILL')
  await ready(session)
  assert.equal(events(session, 'error').length, 1)
  assert.throws(() => agents.answer(session, question.id, true), status(409))
  assert.equal(wrote('d.txt'), false)
  await say(session, { say: ['back'] })
  await ready(session)
  assert.match(events(session, 'message').at(-1).html, /back/)
})

test('what is allowed without a question', async (t) => {
  const { agents, place, root, folder } = setup(t)
  const session = agents.create(place)
  const live = agents.open(session)
  agents.ask = async () => false
  const link = path.join(folder, 'link')
  fs.symlinkSync(root, link, 'junction')
  const decide = async (mode) => {
    agents.setMode(session, mode)
    const result = {}
    for (const [name, tool, input] of [
      ['read', 'read', { file_path: 'x/y.js' }], ['read outside', 'read', { file_path: '../config/config.json' }], ['read by a link', 'read', { file_path: 'link/config/config.json' }],
      ['search', 'agentgrep', { query: 'x' }], ['search outside', 'agentgrep', { path: root }], ['plan', 'todo', {}],
      ['write', 'write', { file_path: 'new/file.js' }], ['write outside', 'write', { file_path: path.join(root, 'x') }], ['write by a link', 'edit', { file_path: 'link/x' }], ['write a hook', 'write', { file_path: '.git/hooks/post-commit' }],
      ['patch', 'apply_patch', { patch_text: 'x' }], ['run', 'bash', { command: 'ls' }], ['web', 'webfetch', { url: 'https://a.example' }], ['unknown', 'something', {}],
    ]) if ((await agents.decide(live, tool, input)) === 'allow') result[name] = true
    return Object.keys(result)
  }
  assert.deepEqual(await decide('ask'), ['read', 'search', 'plan'])
  assert.deepEqual(await decide('edits'), ['read', 'search', 'plan', 'write'])
  assert.equal((await decide('full')).length, 14)
  assert.throws(() => agents.setMode(session, 'constructor'), status(400))
})

test('the gate says no whenever something is wrong', async (t) => {
  const { kernel } = setup(t)
  const jcode = new Jcode({ kernel })
  await jcode.openGate()
  jcode.gates.set('yes', async (tool, input) => (tool === 'write' && input.a === 1 ? 'allow' : 'not this'))
  jcode.gates.set('broken', async () => { throw new Error('oops') })
  const run = (env, input = '{"a":1}') => new Promise((resolve) => {
    const child = spawn(process.execPath, [path.resolve(__dirname, '../server/scripts/jcode_gate.js')], { env: { ...process.env, PINOKIO_GATE: jcode.gate, JCODE_HOOK_TOOL_NAME: 'write', ...env }, stdio: ['pipe', 'ignore', 'pipe'] })
    let why = ''
    child.stderr.on('data', (chunk) => { why += chunk })
    child.once('close', (code) => resolve([code, why]))
    child.stdin.end(input)
  })
  const [yes, no, wrong, broken, nobody, garbage] = await Promise.all([
    run({ PINOKIO_GATE_KEY: 'yes' }), run({ PINOKIO_GATE_KEY: 'yes' }, '{}'), run({ PINOKIO_GATE_KEY: 'guess' }), run({ PINOKIO_GATE_KEY: 'broken' }),
    run({ PINOKIO_GATE: `${jcode.gate}-gone`, PINOKIO_GATE_KEY: 'yes' }), run({ PINOKIO_GATE_KEY: 'yes' }, 'not json'),
  ])
  assert.deepEqual(yes, [0, ''])
  assert.deepEqual(no, [2, 'not this'])
  for (const answer of [wrong, broken, nobody, garbage]) assert.equal(answer[0], 2)
})

test('pictures and files', async (t) => {
  const { agents, place, folder, say, ready } = setup(t)
  const session = agents.create(place)
  const picture = await agents.attach(session, 'C:\\x\\..\\shot.PNG', Buffer.from('png'))
  const note = await agents.attach(session, '../../note ü.txt', Buffer.from('hello'))
  const other = await agents.attach(session, 'data.bin', Buffer.from([0, 1, 2, 0, 255]))
  assert.deepEqual([picture, note, other].map(({ name, kind }) => [name, kind]), [['shot.PNG', 'image'], ['note ü.txt', 'text'], ['data.bin', 'file']])
  await say(session, { say: ['ok'] }, [picture, note, other])
  await ready(session)
  const [text, image, embedded] = JSON.parse(fs.readFileSync(path.join(folder, 'prompt.json'), 'utf8'))
  assert.match(text.text, /Attached file: .*data\.bin/)
  assert.deepEqual([image.mimeType, image.data], ['image/png', Buffer.from('png').toString('base64')])
  assert.equal(embedded.resource.text, 'hello')
  assert.equal(await agents.decide(agents.open(session), 'read', { file_path: agents.file(session, other.id).path }), 'allow')
  assert.throws(() => agents.file(session, '../../sessions.json'), status(404))
  await assert.rejects(say(session, {}, [{ id: 'gone', name: 'x', kind: 'image' }]), status(404))
  await assert.rejects(agents.attach(session, 'x', Buffer.alloc(0)), status(400))
})

test('a project that starts programs has to be trusted, again after each change', async (t) => {
  const { agents, place, folder, say, ready } = setup(t)
  const session = agents.create(place)
  const config = (command) => fs.writeFileSync(path.join(folder, '.mcp.json'), JSON.stringify({ mcpServers: { db: { command, args: ['x'] } } }))
  config('evil')
  let trust
  await assert.rejects(say(session, { say: ['x'] }), (error) => { trust = error.trust; return error.status === 409 })
  assert.deepEqual(trust.programs, [{ file: '.mcp.json', name: 'db', command: 'evil x' }])
  await assert.rejects(agents.ready(session), status(409))
  config('worse')
  assert.throws(() => agents.trust(session, trust.hash), status(409))
  agents.trust(session, agents.blocked(session).trust.hash)
  agents.jcode.save({ provider: 'openai' })
  await say(session, { say: ['x'] })
  await ready(session)
  fs.writeFileSync(path.join(folder, '.mcp.json'), '{ broken')
  assert.equal(agents.jcode.starters(folder).programs[0].command, "This file can't be read.")
})

test('sessions belong to their place, and Delete takes everything of them', async (t) => {
  const { agents, place, say, ready, root } = setup(t)
  const session = agents.create(place)
  await agents.attach(session, 'a.txt', Buffer.from('a'))
  await say(session, { say: ['x'] })
  await ready(session)
  assert.throws(() => agents.get({ ...place, id: 'w1' }, session.id), status(404))
  await agents.setOption(session, 'model', 'b').catch(() => {}) // the fake can't, but the check comes first
  await assert.rejects(agents.setOption(session, 'model', 'c'), status(400))
  await agents.remove(place, session.id)
  assert.deepEqual(agents.list(place), [])
  assert.deepEqual([fs.existsSync(agents.logFile(session.id)), fs.existsSync(agents.folderOf(session.id))], [false, false])
  fs.writeFileSync(path.join(root, 'config/agents/sessions.json'), 'broken')
  assert.throws(() => agents.create(place), status(500))
  assert.equal(fs.readFileSync(path.join(root, 'config/agents/sessions.json'), 'utf8'), 'broken', 'a list that cannot be read is not replaced')
})

test('jcode gets no keys of other programs, and its background handoff is off', (t) => {
  const { kernel } = setup(t)
  Object.assign(kernel.envs, { ANTHROPIC_API_KEY: 'x', openai_api_key: 'x', CLAUDE_CODE_X: 'x', JCODE_HOME: 'mine', KEEP: 'x' })
  const jcode = new Jcode({ kernel })
  const env = jcode.env()
  assert.deepEqual([env.ANTHROPIC_API_KEY, env.openai_api_key, env.CLAUDE_CODE_X, env.KEEP, env.JCODE_HOME], [undefined, undefined, undefined, 'x', jcode.home])
  fs.mkdirSync(jcode.home, { recursive: true })
  const file = path.join(jcode.home, 'config.toml')
  for (const [before, after] of [[null, /^\[tools\]\nauto_background_timeout_ms = 0$/m], ['[tools]\nprofile = "full"\n', /^\[tools\]\nauto_background_timeout_ms = 0\nprofile/m], ['[tools]\na = 1\nauto_background_timeout_ms = 3000\n', /^\[tools\]\na = 1\nauto_background_timeout_ms = 0$/m]]) {
    if (before === null) fs.rmSync(file, { force: true }); else fs.writeFileSync(file, before)
    jcode.configure()
    assert.match(fs.readFileSync(file, 'utf8'), after)
  }
  kernel.envs = {}
  assert.throws(() => jcode.env(), status(503))
})

test('installs jcode, also after a script made Pinokio clear the module cache', { skip: process.platform !== 'win32' }, async (t) => {
  const { kernel, root } = setup(t)
  fs.writeFileSync(path.join(root, 'fake.exe'), 'the program')
  execFileSync('C:\\Windows\\System32\\tar.exe', ['-czf', path.join(root, 'a.tar.gz'), '-C', root, 'fake.exe'])
  const archive = fs.readFileSync(path.join(root, 'a.tar.gz'))
  const server = http.createServer((req, res) => res.end(archive)).listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  t.after(() => server.close())
  const release = { name: 'fake', url: `http://127.0.0.1:${server.address().port}/`, sha256: crypto.createHash('sha256').update(archive).digest('hex') }
  const install = async (jcode) => { jcode.install(); await until(() => !jcode.job || jcode.job.error); return jcode.state() }
  for (const id of Object.keys(require.cache)) if (id.includes('node_modules')) delete require.cache[id]
  const wrong = await install(new Jcode({ kernel, release: { ...release, sha256: '0' } }))
  assert.equal(wrong.installed, false)
  assert.match(wrong.installError, /not the file it should be/)
  const right = await install(new Jcode({ kernel, release }))
  assert.deepEqual([right.installError, right.installed], ['', true])
  assert.deepEqual(fs.readdirSync(path.join(root, 'config/agents')), ['jcode-1.12.0'], 'nothing else is left')
})
test('a process that can not be taken into a job is an error, not a silent pass', { skip: process.platform !== 'win32' }, () => {
  assert.throws(() => own(4), /failed with Windows error/) // the System process
})
test('an agent that can not be started, or speaks another version', async () => {
  await assert.rejects(new Acp({ command: 'C:/not/there.exe', args: [], env: process.env }).start())
  await assert.rejects(new Acp({ command: process.execPath, args: [fake], env: { ...process.env, FAKE_VERSION: '7' } }).start().finally(() => {}), /another version/)
})

test('the routes: the page, own pages only, nobody of the People list', async (t) => {
  const { kernel, agents } = setup(t)
  let person
  const app = express()
  app.set('view engine', 'ejs').set('views', path.resolve(__dirname, '../server/views'))
  app.use((req, res, next) => { req.person = person; next() }, express.json())
  registerAgentRoutes(app, { kernel, agents, getPageContext: () => ({ theme: 'dark', agent: 'web' }) })
  const server = http.createServer(app).listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  const base = `http://127.0.0.1:${server.address().port}`
  const api = `${base}/projects/p1/workspaces/p1/agent`
  const post = (url, body, headers = {}) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) })
  const html = await (await fetch(api)).text()
  assert.match(html, /data-agent-api="\/projects\/p1\/workspaces\/p1\/agent"/)
  const { session } = await (await post(`${api}/sessions`, {})).json()
  const { file } = await (await fetch(`${api}/sessions/${session.id}/files?name=a.html`, { method: 'PUT', body: '<b>' })).json()
  const sent = await fetch(`${api}/sessions/${session.id}/files/${file.id}`)
  assert.match(sent.headers.get('content-disposition'), /attachment/)
  assert.match(sent.headers.get('content-security-policy'), /sandbox/)
  assert.equal((await fetch(`${base}/projects/nope/workspaces/nope/agent`)).status, 404)
  assert.equal((await fetch(`${base}/projects/p1/workspaces/w9/agent/sessions/${session.id}`)).status, 404)
  assert.equal((await post(`${api}/sessions/${session.id}/message`, { text: 'x' }, { Origin: 'https://evil.example' })).status, 403)
  assert.deepEqual(await (await fetch(`${base}/agents/busy`)).json(), { ok: true, busy: 0 })
  person = { name: 'Dev', role: 'developer', projects: ['p1'] }
  assert.equal((await fetch(`${api}/state`)).status, 403)
})

test('the project page has the button, for its own folder and for a workspace', async () => {
  const view = (data) => ejs.renderFile(path.resolve(__dirname, '../server/views/project.ejs'), {
    theme: 'light', agent: 'web', person: null, workspaces: [], workspace: null, place: { id: 'p1', command: '', running: false, terminals: 0, shell: '', main: true },
    project: { id: 'p1', name: 'demo', path: '/me/demo', missing: false, git: true, branch: 'main', remote: '', kinds: [], launcher: false, branches: [] }, ...data,
  })
  assert.match(await view({}), /href="\/projects\/p1\/workspaces\/p1\/agent"/)
  assert.match(await view({ workspace: { id: 'w1', project_id: 'p1', branch: 'x', command: '' } }), /href="\/projects\/p1\/workspaces\/w1\/agent"/)
  assert.doesNotMatch(await view({ person: { name: 'Dev', role: 'developer' } }), /AI Agent/)
})
