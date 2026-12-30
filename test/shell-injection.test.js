// Values from a request, or from a checkpoint someone shared, that end up in a shell command
const assert = require('node:assert/strict')
const child_process = require('node:child_process')
const { EventEmitter } = require('node:events')
const os = require('node:os')
const test = require('node:test')

test('a Git URL can not carry a command', () => {
  const { assertGitUrl } = require('../kernel/util')
  for (const url of [
    'https://github.com/owner/repo.git', 'https://github.com/owner/repo#main', 'git@github.com:owner/repo.git', 'ssh://git@host:2222/~me/repo',
    'https://token@host/a%20b?x=1', 'file:///srv/repo', '/srv/git/repo', './repo', 'C:/repos/app',
  ]) assert.doesNotThrow(() => assertGitUrl(url), url)
  for (const url of [
    'https://x/$(calc)', 'https://x/`calc`', 'https://x/" & calc & "', 'https://x/;calc', 'https://x/a|calc', 'https://x/a>b', "https://x/'", 'https://x/a b',
    'https://x/a\ncalc', '--upload-pack=calc', 'ext::calc', '',
  ]) assert.throws(() => assertGitUrl(url), { status: 400 }, url)
})

test('an install link can not carry a command', async (t) => {
  const { JSDOM } = require('jsdom')
  const dom = new JSDOM('<body></body>', { url: 'http://localhost:42000/home?mode=download', runScripts: 'outside-only' })
  t.after(() => dom.window.close())
  const said = []
  dom.window.console.log = () => {}
  dom.window.N = class { Noty({ text }) { said.push(text) } }
  dom.window.fetch = async () => ({ ok: true, json: async () => ({ exists: false }) })
  dom.window.eval(`${require('node:fs').readFileSync(require('node:path').join(__dirname, '../server/public/install.js'), 'utf8')}\nwindow.install = install`)
  const run = async (name, url, options) => {
    const messages = []
    const socket = { close() {}, run: ({ params }, onpacket) => { messages.push(params.message); onpacket({ type: 'result', data: { error: ['stop'] } }) } }
    await dom.window.install(name, url, { cols: 80, rows: 24 }, socket, options)
    return messages
  }
  assert.deepEqual(await run('app', 'https://github.com/a/b', { branch: 'dev/x' }), ['git clone -b dev/x https://github.com/a/b.git app'])
  said.length = 0
  for (const [name, url, branch] of [['app', 'https://x/a;calc'], ['app', 'https://x/$(calc)'], ['app & calc', 'https://x/a'], ['app', 'https://x/a', 'main;calc'], ['app', '--upload-pack=calc']]) {
    assert.deepEqual(await run(name, url, branch ? { branch } : {}), [], url)
  }
  assert.equal(said.length, 5)
})

test('a commit of a checkpoint is a hash or nothing', () => {
  const Git = require('../kernel/git')
  const commit = (value) => Git.prototype.normalizeReposArray.call(Object.create(Git.prototype), [{ path: '.', remote: 'https://x/y', commit: value }])[0].commit
  const hash = '506c518a506c518a506c518a506c518a506c518a'
  assert.deepEqual([commit(hash), commit('506c518'), commit(`${hash}; calc`), commit('--orphan'), commit('$(calc)')], [hash, '506c518', null, null, null])
})

test('a path is shown and opened without a shell', (t) => {
  const spawned = []
  const executed = []
  t.mock.method(child_process, 'spawn', (file, args) => { spawned.push([file, ...args]); return new EventEmitter() })
  t.mock.method(child_process, 'exec', (command) => { executed.push(command) })
  t.mock.method(console, 'log', () => {})
  t.mock.method(console, 'warn', () => {})
  let platform = 'win32'
  t.mock.method(os, 'platform', () => platform)
  delete require.cache[require.resolve('../kernel/util')]
  t.after(() => { delete require.cache[require.resolve('../kernel/util')] })
  const Util = require('../kernel/util')
  const nasty = '/me/$(calc) `calc`'
  Util.openfs('C:\\a & b', { command: 'view' })
  Util.openfs('C:\\a & b', { mode: 'open' })
  platform = 'darwin'
  Util.openfs(nasty, {})
  Util.openfs(nasty, { action: 'open' })
  platform = 'linux'
  Util.openfs(nasty)
  assert.deepEqual(spawned, [
    ['explorer.exe', '/select,"C:\\a & b"'], ['explorer.exe', '"C:\\a & b"'], ['open', '-R', nasty], ['open', nasty], ['xdg-open', nasty],
  ])
  assert.deepEqual(executed, [])
  // an editor the caller names: this one does need the shell
  const kernel = { exec: async ({ message }) => { executed.push(message) } }
  Util.openfs("/me/it's $(calc)", { command: 'code' }, kernel)
  platform = 'win32'
  Util.openfs('C:\\me', { command: 'code' }, kernel)
  Util.openfs('C:\\me" & calc & "', { command: 'code' }, kernel)
  assert.deepEqual(executed, ["code '/me/it'\\''s $(calc)'", 'code "C:\\me"'])
})
