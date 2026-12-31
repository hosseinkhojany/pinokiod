// What an earlier Claude session is called in the list of sessions (server/lib/terminal_session_helpers.js)
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { createTerminalSessionHelpers } = require('../server/lib/terminal_session_helpers')

test('a session has its own title, else the last thing the user asked, also in a long transcript', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pinokio-titles-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const cwd = path.join(home, 'shop')
  const folder = path.join(home, '.claude', 'projects', 'shop')
  fs.mkdirSync(folder, { recursive: true })
  const said = (sessionId, minute, content, more) => ({ type: 'user', sessionId, cwd, timestamp: new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString(), message: { role: 'user', content }, ...more })
  const save = (id, records) => fs.writeFileSync(path.join(folder, `${id}.jsonl`), records.map((record) => `${JSON.stringify(record)}\n`).join(''))
  save('titled', [said('titled', 1, 'hello'), { type: 'ai-title', aiTitle: 'Fix the login', sessionId: 'titled' }, said('titled', 2, 'thanks')])
  save('asked', [
    said('asked', 3, [{ type: 'text', text: 'add a button' }, { type: 'text', text: '[Image: source: 1.png]' }]),
    said('asked', 4, '<system-reminder>not the user</system-reminder>'),
    said('asked', 5, [{ type: 'text', text: '[Request interrupted by user]' }]),
    said('asked', 6, 'a skill', { isMeta: true }),
  ])
  const filler = Array.from({ length: 900 }, (_, i) => ({ type: 'assistant', sessionId: 'long', cwd, message: { role: 'assistant', content: `${i} ${'é'.repeat(1000)}` } }))
  save('long', [said('long', 7, 'first'), ...filler, said('long', 8, 'the last question')])

  const kernel = { homedir: path.join(home, 'pinokio'), path: (...names) => path.join(home, 'pinokio', ...names), shell: { shells: [] }, store: { get: () => undefined } }
  const { buildTerminalSessions } = createTerminalSessionHelpers({ kernel, fs, path, os: { ...os, homedir: () => home }, crypto })
  const sessions = (await buildTerminalSessions(true)).filter((item) => item.cwd === cwd)
  assert.deepEqual(sessions.map((item) => [item.uri, item.name]), [
    ['claude:long', 'the last question'],
    ['claude:asked', 'add a button'],
    ['claude:titled', 'Fix the login'],
  ])
})
