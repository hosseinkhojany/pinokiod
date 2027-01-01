// Which Claude Code session runs in a terminal (server/lib/shell_agent_sessions.js)
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { agentSessions, lastAnswer, chatOf } = require('../server/lib/shell_agent_sessions')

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
    { pid: 30, sessionId: 'a', name: 'Fix the login', startedAt: 1, status: 'idle', statusUpdatedAt: 500 },
    { pid: 31, sessionId: 'b', name: ' ', startedAt: 1, status: 'busy' },
    { pid: 32, sessionId: 'c', name: 'Asks', startedAt: 1, status: 'waiting' },
    { pid: 99, sessionId: 'elsewhere', name: 'Not here', startedAt: 1 },
  ])
  const processes = sampler([proc(10, 1), proc(20, 10), proc(30, 20), proc(11, 1), proc(31, 11), proc(12, 1), proc(32, 12), proc(99, 1)])
  const found = await agentSessions([shell('one', 10), shell('two', 11), shell('three', 12), shell('done', 10, { done: true })], processes, dir)
  assert.deepEqual([...found], [
    ['one', { uri: 'claude:a', name: 'Fix the login', idle: true, done: true, since: 500 }],
    ['two', { uri: 'claude:b', name: 'Claude', idle: false, done: false, since: 0 }],
    ['three', { uri: 'claude:c', name: 'Asks', idle: true, done: false, since: 0 }], // a dialog is open: it waits for a person too
  ])
})

test('the newest session wins, and nothing is found without sessions or a process list', async (t) => {
  const dir = folder(t, [{ pid: 30, sessionId: 'old', name: 'Old', startedAt: 1 }, { pid: 31, sessionId: 'new', name: 'New', startedAt: 2 }])
  const processes = sampler([proc(10, 1), proc(30, 10), proc(31, 30)])
  assert.equal((await agentSessions([shell('one', 10)], processes, dir)).get('one').uri, 'claude:new')
  assert.equal((await agentSessions([shell('one', 10)], processes, path.join(dir, 'missing'))).size, 0)
  assert.equal((await agentSessions([shell('one', 10)], { getSnapshot: async () => ({ available: false }) }, dir)).size, 0)
})

// The transcript of a session: ~/.claude/projects/<folder>/<sessionId>.jsonl
function transcript(t, name, entries, raw = '') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'answers-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.mkdirSync(path.join(root, 'C--shop'))
  fs.writeFileSync(path.join(root, 'C--shop', `${name}.jsonl`), raw + entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n')
  return root
}
const said = (uuid, ...blocks) => ({ type: 'assistant', uuid, message: { content: blocks.map((block) => (typeof block === 'string' ? { type: 'text', text: block } : block)) } })
const queued = (prompt, kind = 'human') => ({ type: 'attachment', attachment: { type: 'queued_command', prompt, origin: { kind } } })
const asked = (text) => ({ type: 'user', message: { content: text } })

test('the last answer is the text after the last tool result, with all of it', async (t) => {
  const root = transcript(t, 'abc', [
    asked('first'), said('a1', 'An old answer.'),
    asked('second'), said('a2', 'I will look.', { type: 'tool_use', name: 'Read' }), { type: 'user', message: { content: [{ type: 'tool_result' }] } },
    said('a3', { type: 'thinking', thinking: 'hm' }), said('a4', '# Done\n\nIt works.', 'Second part.'),
    { ...said('x1', 'A sub-agent talks.'), isSidechain: true }, { type: 'system', content: 'stop hook' },
  ], 'not json\n')
  assert.deepEqual(await lastAnswer('claude:abc', root), { id: 'a4', text: '# Done\n\nIt works.\n\nSecond part.', question: 'second' })
})

test('the question of an answer is the last prompt of a person, also far back in a long turn', async (t) => {
  const question = async (...entries) => (await lastAnswer('claude:abc', transcript(t, 'abc', entries))).question
  const human = (content) => ({ type: 'user', origin: { kind: 'human' }, message: { content } })
  const result = (size) => ({ type: 'user', message: { content: [{ type: 'tool_result', content: 'x'.repeat(size) }] } })
  assert.equal(await question(human([{ type: 'image' }, { type: 'text', text: 'What is this?' }]), said('a', 'A cat.')), 'What is this?')
  assert.equal(await question(human('<system-reminder>\nnote\n</system-reminder>\nGo on'), said('a', 'Ok.')), 'Go on')
  assert.equal(await question(human('<command-message>x</command-message>\n<command-name>/review</command-name>\n<command-args>the login</command-args>'), { ...asked('The text of the skill'), isMeta: true }, said('a', 'Ok.')), '/review the login')
  assert.equal(await question(human('Build it'), { ...asked('<task-notification>done</task-notification>'), origin: { kind: 'task-notification' } }, said('a', 'Built.')), 'Build it')
  assert.equal(await question(asked('Older version'), asked('<local-command-stdout>x</local-command-stdout>'), asked('[Request interrupted by user]'), said('a', 'Ok.')), 'Older version')
  assert.equal(await question(human('Ask'), said('a', 'Working.'), queued('And this?'), said('b', 'Both done.')), 'And this?')
  assert.equal(await question(human('Ask'), { ...asked('This session is being continued from a previous conversation'), isCompactSummary: true }, said('a', 'Ok.')), 'Ask')
  assert.equal(await question(human('Long work'), result(3 * 1024 * 1024), said('a', 'Done.')), 'Long work')
})

test('there is no answer while a turn works, for another agent, or for a session without a file', async (t) => {
  const root = transcript(t, 'abc', [asked('first'), said('a1', 'Old.'), asked('second'), said('a2', { type: 'tool_use', name: 'Bash' })])
  assert.equal(await lastAnswer('claude:abc', root), null) // asked, and no text yet
  assert.equal(await lastAnswer('claude:other', root), null)
  assert.equal(await lastAnswer('codex:abc', root), null)
  assert.equal(await lastAnswer('claude:../abc', root), null)
  assert.equal(await lastAnswer('claude:abc', path.join(root, 'missing')), null)
})

test('the chat of a session has what the person and Claude said, and nothing else', async (t) => {
  const root = transcript(t, 'abc', [
    asked('Fix it'), said('a1', { type: 'thinking', thinking: 'hm' }, 'I look.', { type: 'tool_use', name: 'Read' }),
    { type: 'user', message: { content: [{ type: 'tool_result', content: 'SECRET' }] } }, queued('Also the page'), queued('<task-notification>x</task-notification>', 'task-notification'),
    said('a2', '# Done'), { ...said('x', 'A sub-agent talks.'), isSidechain: true },
    { ...asked('This session is being continued'), isCompactSummary: true }, asked('Thanks'),
  ], 'not json\n')
  assert.equal(await chatOf('claude:abc', root), '## You\n\nFix it\n\n## Claude\n\nI look.\n\n## You\n\nAlso the page\n\n## Claude\n\n# Done\n\n## You\n\nThanks')
  for (const none of ['claude:other', 'codex:abc', 'claude:../abc']) assert.equal(await chatOf(none, root), '')
})
