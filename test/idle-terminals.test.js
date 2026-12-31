// Which terminals Pinokio stops for sitting idle (server/lib/idle_terminals.js)
const assert = require('node:assert/strict')
const test = require('node:test')
const { idleTerminals, stopIdleTerminals } = require('../server/lib/idle_terminals')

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
  const processes = sampler([proc(10, 1, 'cmd.exe'), proc(11, 10, 'node.exe'), proc(20, 1, 'bash'), proc(21, 20, 'bash'), proc(22, 21, 'claude')])
  assert.deepEqual(await ids([shell('one', 10), shell('two', 20)], processes), [])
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
