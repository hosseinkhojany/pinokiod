// Telegram: the bot (server/lib/telegram.js), what it tells about sessions (telegram_sessions.js) and the
// section of the Settings page (server/public/telegram-settings.js). Telegram is played by a fake fetch.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { JSDOM } = require('jsdom')
const Store = require('../kernel/store')
const People = require('../server/lib/people')
const Telegram = require('../server/lib/telegram')
const telegramSessions = require('../server/lib/telegram_sessions')
const richText = require('../server/lib/telegram_rich')

const TOKEN = '123456789:AAHfakefakefakefakefakefakefakefake'
const OWNER = 5

// A Telegram that answers every method; getUpdates never ends, so no loop runs.
// File "x" is kept at files/x; what is in it is "data of x", and "broken" can't be fetched
function fakeTelegram(answers = {}) {
  const calls = []
  let next = 100
  const fetch = async (url, init) => {
    if (url.startsWith('https://api.telegram.org/file/bot')) {
      const name = url.split('/').pop()
      calls.push({ url, method: 'file' })
      if (name === 'broken') throw new Error(`no answer from ${url}`)
      return { ok: true, arrayBuffer: async () => new TextEncoder().encode(`data of ${name}`).buffer }
    }
    const method = url.split('/').pop()
    const body = init.body instanceof FormData ? Object.fromEntries(init.body) : JSON.parse(init.body) // a file comes as a form
    if (method === 'getUpdates') return new Promise(() => {})
    const answer = answers[method] ? answers[method](body) : { ok: true, result: ['sendMessage', 'sendDocument', 'sendRichMessage'].includes(method) ? { message_id: (next += 1) } : method === 'getFile' ? { file_path: `files/${body.file_id}` } : true }
    calls.push({ url, method, body, result: answer.result })
    return { json: async () => answer }
  }
  return { fetch, calls, sent: () => calls.filter((call) => call.method === 'sendMessage') }
}
function setup(t, { paired = true, answers } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'telegram-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const store = Object.assign(Object.create(Store.prototype), { root })
  if (paired) store.set('telegram', { token: TOKEN, bot: 'pinokio_bot', bot_id: 1, chat_id: OWNER, chat_name: 'Ada' })
  const telegram = fakeTelegram(answers)
  const kernel = { store, path: (...parts) => path.join(root, ...parts) }
  let codes = 0
  const people = new People({ kernel, newCode: () => ({ code: `CODE${(codes += 1)}`, token: `token${codes}` }) })
  const bot = new Telegram({ kernel, people, fetch: telegram.fetch, wait: async () => {} })
  t.after(() => bot.stop())
  return { store, kernel, people, bot, ...telegram }
}
const says = (chat, text, more) => ({ update_id: 1, message: { message_id: 50, chat: { id: chat, type: 'private', first_name: 'Ada' }, text, ...more } })
const presses = (data, chat = OWNER) => ({ update_id: 2, callback_query: { id: 'press', data, message: { message_id: 7, chat: { id: chat, type: 'private' } } } })

// ---- the bot ----------------------------------------------------------------------------------------
test('a token is checked with Telegram, never shown, and the chat is paired by the code once', async (t) => {
  const { bot, store, calls, sent } = setup(t, { paired: false, answers: { getMe: () => ({ ok: true, result: { id: 1, username: 'pinokio_bot' } }) } })
  await assert.rejects(bot.connect('not a token'), (error) => error.status === 400)
  await bot.connect(` ${TOKEN} `)
  assert.equal(calls[0].url, `https://api.telegram.org/bot${TOKEN}/getMe`)
  const state = bot.state()
  assert.equal(JSON.stringify(state).includes(TOKEN), false)
  assert.deepEqual([state.connected, state.paired, state.bot, /^[0-9a-f]{8}$/.test(state.code)], [true, false, 'pinokio_bot', true])

  await bot.handle(says(9, `/start ${state.code}`, { chat: { id: 9, type: 'group' } }))
  await bot.handle(says(9, '/start 00000000'))
  assert.equal(store.get('telegram').chat_id, undefined)
  bot.code.until = Date.now() - 1 // ran out
  await bot.handle(says(8, `/start ${state.code}`))
  assert.equal(store.get('telegram').chat_id, undefined)

  const code = bot.pair()
  await bot.handle(says(OWNER, `/start ${code}`))
  assert.deepEqual([store.get('telegram').chat_id, store.get('telegram').chat_name, bot.state().paired, bot.state().code], [OWNER, 'Ada', true, ''])
  await bot.handle(says(9, `/start ${code}`)) // used already
  assert.equal(store.get('telegram').chat_id, OWNER)
  assert.deepEqual(sent().map((call) => call.body.chat_id), [9, 9, 8, OWNER, 9])
  assert.match(sent()[3].body.text, /Pinokio is connected/)

  bot.forget()
  assert.deepEqual([store.get('telegram'), bot.state().connected], [undefined, false])
})

test('only the paired chat is heard: commands, buttons and replies', async (t) => {
  const { bot, sent, calls } = setup(t, { answers: { sendMessage: (() => { let n = 0; return () => (n += 1) === 1 ? { ok: false, error_code: 429, parameters: { retry_after: 1 } } : { ok: true, result: { message_id: 200 + n } } })() } })
  const heard = []
  bot.command('sessions', 'what runs', (words) => heard.push(['command', words]))
  bot.button('x', (rest) => { heard.push(['button', rest]); return 'Done' })
  bot.reply('thing', (target, text) => heard.push(['reply', target.id, text]))

  await bot.handle(says(9, '/sessions'))
  await bot.handle({ update_id: 3, callback_query: { id: 'p', data: 'x:1', message: { chat: { id: 9 } } } })
  assert.deepEqual([heard, calls.length], [[], 0])

  await bot.handle(says(OWNER, '/sessions@pinokio_bot all'))
  await bot.handle(presses('x:a:b'))
  assert.deepEqual([calls.at(-1).method, calls.at(-1).body], ['answerCallbackQuery', { callback_query_id: 'press', text: 'Done' }])
  const id = await bot.send('hello', { target: { kind: 'thing', id: 'T' } })
  assert.equal(id, 202) // after one "too many requests"
  await bot.handle(says(OWNER, 'go on', { reply_to_message: { message_id: id } }))
  await bot.handle(says(OWNER, 'and?', { reply_to_message: { message_id: 1 } }))
  assert.deepEqual(heard, [['command', 'all'], ['button', 'a:b'], ['reply', 'T', 'go on']])
  assert.match(sent().at(-1).body.text, /belongs to nothing/)
})

// ---- sessions ---------------------------------------------------------------------------------------
function sessions(t) {
  const all = setup(t)
  const answers = []
  const prompts = []
  const emitted = []
  const saved = [{ id: 's1', title: 'Fix the login', project_id: 'p1' }]
  const created = []
  const agents = {
    watchers: new Set(),
    live: new Map([['s1', { id: 's1', status: 'ready' }]]),
    saved: () => saved,
    create: (place) => {
      created.push(place)
      saved.push({ id: 's2', title: '', project_id: place.project_id })
      return saved.at(-1)
    },
    answer: (session, question, allow) => answers.push([session.id, question, allow]),
    attach: async (session, name, data) => ({ id: `${session.id}-${name}`, name, data: String(data) }),
    prompt: async (session, text, files) => prompts.push([session.id, text, ...files.map((file) => `${file.id}: ${file.data}`)]),
  }
  all.store.set('projects', [{ id: 'p1', name: 'shop', path: 'C:/shop' }])
  const rows = ['$ claude', 'Do you want to run npm test?', '1. Yes  2. No', '']
  const shell = {
    id: 'shell/terminals-claude-x?cwd=C:/shop', path: 'C:/shop', source_message: 'claude', monitor: 'start', lastUserInputAt: 0, done: false,
    vt: { rows: rows.length, buffer: { active: { baseY: 0, getLine: (y) => ({ translateToString: () => rows[y] }) } } },
    setUserActive() { this.lastUserInputAt = Date.now() },
  }
  all.kernel.shell = { shells: [shell], get: (id) => all.kernel.shell.shells.find((item) => item.id === id) || null, emit: (params) => emitted.push(params) }
  all.kernel.shell.kill = ({ id }) => {
    all.kernel.shell.get(id).done = true
    all.kernel.shell.shells = all.kernel.shell.shells.filter((item) => item.id !== id)
  }
  const starts = []
  const past = []
  const inside = new Map()
  const written = new Map() // uri of a session -> { id, text }: its last answer
  const chats = new Map() // uri of a session -> its chat
  const resumed = []
  const empty = new Set() // ids of terminals with only an empty prompt
  const terminals = {
    previous: async () => past,
    idle: async (list) => list.filter((item) => empty.has(item.id)),
    agents: async () => new Map(inside),
    answer: async (uri) => written.get(uri) || null,
    chat: async (uri) => chats.get(uri) || '',
    resume: async (item) => {
      resumed.push(item.uri)
      const [provider, session] = item.uri.split(':')
      const id = `shell/terminals-${provider}-${session}?session=${session}`
      all.kernel.shell.shells.push({ ...shell, id, source_message: `npx claude --resume "${session}"`, lastUserInputAt: 0 })
      return id
    },
    providers: () => [{ key: 'claude', label: 'Claude' }, { key: 'codex', label: 'Codex' }],
    start: async ({ project, provider }) => {
      starts.push([project.id, provider])
      const id = `shell/workspace-${project.id}-terminal?session=new`
      all.kernel.shell.shells.push({ ...shell, id, source_message: 'npx -y @anthropic-ai/claude-code@latest', lastUserInputAt: 0 })
      return id
    },
  }
  const made = []
  terminals.makeApp = async ({ project, provider, name = project.name }) => {
    if (name === 'taken' || made.some((app) => app[2] === name)) throw Object.assign(new Error('Folder already exists.'), { status: 409 })
    made.push([project.id, provider, name])
    const id = `shell/workspace-app-${name}-terminal?session=new`
    all.kernel.shell.shells.push({ ...shell, id, source_message: 'npx claude "My message is in SPEC.md."', lastUserInputAt: 0 })
    return id
  }
  const features = telegramSessions(all.bot, { kernel: all.kernel, agents, terminals, every: () => null })
  const tell = (event) => { for (const watch of agents.watchers) watch(agents.live.get('s1'), event) }
  return { ...all, agents, answers, prompts, emitted, created, starts, made, past, inside, empty, written, chats, resumed, shell, rows, look: features.look, tell }
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 20))

test('an AI Agent question has Allow and Deny, and "finished" can be answered by a reply', async (t) => {
  const { bot, sent, calls, answers, prompts, tell } = sessions(t)
  tell({ type: 'status', status: 'working' })
  tell({ type: 'ask', id: 'q1', kind: 'execute', title: 'npm test' })
  await settle()
  const question = sent().at(-1).body
  assert.match(question.text, /Fix the login · shop<\/b> asks to run:\n<pre>npm test<\/pre>/)
  assert.deepEqual(question.reply_markup.inline_keyboard[0].map((button) => button.callback_data), ['aa:q1:1', 'aa:q1:0'])

  await bot.handle(presses('aa:q1:1'))
  assert.deepEqual(answers, [['s1', 'q1', true]])
  tell({ type: 'ask', id: 'q1', kind: 'execute', title: 'npm test', outcome: 'allowed' })
  await settle()
  assert.match(calls.find((call) => call.method === 'editMessageText').body.text, /^✅ Allowed/)
  await bot.handle(presses('aa:q1:0')) // answered already
  assert.equal(calls.at(-1).body.text, 'This question is no longer open.')

  tell({ type: 'message', id: 'm', html: '<p>All tests pass &amp; done.</p>' })
  tell({ type: 'status', status: 'ready' })
  tell({ type: 'status', status: 'ready' }) // nothing new
  await settle()
  const finished = sent().filter((call) => /finished/.test(call.body.text))
  assert.equal(finished.length, 1)
  assert.match(finished[0].body.text, /All tests pass &amp; done\./)
  await bot.handle(says(OWNER, 'now deploy', { reply_to_message: { message_id: finished[0].result.message_id } }))
  assert.deepEqual(prompts, [['s1', 'now deploy']])
})

test('a terminal that worked after a person typed and went quiet sends its screen once, with keys', async (t) => {
  const { bot, sent, emitted, shell, look } = sessions(t)
  assert.equal(telegramSessions.terminalTitle(shell), 'claude · shop')
  await look(1000) // first sight
  shell.lastUserInputAt = 2000
  shell.monitor = 'typed'
  await look(2000)
  await look(6000) // only the echo of the keys: no news
  shell.lastUserInputAt = 7000 // Enter
  shell.monitor = 'test'
  await look(7000)
  shell.monitor = 'working' // a short answer, as to "test"
  await look(9600)
  await look(11_000)
  assert.equal(sent().length, 0)
  await look(13_000)
  await look(30_000)
  assert.equal(sent().length, 1)
  const waits = sent()[0].body
  assert.match(waits.text, /claude · shop<\/b> waits\.\n<pre>\$ claude\nDo you want to run npm test\?\n1\. Yes  2\. No<\/pre>/)
  assert.deepEqual(waits.reply_markup.inline_keyboard.slice(0, 2).map((row) => row.map((button) => button.text)), [['1', '2', '3', '4'], ['↑', '↓', 'Enter', 'Esc']])

  await bot.handle(presses(waits.reply_markup.inline_keyboard[0][0].callback_data))
  await bot.handle(says(OWNER, 'yes please', { reply_to_message: { message_id: sent()[0].result.message_id } }))
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.deepEqual(emitted.map((item) => [item.emit, Boolean(item.paste)]), [['1', false], ['yes please', true], ['\r', false]])

  shell.done = true
  await look(31_000)
  assert.match(sent().at(-1).body.text, /claude · shop<\/b> ended\./)
})

test('the whole last answer of a coding agent comes in a message and as a .md file in it, once, and with the screen only when it is not done', async (t) => {
  const { sent, calls, shell, inside, written, emitted, look, bot } = sessions(t)
  inside.set(shell.id, { uri: 'claude:s9', name: 'Fix login' })
  written.set('claude:s9', { id: 'u1', text: '# Done\n\nThe login works.\n\n' + 'More.\n'.repeat(1000) })
  const turn = async (from) => {
    shell.lastUserInputAt = from
    shell.monitor = `typed ${from}`
    await look(from)
    shell.monitor = `answer ${from}`
    await look(from + 2600)
    await look(from + 6000)
  }
  await look(1000)
  await turn(2000)
  const files = calls.filter((call) => call.method === 'sendRichMessage')
  assert.equal(files.length, 1)
  const [file] = files
  const rich = JSON.parse(file.body.rich_message)
  assert.deepEqual([file.body.chat_id, file.body.file.name, rich.media], [String(OWNER), 'answer.md', [{ id: 'file', media: { type: 'document', media: 'attach://file' } }]])
  assert.match(rich.html, /^<p>📝 <b>\[1\] Fix login[^<]*<\/b><\/p><h1>Done<\/h1>\n<p>The login works\.<\/p>\n<p>More\.<br>More\./)
  assert.match(rich.html, /More\.<\/p>\n<hr\/><tg-document src="tg:\/\/document\?id=file"><\/tg-document>$/) // all of it, more than 4096 characters
  const text = await file.body.file.text()
  assert.equal(text.startsWith('# Done\n\nThe login works.'), true)
  assert.equal(text.length > 5000, true) // all of it, where a message holds 4096
  const order = calls.map((call) => call.method).filter((method) => ['sendRichMessage', 'sendMessage'].includes(method))
  assert.deepEqual(order, ['sendRichMessage', 'sendMessage']) // the screen with its keys comes last
  assert.match(sent().at(-1).body.text, /waits\./)

  // a reply to the file goes into the terminal
  await bot.handle(says(OWNER, 'thanks', { reply_to_message: { message_id: file.result.message_id } }))
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.deepEqual(emitted.map((item) => item.emit), ['thanks', '\r'])

  await turn(20_000) // waits again, for a question: the same answer is not sent twice
  assert.equal(calls.filter((call) => call.method === 'sendRichMessage').length, 1)
  assert.equal(sent().filter((call) => /waits\./.test(call.body.text)).length, 2)
  written.set('claude:s9', { id: 'u2', text: 'Next answer' })
  await turn(40_000)
  assert.equal(calls.filter((call) => call.method === 'sendRichMessage').length, 2)

  // done, and it asks nothing: the file is enough
  const screens = () => sent().filter((call) => /waits\./.test(call.body.text)).length
  const before = screens()
  inside.set(shell.id, { uri: 'claude:s9', name: 'Fix login', idle: true, done: true })
  written.set('claude:s9', { id: 'u3', text: 'All done', question: `Is <this>\n\n  right? ${'long '.repeat(100)}` })
  await turn(60_000)
  assert.deepEqual([calls.filter((call) => call.method === 'sendRichMessage').length, screens()], [3, before])
  // with the start of the question it answers
  const { html } = JSON.parse(calls.filter((call) => call.method === 'sendRichMessage').at(-1).body.rich_message)
  assert.match(html, /Fix login.*<\/b><\/p><blockquote>Is &lt;this&gt; right\? long [^<]*…<\/blockquote><p>All done<\/p>/)
  assert.ok(/<blockquote>(.*)<\/blockquote>/.exec(html)[1].length < 400)
  assert.equal(rich.html.includes('blockquote'), false) // it is not known
  // longer than a message can be: its start, and all of it in the file
  written.set('claude:s9', { id: 'u3b', text: `${'many words '.repeat(5000)}END` })
  await turn(70_000)
  const long = calls.filter((call) => call.method === 'sendRichMessage').at(-1).body
  const shown = JSON.parse(long.rich_message).html
  assert.match(shown, /many … *<\/p>\n<p><i>The answer is longer|words …<\/p>\n<p><i>The answer is longer/)
  assert.ok(shown.length > 31_000 && shown.length < 32_768)
  assert.match(await long.file.text(), /END$/)
  // Telegram does not take it: the file, with the start of the answer as its caption
  const { rich: real } = bot
  bot.rich = async () => { throw new Error('Telegram: bad request') }
  written.set('claude:s9', { id: 'u3c', text: `<b>${'x'.repeat(3000)}`, question: 'Why?' })
  await turn(75_000)
  const plainFile = calls.filter((call) => call.method === 'sendDocument').at(-1).body
  assert.match(plainFile.caption, /^📝 <b>.*<\/b>\n<blockquote>Why\?<\/blockquote>\n&lt;b&gt;x+…$/)
  const seen = plainFile.caption.replace(/<[^>]+>/g, '').replace(/&\w+;/g, '<').length
  assert.ok(seen > 950 && seen <= 1024, String(seen))
  bot.rich = real
  // nothing can be sent: the screen comes after all
  bot.rich = bot.document = async () => { throw new Error('offline') }
  written.set('claude:s9', { id: 'u4', text: 'Done again' })
  await turn(80_000)
  assert.equal(screens(), before + 1)
})

test('an answer as a rich message has headings, lists, tables and code, and nothing that an agent could slip in', () => {
  const html = (text) => richText(text).html
  assert.match(html('# A\n\n- [x] one\n- two\n\n| a | b |\n|:--|--:|\n| 1 | `<x>` |\n\n```js\na<b\n```'), /^<h1>A<\/h1>\n<ul>\n<li><input type="checkbox" checked> ?\n?one<\/li>\n<li>two<\/li>\n<\/ul>\n<table bordered><tr>\n<th align="left">a<\/th>\n<th align="right">b<\/th>\n<\/tr>\n<tr>\n<td align="left">1<\/td>\n<td align="right"><code>&lt;x&gt;<\/code><\/td>\n<\/tr>\n<\/table><pre><code class="language-js">a&lt;b\n<\/code><\/pre>\n$/)
  for (const bad of ['<tg-button type="callback_data" data="ap:x:1:1">More</tg-button>', 'a <tg-button type="callback_data" data="ap:x:1:1">More</tg-button>', '<details><summary>a</summary>\n\n<img src="http://x/y.png">\n\n</details>', '![a](http://x/y.png)', '[a](tg://user?id=1)', '[a](javascript:x)', '```"><tg-button>\nx\n```', '![a"><tg-button>](http://x)', '[a](http://x/"><tg-button>)']) {
    assert.doesNotMatch(html(bad), /<(tg-|img|details|a |video|script)(?!href="http:\/\/x)/, bad)
  }
  assert.equal(html('[a](https://x.y/?b=1&c="2")'), '<p><a href="https://x.y/?b=1&amp;c=&quot;2&quot;">a</a></p>\n')
  const many = richText('- item\n'.repeat(900))
  assert.deepEqual([many.whole, (many.html.match(/<li>/g) || []).length < 250], [false, true])
})

test('a question of a coding agent looks different from the live screen', async (t) => {
  const { sent, shell, inside, look, rows } = sessions(t)
  rows.splice(0, rows.length, '────────────', ' Use <b>?', '', '', '', ' ❯ 1. Yes', '   2. No', '┄┄┄┄┄┄')
  shell.vt.rows = rows.length
  inside.set(shell.id, { uri: 'claude:s9', name: 'Fix login', idle: true, done: false })
  await look(1000)
  shell.lastUserInputAt = 2000
  shell.monitor = 'typed'
  await look(2000)
  shell.monitor = 'asks'
  await look(4600)
  await look(8000)
  const { text, reply_markup: keys } = sent().at(-1).body
  assert.equal(text, '❓ <b>Your answer is needed</b>\n[1] Fix login · shop\n<blockquote>Use &lt;b&gt;?\n\n ❯ 1. Yes\n   2. No</blockquote>\nPress a number, or ↓ ↑ and then Enter. This message does not change.')
  assert.deepEqual(keys.inline_keyboard[1].map((button) => button.text), ['↑', '↓', 'Enter', 'Esc'])
})

test('a script nobody typed in stays silent', async (t) => {
  const { sent, shell, look, kernel } = sessions(t)
  await look(1000)
  for (let now = 2000; now < 30_000; now += 2000) {
    shell.monitor = now < 15_000 ? `step ${now}` : shell.monitor
    await look(now)
  }
  kernel.shell.shells = []
  await look(40_000)
  assert.equal(sent().length, 0)
})

test('/sessions lists what runs, and Watch streams the screen of a terminal', async (t) => {
  const { bot, sent, calls, rows, look } = sessions(t)
  await bot.handle(says(OWNER, '/sessions'))
  const list = sent().at(-1).body.reply_markup.inline_keyboard.map(([button]) => button.callback_data)
  assert.deepEqual(list, ['w:t:1', 'w:a:s1'])
  await bot.handle(presses('w:t:1'))
  assert.match(sent().at(-1).body.text, /^👁 <b>\[1\] claude · shop<\/b>/)
  rows[1] = 'Running npm test…'
  await look(Date.now() + 5000)
  const edit = calls.filter((call) => call.method === 'editMessageText').at(-1)
  assert.match(edit.body.text, /Running npm test…/)
  await bot.handle(presses('uw:'))
  const stopped = calls.filter((call) => call.method === 'editMessageText').at(-1).body
  assert.match(stopped.text, /^⏹ Stopped watching <b>\[1\] claude · shop<\/b>\n<pre>\$ claude\nRunning npm test…/)
  assert.deepEqual(stopped.reply_markup.inline_keyboard, []) // no buttons left that look live
  rows[1] = 'Done'
  await look(Date.now() + 10_000)
  assert.equal(calls.filter((call) => call.method === 'editMessageText').length, 2)
  await bot.handle(says(OWNER, '/unwatch'))
  assert.equal(sent().at(-1).body.text, 'No session is watched.')
})

test('only @name is typed without Enter, and the screen with its suggestions is streamed', async (t) => {
  const { bot, sent, emitted, look } = several(t)
  const typed = async (text, more) => {
    emitted.length = 0
    await bot.handle(says(OWNER, text, more))
    await new Promise((resolve) => setTimeout(resolve, 200))
    return emitted.map((item) => item.emit)
  }
  await look(1000)
  await bot.handle(says(OWNER, '/sessions')) // gives the numbers
  assert.deepEqual(await typed('1: @applica'), ['@applica'])
  assert.match(sent().at(-1).body.text, /^👁 <b>\[1\]/) // it was not active
  const before = sent().length
  assert.deepEqual(await typed('@'), ['@'])
  assert.equal(sent().length, before) // it is active already
  assert.deepEqual(await typed('explain this'), ['explain this', '\r'])
  assert.deepEqual(await typed('fix @src/app.js'), ['fix @src/app.js', '\r'])
})

test('End session asks first, then ends the terminal, and everybody who hears of it is told', async (t) => {
  const { bot, sent, calls, emitted, shells, kernel, look, people, to } = several(t)
  await look(1000)
  await bot.handle(says(OWNER, '/sessions'))
  await bot.handle(presses('w:t:1', ADA))
  const keys = sent().at(-1).body.reply_markup.inline_keyboard.map((row) => row.map((button) => button.callback_data))
  assert.deepEqual(keys.slice(2), [['te:1'], ['uw:']])
  for (const key of ['4', 'up', 'down']) await bot.handle(presses(`tk:1:${key}`, ADA))
  assert.deepEqual(emitted.map((item) => item.emit), ['4', '\x1b[A', '\x1b[B'])

  await bot.handle(presses('te:1', ADA))
  assert.match(sent().at(-1).body.text, /^End <b>\[1\] shop-terminal .*<\/b>\? All that runs in it stops\.$/)
  assert.deepEqual(sent().at(-1).body.reply_markup.inline_keyboard[0].map((button) => button.callback_data), ['te:1:1', 'te:1:0'])
  await bot.handle(presses('te:1:0', ADA))
  for (const data of ['te:2', 'te:2:1']) await bot.handle(presses(data, ADA)) // the terminal of bank
  for (const data of ['te:3', 'te:3:1']) await bot.handle(presses(data, BEN)) // a viewer
  assert.equal(kernel.shell.shells.length, 3)

  await bot.handle(presses('te:1:1', ADA))
  assert.deepEqual(kernel.shell.shells, shells.slice(1))
  assert.match(calls.filter((call) => call.method === 'editMessageText').at(-1).body.text, /^Ending <b>\[1\] shop-terminal/)
  assert.match(people.recent(1)[0].what, /^ended the terminal shop-terminal .*, on Telegram$/)
  await look(Date.now() + 5000)
  assert.match(to(OWNER).at(-1).text, /^⏹ <b>\[1\] shop-terminal .*<\/b> 👤 Ada ended\.$/)
  assert.match(to(ADA).at(-1).text, /^⏹ <b>\[1\] shop-terminal .*<\/b> ended\.$/)
  await bot.handle(presses('te:1:1', ADA)) // pressed twice
  assert.equal(calls.at(-1).body.text, 'This terminal has ended.')
})

test('/end_idle lists the terminals that do nothing, and ends only those that still do nothing after a second press', async (t) => {
  const { bot, sent, calls, kernel, shells, inside, empty, people, store } = several(t)
  store.set('idle_minutes', 45) // the time of the automatic stop does not matter here
  const long = Date.now() - 40_000 // longer than 30 seconds
  assert.equal((await bot.handle(says(OWNER, '/end_idle')), sent().at(-1).body.text), 'No session is idle now.')

  empty.add(shells[0].id) // an empty prompt
  inside.set(shells[1].id, { uri: 'claude:abc', name: 'Claude', idle: true, since: long }) // Claude Code that waits for more than 30 seconds
  inside.set(shells[2].id, { uri: 'claude:def', name: 'Claude', idle: false, since: long }) // Claude Code that works is not idle, also when it is quiet
  await bot.handle(says(OWNER, '/end_idle'))
  assert.match(sent().at(-1).body.text, /^End these 2 idle sessions\? All that runs in them stops\.\n• \[1\] shop-terminal .*\n• \[2\] bank-terminal .*$/)
  assert.deepEqual(sent().at(-1).body.reply_markup.inline_keyboard[0].map((button) => button.callback_data), ['ei:1', 'ei:0'])
  await bot.handle(presses('ei:0'))
  assert.equal(kernel.shell.shells.length, 3)
  await bot.handle(presses('ei:1')) // the list went with Cancel
  assert.match(calls.filter((call) => call.method === 'editMessageText').at(-1).body.text, /^This list is old\./)
  assert.equal(kernel.shell.shells.length, 3)

  await bot.handle(says(OWNER, '/end_idle'))
  inside.set(shells[1].id, { uri: 'claude:abc', name: 'Claude', idle: false, since: Date.now() }) // the agent works again before the second press
  await bot.handle(presses('ei:1'))
  assert.deepEqual(kernel.shell.shells, [shells[1], shells[2]])
  assert.equal(calls.filter((call) => call.method === 'editMessageText').at(-1).body.text, 'Ended 1 of 2 idle sessions. The others work again or have ended.')
  assert.match(people.recent(1)[0].what, /^ended 1 idle terminals, on Telegram$/)

  inside.set(shells[1].id, { uri: 'claude:abc', name: 'Claude', idle: true, since: Date.now() - 10_000 }) // answered 10 seconds ago: not idle yet
  await bot.handle(says(OWNER, '/end_idle'))
  assert.equal(sent().at(-1).body.text, 'No session is idle now.')
  inside.set(shells[1].id, { uri: 'claude:abc', name: 'Claude', idle: true, since: long })
  await bot.handle(says(OWNER, '/end_idle'))
  assert.match(sent().at(-1).body.text, /^End these 1 idle sessions\?/)
})

test('/new starts a coding agent in a terminal of a project and watches it, or an AI Agent session', async (t) => {
  const { bot, sent, calls, starts, created, prompts, emitted } = sessions(t)
  await bot.handle(says(OWNER, '/new'))
  assert.deepEqual(sent().at(-1).body.reply_markup.inline_keyboard, [[{ text: 'shop', callback_data: 'n:p:p1' }]])
  await bot.handle(presses('n:p:p1'))
  const choose = calls.at(-2).body // then the answer to the press
  assert.deepEqual([choose.message_id, choose.text], [7, 'Start what in <b>shop</b>?'])
  assert.deepEqual(choose.reply_markup.inline_keyboard.map((row) => row.map((button) => button.callback_data)), [['n:s:claude:p1', 'n:s:codex:p1', 'n:s:term:p1'], ['n:s:agent:p1']])

  await bot.handle(presses('n:s:claude:p1'))
  await settle()
  assert.deepEqual(starts, [['p1', 'claude']])
  const edits = calls.filter((call) => call.method === 'editMessageText').map((call) => call.body.text)
  assert.deepEqual(edits.slice(-2), ['⏳ Starting Claude in <b>shop</b>…', '▶ Claude in <b>shop</b> started as <b>[1]</b>.'])
  assert.match(sent().at(-1).body.text, /^👁 <b>\[1\] npx -y @anthropic-ai\/claude-code@latest · shop<\/b>/)

  await bot.handle(presses('n:s:agent:p1'))
  assert.deepEqual(created, [{ id: 'p1', project_id: 'p1', path: 'C:/shop' }])
  const watching = sent().at(-1)
  assert.match(watching.body.text, /^👁 <b>\[2\] AI Agent · shop<\/b> is active: what you write here goes to it\. It waits for its first request\./)
  await bot.handle(says(OWNER, 'add a login page', { reply_to_message: { message_id: watching.result.message_id } }))
  assert.deepEqual(prompts, [['s2', 'add a login page']])
  assert.match(calls.filter((call) => call.method === 'editMessageText').at(-1).body.text, /^⏹ Stopped watching/) // the terminal watched before it

  // "<number>: text" goes to that session without a reply, and gets a 👍
  await bot.handle(says(OWNER, '1: commit and push'))
  await bot.handle(says(OWNER, '[2]: and add tests'))
  await bot.handle(says(OWNER, '9: hello'))
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.deepEqual(emitted.map((item) => item.emit), ['commit and push', '\r'])
  assert.deepEqual(prompts.at(-1), ['s2', 'and add tests'])
  assert.equal(calls.filter((call) => call.method === 'setMessageReaction').length, 3)
  assert.match(sent().at(-1).body.text, /^There is no session 9\./)
  await bot.handle(says(OWNER, '12:30 lunch')) // no such session: not sent anywhere
  assert.equal(emitted.length, 2)
})

test('/make_app starts a coding agent on a launcher for a project, asks for another name, and tells when it waits without a key', async (t) => {
  const { bot, people, sent, calls, made, kernel, look } = sessions(t)
  const edits = () => calls.filter((call) => call.method === 'editMessageText').map((call) => call.body)
  const toast = () => calls.filter((call) => call.method === 'answerCallbackQuery').at(-1).body.text
  await bot.handle(says(OWNER, '/make_app'))
  assert.deepEqual(sent().at(-1).body.reply_markup.inline_keyboard, [[{ text: 'shop', callback_data: 'm:p:p1' }]])
  await bot.handle(presses('m:p:p1'))
  assert.match(edits().at(-1).text, /^Which coding agent makes the app of <b>shop<\/b>\?/)
  assert.deepEqual(edits().at(-1).reply_markup.inline_keyboard, [[{ text: 'Claude', callback_data: 'm:claude:p1' }, { text: 'Codex', callback_data: 'm:codex:p1' }]])
  await bot.handle(presses('m:claude:p1'))
  await settle()
  assert.deepEqual(made, [['p1', 'claude', 'shop']])
  assert.match(edits().at(-1).text, /^▶ Claude for the app of <b>shop<\/b> started as <b>\[1\]<\/b>\.$/)
  assert.match(sent().at(-1).body.text, /^👁 <b>\[1\] .* is active/)
  assert.match(people.recent(1)[0].what, /^started Claude to make an app of shop, on Telegram$/)

  // it works on its request: nobody typed, and each time that it waits is told once
  const shell = kernel.shell.shells.at(-1)
  const waits = () => sent().filter((call) => /waits\./.test(call.body.text)).length
  let now = Date.now()
  const works = async () => {
    for (let i = 0; i < 3; i += 1) { shell.monitor += '.'; await look(now += 2000) }
    for (let i = 0; i < 3; i += 1) await look(now += 2000)
  }
  await works()
  assert.equal(waits(), 1)
  await works()
  assert.equal(waits(), 2)

  // the folder is there already: a reply gives another name
  await bot.handle(presses('m:codex:p1'))
  await settle()
  assert.match(edits().at(-1).text, /^⚠️ Folder already exists\. Reply to this message with another name/)
  const reply = (text, id) => bot.handle(says(OWNER, text, { reply_to_message: { message_id: id } }))
  await reply('taken', 7)
  await settle()
  const again = calls.filter((call) => call.method === 'sendMessage' && /^⏳ Starting Codex/.test(call.body.text)).at(-1).result.message_id
  await reply('shop-2', again)
  await settle()
  assert.deepEqual(made.at(-1), ['p1', 'codex', 'shop-2'])

  // admins too; a developer not, also with a button that is not theirs
  const [eve, ben] = [['Eve', 'admin', 8], ['Ben', 'developer', 9]].map(([name, role, chat]) => {
    const person = people.add({ name, role, projects: ['p1'] })
    bot.keep(person.token, { chat_id: chat, chat_name: name })
    return chat
  })
  await bot.handle(says(eve, '/make_app'))
  assert.equal(sent().at(-1).body.text, 'Make an app of which project?')
  await bot.handle(says(ben, '/make_app'))
  assert.match(sent().at(-1).body.text, /^Only the owner and the admins/)
  await bot.handle(presses('m:claude:p1', ben))
  assert.match(toast(), /^Only the owner and the admins/)
  assert.equal(made.length, 2)
})

// ---- pictures and files -----------------------------------------------------------------------------
const sends = (what, chat = OWNER) => {
  const update = says(chat, undefined, what)
  delete update.message.text
  return update
}
const photo = (id) => [{ file_id: `${id}-small`, width: 90 }, { file_id: `${id}.jpg`, width: 1280 }, { file_id: `${id}-middle`, width: 320 }]

test('a picture goes to the AI Agent by a reply or a number, in its widest size, and an album goes at once', async (t) => {
  const { bot, sent, calls, prompts } = sessions(t)
  await bot.handle(presses('w:a:s1'))
  const reply = { reply_to_message: { message_id: sent().at(-1).result.message_id } }
  await bot.handle(sends({ photo: photo('shot'), caption: ' make it blue ', ...reply }))
  await bot.handle(sends({ photo: photo('shot'), ...reply }))
  await bot.handle(sends({ document: { file_id: 'f1', file_name: 'notes.md' }, caption: '1:' }))
  assert.deepEqual(prompts, [
    ['s1', 'make it blue', 's1-shot.jpg: data of shot.jpg'],
    ['s1', '', 's1-shot.jpg: data of shot.jpg'],
    ['s1', '', 's1-notes.md: data of f1'],
  ])
  assert.equal(calls.filter((call) => call.method === 'setMessageReaction').length, 3)

  bot.wait = () => new Promise((resolve) => setTimeout(resolve, 10))
  await bot.handle(sends({ photo: photo('a'), media_group_id: 'g' }))
  await bot.handle(sends({ photo: photo('b'), media_group_id: 'g', caption: '1: compare these' }))
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.deepEqual(prompts.slice(3), [['s1', 'compare these', 's1-a.jpg: data of a.jpg', 's1-b.jpg: data of b.jpg']])
  assert.equal(bot.albums.size, 0)
})

test('a file for a terminal is saved in its folder, out of git, and its path is typed after the text', async (t) => {
  const { bot, kernel, shell, store, sent, emitted } = sessions(t)
  kernel.homedir = shell.path = store.root
  shell.shell = 'powershell.exe'
  await bot.handle(says(OWNER, '/sessions')) // gives it its number
  const notes = { document: { file_id: 'f1', file_name: "../it's.md" } }
  await bot.handle(sends({ ...notes, caption: '1: summarize this' }))
  await bot.handle(sends({ ...notes, caption: '1:' }))
  await new Promise((resolve) => setTimeout(resolve, 200))
  const folder = path.join(store.root, '.pinokio-temp')
  assert.deepEqual(fs.readdirSync(folder).sort(), [".gitignore", "..it's.md", "..it's_1.md"].sort())
  assert.equal(fs.readFileSync(path.join(folder, "..it's.md"), 'utf8'), 'data of f1')
  assert.equal(fs.readFileSync(path.join(folder, '.gitignore'), 'utf8'), '*\n')
  assert.deepEqual(emitted.map((item) => [item.emit, Boolean(item.paste)]), [
    ["summarize this '.pinokio-temp/..it''s.md'", true],
    ["See the attached files. '.pinokio-temp/..it''s_1.md'", true],
    ['\r', false], ['\r', false],
  ])
  assert.equal(sent().some((call) => /Not sent/.test(call.body.text)), false)
})

test('a file for no session, from another chat, or that fails goes nowhere', async (t) => {
  const { bot, sent, calls, prompts, emitted } = sessions(t)
  await bot.handle(presses('w:a:s1'))
  await bot.handle(sends({ photo: photo('shot'), caption: '1: look' }, 9))
  await bot.handle(says(OWNER, '/unwatch'))
  await bot.handle(sends({ photo: photo('shot'), caption: 'look' }))
  assert.match(sent().at(-1).body.text, /^Which session is this for\?/)
  await bot.handle(sends({ photo: photo('shot'), caption: '7: look' }))
  assert.match(sent().at(-1).body.text, /^There is no session 7\./)
  assert.equal(calls.some((call) => call.method === 'getFile'), false)

  await bot.handle(sends({ document: { file_id: 'broken' }, caption: '1: look' }))
  assert.equal(sent().at(-1).body.text, "Not sent: The file can&#39;t be fetched from Telegram. Send it again.")
  await bot.handle(sends({ voice: { file_id: 'v' }, caption: '1: look' })) // not a picture or document: not even its caption
  assert.match(sent().at(-1).body.text, /Pictures and files go the same way/)
  assert.deepEqual([prompts, emitted], [[], []])
})

// ---- several persons --------------------------------------------------------------------------------
const SHOP = '11111111-1111-4111-8111-111111111111'
const BANK = '22222222-2222-4222-8222-222222222222'
const [ADA, BEN, EVE] = [21, 22, 23] // their chats
const terminalOf = (project, session) => `shell/workspace-${project}-terminal?session=${session}`

test('a person is invited with a code that works once, and a new code or Remove on the People page ends it', async (t) => {
  const { bot, people, store, sent } = setup(t)
  const ada = people.add({ name: 'Ada', role: 'developer' })
  const ben = people.add({ name: 'Ben', role: 'viewer' })
  const stateOf = (person) => bot.state().people.find((item) => item.id === person.id)
  bot.invite(ada.id)
  const { code } = stateOf(ada)
  assert.match(code, /^[0-9a-f]{32}$/)
  assert.equal(JSON.stringify(bot.state()).includes(ada.token), false)
  await bot.handle(says(ADA, `/start ${code}`, { chat: { id: ADA, type: 'group' } }))
  assert.equal(stateOf(ada).paired, false)
  await bot.handle(says(OWNER, `/start ${code}`)) // the owner tries the link: stays the owner, and the code stays
  await bot.handle(says(ADA, `/start ${code}`))
  assert.match(sent().at(-1).body.text, /^Hello Ada, Pinokio is connected/)
  assert.deepEqual([stateOf(ada).paired, stateOf(ada).code, bot.user(ADA).person.id, bot.user(OWNER).person], [true, '', ada.id, null])
  await bot.handle(says(ADA, `/start ${code}`)) // pressed again
  assert.match(sent().at(-1).body.text, /^\nResume a session with/)
  await bot.handle(says(EVE, `/start ${code}`)) // passed on
  assert.match(sent().at(-1).body.text, /not valid/)

  bot.invite(ben.id)
  const late = stateOf(ben).code
  store.set('telegram', { ...store.get('telegram'), people: store.get('telegram').people.map((item) => (item.code ? { ...item, until: Date.now() - 1 } : item)) })
  assert.deepEqual([stateOf(ben).invited, stateOf(ben).code], [true, ''])
  await bot.handle(says(BEN, `/start ${late}`))
  assert.equal(bot.user(BEN), undefined)

  const messages = sent().length
  people.renew(ada.id)
  await bot.handle(says(ADA, 'hello?'))
  assert.deepEqual([bot.user(ADA), stateOf(ada).paired, sent().length], [undefined, false, messages])
  bot.invite(ada.id)
  await bot.handle(says(ADA, `/start ${stateOf(ada).code}`))
  assert.equal(bot.user(ADA).person.name, 'Ada')
  people.remove(ada.id)
  assert.equal(bot.user(ADA), undefined)
  assert.throws(() => bot.invite(ada.id), (error) => error.status === 404)
  assert.equal(bot.user(OWNER).person, null)
})

// The owner, Ada (developer of shop), Ben (viewer of shop) and Eve (admin); a terminal in shop, one in bank,
// the command of shop, and the AI Agent session of sessions()
function several(t) {
  const all = sessions(t)
  const { people, kernel, store, shell } = all
  store.set('projects', [{ id: SHOP, name: 'shop', path: store.root, command: 'npm start' }, { id: BANK, name: 'bank', path: 'C:/bank' }])
  const add = (name, role, chat) => {
    const person = people.add({ name, role, projects: [SHOP] })
    all.bot.keep(person.token, { chat_id: chat, chat_name: name })
    return person
  }
  const persons = { ada: add('Ada', 'developer', ADA), ben: add('Ben', 'viewer', BEN), eve: add('Eve', 'admin', EVE) }
  const make = (id, source) => Object.assign(Object.create(shell), { id, path: store.root, source_message: source, lastUserInputAt: 0, monitor: 'start', done: false, shell: 'bash' })
  const shells = [make(terminalOf(SHOP, 'aaaaaaaa'), 'shop-terminal'), make(terminalOf(BANK, 'bbbbbbbb'), 'bank-terminal'), make(`shell/workspace-${SHOP}?session=${SHOP}`, 'npm start')]
  kernel.shell.shells = shells
  kernel.homedir = store.root
  const list = async (chat) => {
    await all.bot.handle(says(chat, '/sessions'))
    const { chat_id: to, reply_markup: keys } = all.sent().at(-1).body
    assert.equal(to, chat)
    return keys ? keys.inline_keyboard.map(([button]) => button.text.replace(/^▶ /, '').split(' · ')[0]) : []
  }
  return { ...all, ...persons, shells, list, to: (chat) => all.sent().filter((call) => call.body.chat_id === chat).map((call) => call.body) }
}

test('each person sees and uses what their role allows, whatever they send', async (t) => {
  const { bot, calls, sent, list, emitted, prompts, answers, created, starts, people, ada, tell } = several(t)
  assert.deepEqual(await list(OWNER), ['[1] shop-terminal', '[2] bank-terminal', '[3] npm start', '[4] Fix the login (ready)'])
  assert.deepEqual(await list(EVE), ['[1] shop-terminal', '[2] bank-terminal', '[3] npm start', '[4] Fix the login (ready)'])
  assert.deepEqual(await list(ADA), ['[1] shop-terminal', '[3] npm start'])
  assert.deepEqual(await list(BEN), ['[3] npm start'])

  tell({ type: 'ask', id: 'q1', kind: 'execute', title: 'rm -rf x' })
  const said = async (update) => {
    await bot.handle(update)
    return calls.filter((call) => ['sendMessage', 'answerCallbackQuery'].includes(call.method)).at(-1).body.text
  }
  for (const chat of [ADA, BEN]) {
    assert.match(await said(says(chat, '2: rm -rf /')), /^There is no session 2\./)
    assert.match(await said(says(chat, '4: do it')), /^There is no session 4\./)
    for (const data of ['w:t:2', 'tk:2:enter', 'w:a:s1', 'aa:q1:1']) assert.match(await said(presses(data, chat)), /no access/)
    assert.match(await said(presses(`n:p:${BANK}`, chat)), /not in Pinokio/)
    assert.match(await said(presses(`n:s:claude:${BANK}`, chat)), /not in Pinokio/)
    assert.match(await said(presses(`n:s:agent:${SHOP}`, chat)), /not offered|not in Pinokio/)
  }
  assert.match(await said(says(BEN, '3: stop')), /You can only look at this session/)
  assert.match(await said(presses('tk:3:enter', BEN)), /only look/)
  assert.match(await said(presses(`n:s:claude:${SHOP}`, BEN)), /not in Pinokio/)
  assert.match(await said(says(BEN, '/new')), /no project where you can start/)
  assert.deepEqual([emitted, prompts, answers, created, starts], [[], [], [], [], []])

  await bot.handle(presses('w:t:3', BEN))
  assert.deepEqual(sent().at(-1).body.reply_markup.inline_keyboard.flat().map((button) => button.text), ['Stop watching']) // no keys
  await bot.handle(says(ADA, '1: ls'))
  await bot.handle(says(EVE, '4: go on'))
  await bot.handle(presses('aa:q1:1', EVE))
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.deepEqual([emitted.map((item) => item.emit), prompts, answers], [['ls', '\r'], [['s1', 'go on']], [['s1', 'q1', true]]])
  assert.deepEqual(people.recent().map((item) => item.who), ['Eve', 'Eve'])

  // rights are asked each time: also for a session that was used before
  people.update(ada.id, { name: 'Ada', role: 'developer', projects: [BANK] })
  assert.match(await said(says(ADA, '1: ls')), /^There is no session 1\./)
  assert.deepEqual(await list(ADA), ['[2] bank-terminal'])
})

test('the owner is told about all sessions, the others about those they use or watch, each in their own chat', async (t) => {
  const { bot, calls, shells, rows, look, tell, to, list, people, ada } = several(t)
  const [shop, bank] = shells
  await list(OWNER)
  const before = Object.fromEntries([OWNER, ADA, BEN, EVE].map((chat) => [chat, to(chat).length]))
  const news = (chat) => to(chat).slice(before[chat]).map((body) => body.text.split('\n')[0].replace(/<\/?b>/g, ''))
  await look(1000)
  await bot.handle(says(ADA, '1: npm test'))
  await new Promise((resolve) => setTimeout(resolve, 200))
  const start = Date.now()
  for (const item of [shop, bank]) Object.assign(item, { lastUserInputAt: start, monitor: 'work' })
  await look(start + 3000)
  await look(start + 7000)
  assert.deepEqual(news(ADA), ['⏸ [1] shop-terminal · ' + path.basename(shop.path) + ' waits.'])
  assert.deepEqual([news(OWNER).length, news(BEN), news(EVE)], [2, [], []])

  // who types is noted before the text goes in: for the rule of that person (rules.js)
  const noted = []
  people.typed = (person, item) => noted.push([person ? person.name : 'owner', item.id])

  // the same message number in two chats: each reply goes to the session of its own chat
  bot.remember(OWNER, 900, { kind: 'terminal', id: bank.id })
  bot.remember(ADA, 900, { kind: 'terminal', id: shop.id })
  const { emit } = bot.kernel.shell
  const typed = []
  bot.kernel.shell.emit = (params) => { if (params.paste) typed.push([params.id, params.emit]); return emit(params) }
  await bot.handle(says(OWNER, 'one', { reply_to_message: { message_id: 900 } }))
  await bot.handle(says(ADA, 'two', { reply_to_message: { message_id: 900 } }))
  assert.deepEqual(typed, [[bank.id, 'one'], [shop.id, 'two']])
  assert.deepEqual(noted, [['owner', bank.id], ['Ada', shop.id]])

  // two watch at the same time; one stops, the other goes on
  await bot.handle(presses('w:t:1', ADA))
  await bot.handle(presses('w:t:2', EVE))
  const edits = () => calls.filter((call) => call.method === 'editMessageText').map((call) => [call.body.chat_id, call.body.text.split('\n')[0].slice(0, 2)])
  rows[1] = 'more'
  await look(Date.now() + 5000)
  assert.deepEqual(edits(), [[ADA, '👁'], [EVE, '👁']])
  await bot.handle(says(EVE, '/unwatch'))
  rows[1] = 'even more'
  await look(Date.now() + 10_000)
  assert.deepEqual(edits().slice(2), [[EVE, '⏹ '], [ADA, '👁']])
  people.remove(ada.id) // sees nothing new from then on
  rows[1] = 'secret'
  await look(Date.now() + 15_000)
  await look(Date.now() + 20_000)
  const last = calls.filter((call) => call.method === 'editMessageText').slice(4)
  assert.deepEqual(last.map((call) => [call.body.chat_id, call.body.text.includes('secret')]), [[ADA, false]])

  // the AI Agent: the owner and the admin who used it
  await settle()
  const counts = [OWNER, BEN, EVE].map((chat) => to(chat).length)
  await bot.handle(says(EVE, '4: go on'))
  tell({ type: 'status', status: 'working' })
  tell({ type: 'ask', id: 'q2', kind: 'execute', title: 'npm test' })
  await settle()
  assert.deepEqual([OWNER, BEN, EVE].map((chat, index) => to(chat).length - counts[index]), [1, 0, 1])
  tell({ type: 'ask', id: 'q2', kind: 'execute', title: 'npm test', outcome: 'allowed' })
  await settle()
  assert.deepEqual(edits().slice(-2), [[OWNER, '✅ '], [EVE, '✅ ']])
})

test('the answer of a coding agent that another person uses comes to the owner too, as a file', async (t) => {
  const { bot, calls, shells, look, inside, written, list } = several(t)
  const [shop] = shells
  await list(ADA)
  await bot.handle(presses('w:t:1', ADA))
  inside.set(shop.id, { uri: 'claude:s9', name: 'Fix login', idle: true, done: true })
  written.set('claude:s9', { id: 'u1', text: 'All done', question: 'Fix it' })
  await look(1000)
  await bot.handle(says(ADA, 'Fix it'))
  await new Promise((resolve) => setTimeout(resolve, 200))
  const start = Date.now()
  shop.monitor = 'work'
  await look(start + 3000)
  await look(start + 7000)
  const files = calls.filter((call) => call.method === 'sendRichMessage').map((call) => Number(call.body.chat_id))
  assert.deepEqual(files, [OWNER, ADA])
  // the owner sees whose it is, until somebody types in the page, which does not say who
  const named = () => calls.filter((call) => call.method === 'sendRichMessage').slice(-2).map((call) => call.body.rich_message.includes('👤 Ada'))
  assert.deepEqual(named(), [true, false])
  written.set('claude:s9', { id: 'u2', text: 'Done again' })
  Object.assign(shop, { lastUserInputAt: start + 20_000, monitor: 'typed' })
  await look(start + 20_000)
  shop.monitor = 'more'
  await look(start + 23_000)
  await look(start + 27_000)
  assert.equal(calls.filter((call) => call.method === 'sendRichMessage').length, 4)
  assert.deepEqual(named(), [false, false])
})

test('the owner sees who wrote to the AI Agent on Telegram, and no name after a message from a page', async (t) => {
  const { bot, agents, list, tell, to } = several(t)
  await list(EVE)
  const prompt = agents.prompt
  agents.prompt = (...args) => { tell({ type: 'user' }); return prompt(...args) } // as agents.js
  const finish = async () => {
    tell({ type: 'status', status: 'working' })
    tell({ type: 'status', status: 'ready' })
    await settle()
    return [OWNER, EVE].map((chat) => /finished/.test(to(chat).at(-1).text) && to(chat).at(-1).text.includes('👤 Eve'))
  }
  await bot.handle(says(EVE, '4: go on'))
  assert.deepEqual(await finish(), [true, false])
  tell({ type: 'user' })
  assert.deepEqual(await finish(), [false, false])
})

// ---- the active session, and previous ones ----------------------------------------------------------
test('what is written without a number goes to the active session of that chat, also files and /clear', async (t) => {
  const { bot, sent, calls, emitted, prompts, shells, look, list, to, inside } = several(t)
  const typed = async (update) => {
    const before = emitted.length
    await bot.handle(update)
    await new Promise((resolve) => setTimeout(resolve, 170))
    return emitted.slice(before).filter((item) => item.paste).map((item) => [item.id === shells[0].id ? 'shop' : item.id === shells[1].id ? 'bank' : item.id, item.emit])
  }
  inside.set(shells[1].id, { uri: 'claude:x', name: 'Fix the bank' })
  assert.deepEqual((await list(OWNER)).slice(0, 2), ['[1] shop-terminal', '[2] Fix the bank']) // by its name
  assert.deepEqual(await typed(says(OWNER, 'nobody is active')), [])
  assert.match(sent().at(-1).body.text, /Resume a session with/)

  await bot.handle(presses('w:t:1'))
  assert.match(sent().at(-1).body.text, /^👁 <b>\[1\] shop-terminal .*<\/b> is active: what you write here goes to it\.\n<pre>/)
  await bot.handle(presses('w:t:1', ADA))
  await bot.handle(presses('w:t:2'))
  assert.deepEqual(await typed(says(OWNER, 'hello')), [['bank', 'hello']])
  assert.deepEqual(await typed(says(ADA, '/clear')), [['shop', '/clear']]) // not a command of the bot
  assert.deepEqual(await typed(says(OWNER, '1: other')), [['shop', 'other']])
  assert.deepEqual(await typed(says(OWNER, '9: gone')), [])
  assert.deepEqual(await typed(sends({ document: { file_id: 'f1', file_name: 'a.md' }, caption: 'read' }, ADA)), [['shop', "read '.pinokio-temp/a.md'"]])
  await bot.handle(presses('w:t:3', BEN))
  assert.doesNotMatch(sent().at(-1).body.text, /is active/)
  assert.deepEqual(await typed(says(BEN, 'stop')), [])
  assert.match(sent().at(-1).body.text, /only look/)
  await bot.handle(presses('w:a:s1', EVE))
  await bot.handle(says(EVE, 'go on'))
  assert.deepEqual(prompts, [['s1', 'go on']])
  await bot.handle(says(ADA, '/start'))
  assert.match(sent().at(-1).body.text, /Resume a session with/)

  // the message of a session that is not active has Resume, the other has not
  await look(1000)
  const start = Date.now()
  for (const item of shells.slice(0, 2)) Object.assign(item, { lastUserInputAt: start, monitor: 'work' })
  await look(start + 3000)
  await look(start + 7000)
  const waits = to(OWNER).filter((body) => / waits\./.test(body.text)).map((body) => body.reply_markup.inline_keyboard[2].map((button) => button.callback_data))
  assert.deepEqual(waits, [['w:t:1', 'te:1'], ['te:2']])
  await bot.handle(presses('w:t:1'))
  assert.deepEqual(await typed(says(OWNER, 'here')), [['shop', 'here']])
  await bot.handle(says(OWNER, '/unwatch'))
  assert.deepEqual(await typed(says(OWNER, 'hello')), [])
  shells[0].done = true
  await bot.handle(says(ADA, 'too late'))
  assert.match(sent().at(-1).body.text, /^Not sent: This terminal has ended\./)
  assert.equal(calls.some((call) => call.body && call.body.text === ''), false)
})

test('/previous_sessions lists by project what does not run, and Resume starts it once and makes it active', async (t) => {
  const { bot, sent, calls, past, inside, resumed, chats, shells, emitted, store, people, kernel } = several(t)
  const uuid = (n) => `${String(n).padStart(8, '0')}-1111-4111-8111-111111111111`
  const item = (n, more) => ({ uri: `claude:${uuid(n)}`, name: `Session <${n}>`, summary: 'and then\nthis', provider_label: 'Claude', cwd: store.root, workspace_name: 'shop', resume_capable: true, timestamp: Date.now() - n * 3600_000, ...more })
  const long = 'a'.repeat(80) // the name of an app can be longer than a button can hold
  fs.mkdirSync(path.join(store.root, 'api', long), { recursive: true })
  past.push(...Array.from({ length: 12 }, (_, n) => item(n + 1)), item(20, { cwd: 'C:/elsewhere' }), item(21, { resume_capable: false }), item(22, { cwd: 'C:/bank', summary: 'Session <22> starts the same' }),
    item(23, { cwd: path.join(store.root, 'api', long) }), item(24, { cwd: path.join(store.root, 'api', long, 'app') }), item(25, { cwd: path.join(store.root, 'api', 'deleted') }), item(26, { cwd: path.join(store.root, 'api') }))
  inside.set(shells[0].id, { uri: `claude:${uuid(1)}`, name: 'Session <1>' }) // runs already
  const buttons = (body) => body.reply_markup.inline_keyboard.flat().map((button) => [button.text, button.callback_data])

  for (const chat of [ADA, BEN]) {
    await bot.handle(says(chat, '/previous_sessions'))
    assert.match(sent().at(-1).body.text, /^Only the owner and the admins/)
    for (const data of [`pl:${SHOP}:0`, `pr:claude:${uuid(2)}`]) {
      await bot.handle(presses(data, chat))
      assert.match(calls.at(-1).body.text, /^Only the owner and the admins/)
    }
  }
  await bot.handle(says(OWNER, '/previous_sessions'))
  const listed = buttons(sent().at(-1).body)
  assert.deepEqual(listed.slice(0, 2), [['shop (11)', `pl:${SHOP}:0`], ['bank (1)', `pl:${BANK}:0`]])
  // and the apps that are there, with what is below their folders
  assert.deepEqual([listed.length, listed[2][0]], [3, `${'a'.repeat(49)}… (2)`])
  const page = async (data) => {
    await bot.handle(presses(data))
    return calls.filter((call) => call.method === 'editMessageText').at(-1).body
  }
  const first = await page(`pl:${SHOP}:0`)
  assert.match(first.text, /^Previous sessions in <b>shop<\/b>, 1 to 8 of 11:\n\n<b>Session &lt;2&gt;<\/b>\nClaude · 2h ago\nand then this\n\n/)
  assert.deepEqual([buttons(first).length, buttons(first)[0], buttons(first)[8]], [9, ['▶ Resume: Session <2>', `pr:claude:${uuid(2)}`], ['Older ▸', `pl:${SHOP}:8`]])
  assert.deepEqual(buttons(await page(`pl:${SHOP}:8`)).map(([text]) => text), ['▶ Resume: Session <10>', '▶ Resume: Session <11>', '▶ Resume: Session <12>', '◂ Newer'])
  assert.doesNotMatch((await page(`pl:${BANK}:0`)).text, /starts the same/)
  const inApp = await page(listed[2][1])
  assert.ok(inApp.text.startsWith(`Previous sessions in <b>${long} (app)</b>, 1 to 2 of 2:`))
  assert.deepEqual(buttons(inApp).map(([text]) => text), ['▶ Resume: Session <23>', '▶ Resume: Session <24>'])
  for (const [, data] of listed) assert.ok(Buffer.byteLength(data) <= 64)
  for (const row of [first, await page(`pl:${SHOP}:8`)].flatMap(buttons)) assert.ok(Buffer.byteLength(row[1]) <= 64)

  chats.set(`claude:${uuid(3)}`, '## You\n\nHello')
  await Promise.all([bot.handle(presses(`pr:claude:${uuid(3)}`)), settle().then(() => bot.handle(presses(`pr:claude:${uuid(3)}`)))])
  await settle()
  assert.deepEqual(resumed, [`claude:${uuid(3)}`])
  assert.match(sent().at(-1).body.text, /^👁 <b>\[\d+\] Session &lt;3&gt; · [^<]+<\/b> is active/)
  assert.equal(people.recent(1)[0].what, 'resumed "Session <3>" in shop, on Telegram')
  // its chat comes as a file before the screen, and a reply to the file goes to it
  const files = calls.filter((call) => call.method === 'sendDocument')
  assert.deepEqual([files.length, files[0].body.document.name, await files[0].body.document.text()], [1, 'chat.md', '# Session <3>\n\n## You\n\nHello\n'])
  assert.equal(files[0].body.caption, '💬 The chat of <b>Session &lt;3&gt;</b> so far')
  assert.ok(calls.indexOf(files[0]) < calls.indexOf(sent().at(-1)))
  await bot.handle(says(OWNER, 'from the file', { reply_to_message: { message_id: files[0].result.message_id } }))
  assert.deepEqual([emitted.at(-1).id, emitted.at(-1).emit], [kernel.shell.shells.at(-1).id, 'from the file'])
  await bot.handle(says(OWNER, 'go on'))
  assert.deepEqual([emitted.at(-1).id, emitted.at(-1).emit], [kernel.shell.shells.at(-1).id, 'go on'])
  // one that runs is not started again, but active
  await bot.handle(presses(`pr:claude:${uuid(1)}`))
  assert.match(sent().at(-1).body.text, /^👁 <b>\[\d+\] Session &lt;1&gt;/)
  await bot.handle(presses(`pr:claude:${uuid(20)}`)) // not in a project
  assert.match(calls.at(-1).body.text, /not there any more/)
  assert.equal(resumed.length, 1)
})

// ---- the page ---------------------------------------------------------------------------------------
test('the Settings section shows each state, and keeps the token when Connect fails', async (t) => {
  const page = fs.readFileSync(path.resolve(__dirname, '../server/views/settings.ejs'), 'utf8')
  const section = page.slice(page.indexOf("<section id='telegram'"), page.indexOf('</section>', page.indexOf("<section id='telegram'")) + '</section>'.length)
  const dom = new JSDOM(section, { url: 'http://localhost:42000/settings', runScripts: 'outside-only' })
  t.after(() => dom.window.close())
  const { window } = dom
  const answers = [{ ok: true, connected: false, paired: false, people: [] }]
  let later
  window.fetch = (url, init) => {
    const next = answers.shift()
    if (next) return Promise.resolve({ ok: next.ok, json: async () => next })
    return new Promise((resolve) => { later = (payload) => resolve({ ok: payload.ok, json: async () => payload }) })
  }
  const read = (name) => fs.readFileSync(path.resolve(__dirname, '../server/public', name), 'utf8')
  for (const name of ['busy.js', 'telegram-settings.js']) window.eval(read(name))
  const $ = (name) => window.document.querySelector(`[data-telegram-${name}]`)
  await settle()
  assert.deepEqual([$('loading').hidden, $('connect').hidden, $('pair').hidden, $('paired').hidden], [true, false, true, true])

  $('connect').elements.token.value = 'wrong'
  $('connect').querySelector('button').click()
  const button = $('connect').querySelector('button')
  assert.deepEqual([button.disabled, button.getAttribute('aria-busy')], [true, 'true'])
  later({ ok: false, error: 'This is not a bot token.' })
  await settle()
  assert.deepEqual([button.disabled, $('error').textContent, $('connect').elements.token.value], [false, 'This is not a bot token.', 'wrong'])

  button.click()
  later({ ok: true, connected: true, paired: false, bot: 'pinokio_bot', code: 'abcd1234', people: [] })
  await settle()
  assert.deepEqual([$('connect').hidden, $('pair').hidden, $('error').hidden], [true, false, true])
  assert.match($('steps').textContent, /Open @pinokio_bot in Telegram and press Start, or send it: \/start abcd1234/)
  assert.equal($('open').href, 'https://t.me/pinokio_bot?start=abcd1234')

  // the others: one connected, one with a link, one whose link ran out, one to add
  const person = (name, more) => ({ id: `id-${name}`, name, role: 'developer', paired: false, chat: '', invited: false, code: '', ...more })
  const people = [person('Ada', { paired: true, chat: 'Ada L' }), person('Ben', { invited: true, code: 'c0de' }), person('Eve', { invited: true }), person('<b>Joe</b>')]
  $('retry').querySelector('button').click()
  later({ ok: true, connected: true, paired: true, bot: 'pinokio_bot', people })
  await settle()
  const items = [...$('people').children]
  assert.deepEqual(items.map((item) => [...item.querySelectorAll('button')].map((made) => made.textContent)), [['Remove'], ['Copy link', 'New link', 'Remove'], ['New link', 'Remove']])
  assert.equal(items[1].querySelector('input').value, 'https://t.me/pinokio_bot?start=c0de')
  assert.deepEqual([$('add').hidden, $('nobody').hidden, $('unknown').hidden, $('add').elements.id.options[0].text], [false, true, true, '<b>Joe</b>'])
  const adding = $('add').querySelector('button')
  adding.click()
  assert.equal(adding.disabled, true)
  later({ ok: false, error: 'This person is not on the list.' })
  await settle()
  assert.deepEqual([adding.disabled, $('error').textContent], [false, 'This person is not on the list.'])
})
