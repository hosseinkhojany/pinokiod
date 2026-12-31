// The list of terminal sessions of a folder (server/public/shell-sessions.js), here in the toolbar
// of a terminal page: the shells that run in the folder, and earlier sessions of a coding agent.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const { JSDOM } = require('jsdom')

const script = fs.readFileSync(path.resolve(__dirname, '../server/public/shell-sessions.js'), 'utf8')
const markup = `<div class="sessions" id="sessions" data-id="shell/demo_bash?session=one" data-cwd="C:\\pinokio\\api\\demo" hidden>
  <button id="sessions-btn" type="button" aria-expanded="false"></button>
  <span id="sessions-count"></span>
  <div id="sessions-menu" hidden></div>
</div>`

const until = async (check) => {
  for (let i = 0; i < 100; i += 1) {
    if (check()) return true
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return check()
}

async function page(t, shells, earlier = { items: [] }) {
  const dom = new JSDOM(`<!doctype html><body>${markup}</body>`, { url: 'http://127.0.0.1:42000/shell/demo_bash', runScripts: 'outside-only', pretendToBeVisual: true })
  t.after(() => dom.window.close())
  const asked = []
  dom.window.fetch = async (url) => {
    asked.push(url)
    const answer = url === '/info/shells' ? shells : typeof earlier === 'function' ? earlier() : earlier
    return { ok: !!answer, json: async () => answer }
  }
  dom.window.eval(script)
  const doc = dom.window.document
  const rows = () => Array.from(doc.querySelectorAll('.sessions-row'))
  return { doc, asked, rows, text: () => doc.getElementById('sessions-menu').textContent }
}

const now = Date.now()
const shells = [
  { id: 'shell/demo_bash?session=one', path: 'c:/pinokio/api/demo', shell: 'bash', start_time: now - 60000 },
  { id: 'shell/demo_bash?session=two', path: 'C:\\pinokio\\api\\demo\\src', shell: 'bash', source_message: 'npm run dev\nsecond line', start_time: now - 3600000 * 2 },
  { id: 'shell/other_bash?session=x', path: 'C:\\pinokio\\api\\other', shell: 'bash', start_time: now },
  { id: 'shell/demo_bash?session=gone', path: 'C:\\pinokio\\api\\demo', shell: 'bash', done: true, start_time: now },
  { id: 'shell/demo2_bash?session=y', path: 'C:\\pinokio\\api\\demo2', shell: 'bash', start_time: now },
  { id: 'start-demo.js', path: 'C:\\pinokio\\api\\demo', shell: 'bash', start_time: now },
]
const earlier = (id, more) => ({ uri: `claude:${id}`, name: `Session ${id}`, provider_label: 'Claude', url: `/shell/terminals-claude-${id}?session=${id}`, resume_capable: true, timestamp: now - 86400000, ...more })

test('lists the live shells of the folder and below it, and nothing else', async (t) => {
  const { doc, rows } = await page(t, shells)
  await until(() => !doc.getElementById('sessions').hidden)
  assert.deepEqual(rows().map((row) => row.getAttribute('href')), ['/shell/demo_bash?session=two', '/shell/demo_bash?session=one'])
  assert.equal(doc.getElementById('sessions-count').textContent, '2')
  assert.equal(rows()[1].dataset.current, 'true')
  assert.match(rows()[1].textContent, /^bashopen here · 1m ago$/)
  assert.match(rows()[0].textContent, /^npm run dev2h ago$/)
})

test('the link of a shell in a project works: its name has the folder in it', async (t) => {
  const { rows } = await page(t, [{ id: 'shell//c/pinokio/api/demo_dev.cmd.plain?session=s', path: 'C:\\pinokio\\api\\demo', shell: 'cmd.exe', start_time: now }])
  await until(() => rows().length)
  assert.equal(rows()[0].getAttribute('href'), '/shell/%2Fc%2Fpinokio%2Fapi%2Fdemo_dev.cmd.plain?session=s')
})

test('the menu shows earlier sessions too, those that run only once and by their name', async (t) => {
  const running = { id: 'shell/terminals-claude-a?session=a', path: 'C:\\pinokio\\api\\demo', source_message: 'npx claude --resume "a"', start_time: now }
  const { doc, asked, rows, text } = await page(t, [running], { items: [earlier('a'), earlier('b', { summary: 'and the last question' }), earlier('c', { resume_capable: false, url: '#' })], pagination: { hasMore: true } })
  await until(() => !doc.getElementById('sessions').hidden)
  const menu = doc.getElementById('sessions-menu')
  assert.equal(asked.length, 1, 'earlier sessions are not read before somebody looks')
  doc.getElementById('sessions-btn').click()
  assert.equal(menu.hidden, false)
  await until(() => rows().length === 2)
  assert.deepEqual(rows().map((row) => row.firstChild.textContent), ['Session a', 'Session band the last question'])
  assert.match(rows()[1].textContent, /Claude · 1d ago$/)
  doc.querySelector('.sessions-more').click()
  assert.equal(menu.hidden, false, 'Show more keeps the menu open')
  const query = new URLSearchParams(asked.at(-1).slice('/home?'.length))
  assert.deepEqual([query.get('workspace'), query.get('limit')], ['C:\\pinokio\\api\\demo', '30'])
  doc.body.click()
  assert.equal(menu.hidden, true)
  assert.doesNotMatch(text(), /Session c/)
})

test('a plain terminal that runs an agent has its name, not "cmd"', async (t) => {
  const plain = { id: 'shell/demo_cmd?session=p', path: 'C:\\pinokio\\api\\demo', shell: 'C:\\Windows\\System32\\cmd.exe', start_time: now }
  const named = { ...plain, id: 'shell/demo_cmd?session=n', agent: { uri: 'claude:n', name: 'From the file' } }
  const listed = { ...plain, id: 'shell/demo_cmd?session=l', agent: { uri: 'claude:l', name: 'From the file' } }
  const { doc, rows } = await page(t, [plain, named, listed], { items: [earlier('l', { name: 'From the list' })] })
  await until(() => !doc.getElementById('sessions').hidden)
  doc.getElementById('sessions-btn').click()
  const titles = () => rows().map((row) => row.firstChild.textContent)
  await until(() => titles()[2] === 'From the list')
  assert.deepEqual(titles(), ['cmd', 'From the file', 'From the list'])
  assert.equal(rows().length, 3, 'a running session is not listed again as an earlier one')
})

test('says so when nothing is there, and when it cannot be read', async (t) => {
  const none = await page(t, [])
  none.doc.getElementById('sessions-btn').click()
  await until(() => /No previous/.test(none.text()))
  assert.match(none.text(), /No terminal is running\./)
  const failed = await page(t, [], null)
  failed.doc.getElementById('sessions-btn').click()
  assert.match(failed.text(), /Loading…/)
  assert.ok(await until(() => /Couldn't read the previous sessions\.Try again/.test(failed.text())))
})

test('Show more shows that it is loading, and offers another try after an error', async (t) => {
  let more = { items: [earlier('a')], pagination: { hasMore: true } }
  const { doc, rows, text } = await page(t, [], () => more)
  const press = () => doc.querySelector('.sessions-more').click()
  doc.getElementById('sessions-btn').click()
  await until(() => rows().length === 1)
  more = null
  press()
  assert.match(text(), /Session a.*Loading more…$/)
  assert.equal(doc.querySelector('.sessions-more'), null)
  await until(() => /Try again/.test(text()))
  assert.equal(rows().length, 1, 'what was there stays')
  more = { items: [earlier('a'), earlier('b')] }
  press()
  await until(() => rows().length === 2)
  assert.doesNotMatch(text(), /Try again|Couldn't|Loading/)
})

test('stays hidden for somebody who may not read what runs', async (t) => {
  const { doc } = await page(t, null)
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(doc.getElementById('sessions').hidden, true)
})
