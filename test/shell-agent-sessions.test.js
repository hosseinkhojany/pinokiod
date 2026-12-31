// Which Claude Code session runs in a terminal (server/lib/shell_agent_sessions.js)
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { agentSessions } = require('../server/lib/shell_agent_sessions')

const proc = (pid, ppid) => [pid, { pid, ppid }]
const sampler = (list) => ({ getSnapshot: async () => ({ available: true, processes: new Map(list) }) })
const shell = (id, pid, more) => ({ id, ptyProcess: { pid }, ...more })

function folder(t, sessions) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-sessions-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  for (const session of sessions) fs.writeFileSync(path.join(dir, `${session.pid}.json`), JSON.stringify(session))
  fs.writeFileSync(path.join(dir, '7.json'), 'not json')
  return dir
}

test('a session below a terminal is the session of that terminal, and its name', async (t) => {
  const dir = folder(t, [
    { pid: 30, sessionId: 'a', name: 'Fix the login', startedAt: 1 },
    { pid: 31, sessionId: 'b', name: ' ', startedAt: 1 },
    { pid: 99, sessionId: 'elsewhere', name: 'Not here', startedAt: 1 },
  ])
  const processes = sampler([proc(10, 1), proc(20, 10), proc(30, 20), proc(11, 1), proc(31, 11), proc(99, 1)])
  const found = await agentSessions([shell('one', 10), shell('two', 11), shell('three', 12), shell('done', 10, { done: true })], processes, dir)
  assert.deepEqual([...found], [
    ['one', { uri: 'claude:a', name: 'Fix the login' }],
    ['two', { uri: 'claude:b', name: 'Claude' }],
  ])
})

test('the newest session wins, and nothing is found without sessions or a process list', async (t) => {
  const dir = folder(t, [{ pid: 30, sessionId: 'old', name: 'Old', startedAt: 1 }, { pid: 31, sessionId: 'new', name: 'New', startedAt: 2 }])
  const processes = sampler([proc(10, 1), proc(30, 10), proc(31, 30)])
  assert.equal((await agentSessions([shell('one', 10)], processes, dir)).get('one').uri, 'claude:new')
  assert.equal((await agentSessions([shell('one', 10)], processes, path.join(dir, 'missing'))).size, 0)
  assert.equal((await agentSessions([shell('one', 10)], { getSnapshot: async () => ({ available: false }) }, dir)).size, 0)
})
