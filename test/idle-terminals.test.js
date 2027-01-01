// Which terminals Pinokio stops for sitting idle (server/lib/idle_terminals.js)
const assert = require('node:assert/strict')
const test = require('node:test')
const { idleTerminals, idleMinutes, stopIdleTerminals } = require('../server/lib/idle_terminals')

const NOW = 10_000_000
const OLD = NOW - 31 * 60_000
const proc = (pid, ppid, name) => [pid, { pid, ppid, name }]
const sampler = (list, available = true) => ({ getSnapshot: async () => ({ available, processes: new Map(list) }) })
const shell = (id, pid, more) => ({ id, terminal_id: id, ptyProcess: { pid }, lastDataAt: OLD, ...more })
const ids = async (shells, processes) => (await idleTerminals(shells, processes, NOW)).map((s) => s.id)

test('an idle terminal with only an empty prompt is stopped, also with shells and console hosts below it', async () => {
  const processes = sampler([proc(10, 1, 'cmd.exe'), proc(11, 10, 'conhost.exe'), proc(20, 1, 'bash'), proc(21, 20, 'C:\\Windows\\powershell.exe')])
  assert.deepEqual(await ids([shell('one', 10), shell('two', 20)], processes), ['one', 'two'])
})

test('a program below the terminal keeps it, also below a shell', async () => {
  const processes = sampler([proc(10, 1, 'cmd.exe'), proc(11, 10, 'node.exe'), proc(20, 1, 'bash'), proc(21, 20, 'bash'), proc(22, 21, 'vite.exe')])
  assert.deepEqual(await ids([shell('one', 10), shell('two', 20)], processes), [])
})

test('a program that lost its parent is found on the console of the terminal, and an unknown console keeps it', async () => {
  // sh.exe (21) and what it runs: their parent, a bash, is gone
  const processes = sampler([
    proc(20, 1, 'bash.exe'), proc(21, 999, 'sh.exe'), proc(22, 21, 'node.exe'),
    proc(30, 1, 'bash.exe'), proc(31, 998, 'sh.exe'), proc(32, 31, 'claude.exe'),
    proc(40, 1, 'bash.exe'), proc(41, 40, 'bash.exe'),
    proc(50, 1, 'bash.exe'),
    proc(60, 1, 'cmd.exe'), proc(61, 60, 'node.exe'),
  ])
  const asked = []
  const on = (pid, list) => shell(String(pid), pid, { ptyProcess: { pid, _agent: { _getConsoleProcessList: async () => { asked.push(pid); return list } } } })
  const helper = 7777 // of node-pty: on the console, but not there when the processes were listed
  const shells = [on(20, [helper, 22, 21, 20]), on(30, [helper, 32, 31, 30]), on(40, [helper, 41, 40]), on(50, [50]), on(60, [helper, 61, 60])]
  assert.deepEqual(await ids(shells, processes), ['30', '40'])
  assert.deepEqual(asked, [20, 30, 40, 50]) // 60 has a program in its tree already
})

test('a coding agent that has no output is stopped with what it started, but a server beside it is not its own', async () => {
  const processes = sampler([
    proc(10, 1, 'cmd.exe'), proc(11, 10, 'node.exe'), proc(12, 11, 'cmd.exe'), proc(13, 12, 'claude.exe'), proc(14, 13, 'node.exe'), // Claude, and an MCP server of it
    proc(20, 1, 'bash'), proc(21, 20, 'codex.exe'), proc(22, 21, 'npm.exe'),
    proc(30, 1, 'cmd.exe'), proc(31, 30, 'node.exe'), // node alone is a program
  ])
  assert.deepEqual(await ids([shell('claude', 10), shell('codex', 20), shell('node', 30)], processes), ['claude', 'codex'])
  assert.deepEqual(await ids([shell('claude', 10, { lastDataAt: NOW - 60_000 })], processes), [])
})

test('the minutes are the setting idle_minutes, 30 when it is not set or wrong, and 0 stops nothing', async () => {
  const minutes = (value) => idleMinutes({ store: { get: () => value } })
  assert.deepEqual([undefined, null, -1, 'x', 45, 0].map(minutes), [30, 30, 30, 30, 45, 0])
  assert.equal(idleMinutes({}), 30)
  const killed = []
  const idle = { ...shell('one', 10), lastDataAt: NOW - 40 * 60_000, kill: () => killed.push('one') }
  for (const [value, expected] of [[0, []], [60, []], [10, ['one']]]) {
    killed.length = 0
    let tick
    stopIdleTerminals({ store: { get: () => value }, shell: { shells: [idle] } }, sampler([proc(10, 1, 'cmd.exe')]), (fn) => { tick = fn; return { unref() {} } })
    const real = Date.now
    Date.now = () => NOW
    try { await tick() } finally { Date.now = real }
    assert.deepEqual(killed, expected, String(value))
  }
})

test('a terminal that Telegram or a page started has no terminal_id, but is a terminal of a person too', async () => {
  const processes = sampler([proc(10, 1, 'cmd.exe'), proc(11, 1, 'cmd.exe'), proc(12, 1, 'cmd.exe'), proc(13, 1, 'cmd.exe')])
  const made = (id, pid) => shell(id, pid, { terminal_id: null })
  assert.deepEqual(await ids([made('shell/terminals-claude-abc?session=abc', 10), made('shell/workspace-p1-terminal?session=s1', 11), made('shell/workspace-p1?session=s1', 12), made('41262d50-e8e3', 13)], processes), ['shell/terminals-claude-abc?session=abc', 'shell/workspace-p1-terminal?session=s1'])
})

test('a terminal with recent output, a script shell, an ended shell and a plain pid are kept', async () => {
  const processes = sampler([proc(10, 1, 'cmd.exe'), proc(11, 1, 'cmd.exe'), proc(12, 1, 'cmd.exe'), proc(13, 1, 'cmd.exe')])
  const kept = [
    shell('recent', 10, { lastDataAt: NOW - 60_000 }),
    shell('script', 11, { terminal_id: null }),
    shell('done', 12, { done: true }),
    { id: 'nopty', terminal_id: 'x', lastDataAt: OLD },
  ]
  assert.deepEqual(await ids(kept, processes), [])
  // no output yet: the start counts
  assert.deepEqual(await ids([shell('new', 13, { lastDataAt: undefined, start_time: OLD })], processes), ['new'])
})

test('nothing is stopped when the process list is not known, and the sampler is not asked without an idle terminal', async () => {
  assert.deepEqual(await ids([shell('one', 10)], sampler([proc(10, 1, 'cmd.exe')], false)), [])
  const asked = { getSnapshot: async () => { throw new Error('asked') } }
  assert.deepEqual(await ids([shell('one', 10, { lastDataAt: NOW })], asked), [])
})

test('the timer kills what is idle and goes on after an error', async () => {
  const killed = []
  const idle = { ...shell('one', 10), kill: (message, force) => killed.push([message, force]) }
  const kernel = { shell: { shells: [idle] } }
  let tick
  const timer = stopIdleTerminals(kernel, sampler([proc(10, 1, 'cmd.exe')]), (fn) => { tick = fn; return { unref() {} } })
  assert.ok(timer)
  idle.lastDataAt = 1 // far in the past for the real clock too
  await tick()
  assert.deepEqual(killed, [['', true]])
  kernel.shell = null
  await tick()
})
