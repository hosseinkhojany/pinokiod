// What the owner does from Telegram besides sessions (server/lib/telegram_admin.js): people, projects, logins.
// Telegram, the projects, GitHub and Hugging Face are played by fakes.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const Store = require('../kernel/store')
const People = require('../server/lib/people')
const Projects = require('../server/lib/projects')
const Telegram = require('../server/lib/telegram')
const telegramAdmin = require('../server/lib/telegram_admin')

const TOKEN = '123456789:AAHfakefakefakefakefakefakefakefake'
const [OWNER, EVE, ZED] = [5, 8, 9]
const SHOP = '11111111-2222-3333-4444-555555555555'

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'telegram-admin-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const store = Object.assign(Object.create(Store.prototype), { root })
  store.set('telegram', { token: TOKEN, bot: 'pinokio_bot', bot_id: 1, chat_id: OWNER, chat_name: 'Ada' })
  store.set('projects', [{ id: SHOP, name: 'shop', path: root }])
  const calls = []
  let next = 100
  const fetch = async (url, init) => {
    const method = url.split('/').pop()
    if (method === 'getUpdates') return new Promise(() => {})
    const body = JSON.parse(init.body)
    const result = method === 'sendMessage' ? { message_id: (next += 1) } : true
    calls.push({ method, body, result })
    return { json: async () => ({ ok: true, result }) }
  }
  fs.mkdirSync(path.join(root, 'api', 'comfy'), { recursive: true })
  const kernel = { store, path: (...parts) => path.join(root, ...parts) }
  let codes = 0
  const people = new People({ kernel, newCode: () => ({ code: `CODE${(codes += 1)}`, token: `token${codes}` }) })
  const bot = new Telegram({ kernel, people, fetch, wait: async () => {} })
  t.after(() => bot.stop())
  const projects = {
    defaultParent: '/home/pinokio-projects',
    list: () => store.get('projects'),
    cloned: [],
    cancelled: [],
    clone: async (input) => { projects.cloned.push(input); return 'job1' },
    job: () => (projects.polls-- > 0 ? { status: 'running', progress: 'Receiving objects: 50%' } : projects.last),
    polls: 1,
    last: { status: 'done', project: { id: 'aaaaaaaa-0000-0000-0000-000000000000', name: 'repo' } },
    cancel: (id) => projects.cancelled.push(id),
    open: async (folder) => { if (folder === '/nope') throw Object.assign(new Error('Folder not found: /nope'), { status: 404 }); return { id: 'bbbbbbbb-0000-0000-0000-000000000000', name: path.basename(folder) } },
  }
  const admin = telegramAdmin(bot, { kernel, projects })
  const sent = () => calls.filter((call) => call.method === 'sendMessage').map((call) => call.body)
  const edits = () => calls.filter((call) => call.method === 'editMessageText').map((call) => call.body)
  const keys = (body) => (body.reply_markup ? body.reply_markup.inline_keyboard.flat() : [])
  const says = (chat, text, more) => bot.handle({ update_id: 1, message: { message_id: 50, chat: { id: chat, type: 'private', first_name: 'Ada' }, text, ...more } })
  const presses = (data, chat = OWNER) => bot.handle({ update_id: 2, callback_query: { id: 'press', data, message: { message_id: 7, chat: { id: chat, type: 'private' } } } })
  return { store, kernel, people, bot, projects, admin, calls, sent, edits, keys, says, presses }
}

test('only the owner gets /people, /clone, /open and /login, not an admin of the list', async (t) => {
  const { bot, store, people, sent, says, presses, projects } = setup(t)
  const eve = people.add({ name: 'Eve', role: 'admin' })
  bot.keep(eve.token, { chat_id: EVE, chat_name: 'Eve' })
  for (const text of ['/people', '/clone https://github.com/o/r', '/open /tmp/x', '/login', '/idle_time 5']) {
    await says(EVE, text)
    assert.match(sent().at(-1).text, /Only the owner of this Pinokio/, text)
  }
  await presses(`ap:x:${eve.id}:1`, EVE)
  await presses('lg:o:gh:1', EVE)
  assert.deepEqual([people.list().length, projects.cloned.length, store.get('idle_minutes')], [1, 0, undefined])
})

test('/idle_time shows the minutes, sets them for the idle terminals, 0 is off, and a bad number changes nothing', async (t) => {
  const { store, people, sent, says } = setup(t)
  await says(OWNER, '/idle_time')
  assert.equal(sent().at(-1).text, 'A terminal with only an empty prompt or a coding agent stops after 30 minutes without output.')
  await says(OWNER, '/idle_time 45')
  assert.equal(store.get('idle_minutes'), 45)
  assert.match(sent().at(-1).text, /after 45 minutes/)
  assert.match(people.recent(1)[0].what, /^set idle terminals to stop after 45 minutes, on Telegram$/)
  for (const bad of ['-1', '2.5', 'soon', '99999']) {
    await says(OWNER, `/idle_time ${bad}`)
    assert.match(sent().at(-1).text, /^Send whole minutes from 0 to 10080/, bad)
  }
  assert.equal(store.get('idle_minutes'), 45)
  await says(OWNER, '/idle_time 0')
  assert.equal(sent().at(-1).text, 'Idle terminals do not stop by themselves.')
})

test('the owner adds a person, changes the role, projects and apps, makes a new code and removes them', async (t) => {
  const { people, sent, edits, keys, says, presses, calls } = setup(t)
  await says(OWNER, '/people')
  assert.match(sent().at(-1).text, /Nobody is on the list yet/)
  await presses('ap:n')
  const asked = calls.filter((call) => call.method === 'sendMessage').at(-1)
  await says(OWNER, 'Zed', { reply_to_message: { message_id: asked.result.message_id } })
  const [zed] = people.list()
  assert.deepEqual([zed.name, zed.role, zed.projects], ['Zed', 'viewer', []])
  assert.match(sent().at(-1).text, /<b>Zed<\/b> · viewer\nMay use: nothing\nAccess code: <code>CODE1<\/code>/)

  await presses(`ap:r:${zed.id}:developer`)
  assert.equal(people.get(zed.id).role, 'developer')
  await presses(`ap:pt:${zed.id}:${SHOP.slice(0, 8)}`)
  assert.deepEqual(people.get(zed.id).projects, [SHOP])
  assert.match(edits().at(-1).text, /Projects of <b>Zed<\/b>/)
  assert.ok(keys(edits().at(-1)).some((button) => button.text === '✅ shop'))
  await presses(`ap:at:${zed.id}:0`)
  assert.deepEqual(people.get(zed.id).apps, ['comfy'])
  await presses(`ap:pt:${zed.id}:${SHOP.slice(0, 8)}`) // again: taken away
  assert.deepEqual(people.get(zed.id).projects, [])
  await presses(`ap:pt:${zed.id}:ffffffff`)
  assert.equal(calls.at(-1).body.text, 'This is not in Pinokio any more.')
  await presses(`ap:r:${zed.id}:king`)
  assert.equal(calls.at(-1).body.text, 'Choose a role.')

  const old = zed.token
  await presses(`ap:c:${zed.id}`)
  assert.notEqual(people.get(zed.id).token, old)
  assert.match(edits().at(-1).text, /CODE2/)

  await presses(`ap:x:${zed.id}`) // asks first
  assert.equal(people.list().length, 1)
  assert.deepEqual(keys(edits().at(-1)).map((button) => button.callback_data), [`ap:x:${zed.id}:1`, `ap:s:${zed.id}`])
  await presses(`ap:x:${zed.id}:1`)
  assert.equal(people.list().length, 0)
  assert.match(edits().at(-1).text, /Nobody is on the list yet/)
  assert.match(fs.readFileSync(path.join(people.kernel.store.root, 'audit.log'), 'utf8'), /"who":"Telegram","what":"removed Zed, on Telegram"/)
})

test('the owner gives a developer a rule for Claude Code, changes the rest without losing it, and removes it', async (t) => {
  const { people, sent, edits, keys, says, presses, calls, bot } = setup(t)
  const zed = people.add({ name: 'Zed', role: 'viewer' })
  const labels = (body) => keys(body).map((button) => button.text).filter((text) => /rule/.test(text))
  await presses(`ap:s:${zed.id}`)
  assert.deepEqual(labels(edits().at(-1)), []) // a viewer writes to no agent
  await presses(`ap:r:${zed.id}:developer`)
  assert.deepEqual(labels(edits().at(-1)), ['Add rule'])
  await presses(`ap:u:${zed.id}`)
  const asked = calls.filter((call) => call.method === 'sendMessage').at(-1)
  await says(OWNER, 'Only <docs>', { reply_to_message: { message_id: asked.result.message_id } })
  assert.equal(people.get(zed.id).rule, 'Only <docs>')
  assert.match(sent().at(-1).text, /Rule for Claude Code: <blockquote>Only &lt;docs&gt;<\/blockquote>/)
  assert.deepEqual(labels(sent().at(-1)), ['Change rule', 'Remove rule'])
  await presses(`ap:pt:${zed.id}:${SHOP.slice(0, 8)}`)
  assert.equal(people.get(zed.id).rule, 'Only <docs>')
  // any length: the screen shows the start, and what is too long for one message comes as a file
  const reply = (more) => says(OWNER, undefined, { reply_to_message: { message_id: asked.result.message_id }, ...more })
  await says(OWNER, `${'<'.repeat(4000)}END`, { reply_to_message: { message_id: asked.result.message_id } })
  assert.match(people.get(zed.id).rule, /^<{4000}END$/)
  const shown = sent().at(-1).text.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<')
  assert.ok(shown.length < 4096 && shown.includes('<<…'), String(shown.length))
  const files = { rule: `\uFEFF${'y'.repeat(20_000)}END`, picture: '\x89PNG\0\0' }
  bot.download = async ({ file_id: id }) => ({ name: id, data: Buffer.from(files[id]) })
  await reply({ document: { file_id: 'rule', file_name: 'rule.md' } })
  assert.match(people.get(zed.id).rule, /^y{20000}END$/)
  await reply({ document: { file_id: 'picture', file_name: 'a.png' } })
  assert.match(sent().at(-1).text, /^Not sent: Write the rule as text, or send it as a \.txt or \.md file/)
  assert.match(people.get(zed.id).rule, /^y{20000}END$/)
  await says(OWNER, 'Only <docs>', { reply_to_message: { message_id: asked.result.message_id } })
  // an admin of the list can't, also not with a message that asks for it
  const eve = people.add({ name: 'Eve', role: 'admin' })
  bot.keep(eve.token, { chat_id: EVE, chat_name: 'Eve' })
  bot.remember(EVE, 900, { kind: 'person-rule', id: zed.id })
  await says(EVE, 'anything', { reply_to_message: { message_id: 900 } })
  assert.equal(people.get(zed.id).rule, 'Only <docs>')
  await presses(`ap:u:${zed.id}:0`)
  assert.equal(people.get(zed.id).rule, '')
})

test('the link for a person connects their own Telegram once', async (t) => {
  const { bot, people, sent, edits, says, presses } = setup(t)
  const zed = people.add({ name: 'Zed', role: 'developer' })
  await presses(`ap:t:${zed.id}`)
  const link = sent().at(-1).text.match(/https:\/\/t\.me\/pinokio_bot\?start=([0-9a-f]{32})/)
  assert.ok(link)
  await says(ZED, `/start ${link[1]}`)
  assert.equal(bot.user(ZED).person.name, 'Zed')
  // Zed is connected now: a new link asks first, and the chat stays until it is confirmed
  const before = sent().length
  await presses(`ap:t:${zed.id}`)
  assert.equal(sent().length, before)
  assert.match(edits().at(-1).text, /is connected\. A new link ends that/)
  assert.equal(bot.user(ZED).person.name, 'Zed')
  await presses(`ap:t:${zed.id}:1`)
  assert.equal(bot.user(ZED), undefined)
})

test('/clone shows the progress, then offers a session; /open adds a folder; a bad one says why', async (t) => {
  const { admin, projects, sent, edits, keys, says } = setup(t)
  await says(OWNER, '/clone')
  assert.match(sent().at(-1).text, /Which repository/)
  await says(OWNER, '/clone https://github.com/owner/repo.git')
  await admin.idle()
  assert.deepEqual(projects.cloned, [{ url: 'https://github.com/owner/repo.git', parent: '/home/pinokio-projects', name: 'repo' }])
  assert.match(edits()[0].text, /Cloning <b>repo<\/b>\n<code>Receiving objects: 50%<\/code>/)
  assert.match(edits().at(-1).text, /<b>repo<\/b> is a project now/)
  assert.equal(keys(edits().at(-1))[0].callback_data, 'n:p:aaaaaaaa-0000-0000-0000-000000000000')

  projects.polls = 0
  projects.last = { status: 'failed', error: 'This repository does not exist or needs a login.' }
  await says(OWNER, '/clone git@github.com:o/private.git Mine')
  await admin.idle()
  assert.equal(projects.cloned.at(-1).name, 'Mine')
  assert.match(edits().at(-1).text, /⚠️ This repository does not exist/)

  await says(OWNER, '/open "/work/my app"')
  assert.match(sent().at(-1).text, /<b>my app<\/b> is a project now/)
  await says(OWNER, '/open /nope')
  assert.match(sent().at(-1).text, /⚠️ Folder not found: \/nope/)
})

test('/open without a folder walks through the folders, and opens the one that is chosen', async (t) => {
  const { bot, store, people, projects, calls, sent, edits, keys, says, presses } = setup(t)
  const home = path.join(store.root, 'home')
  for (let n = 1; n <= 12; n += 1) fs.mkdirSync(path.join(home, `app ${n}`), { recursive: true })
  fs.mkdirSync(path.join(home, 'app 12', 'a & b'))
  fs.writeFileSync(path.join(home, 'notes.txt'), '')
  const real = new Projects({ kernel: { store }, home })
  Object.assign(projects, { browse: (folder) => real.browse(folder), open: (folder) => real.open(folder) })
  const data = (body, text) => keys(body).find((button) => button.text === text).callback_data
  const names = (body) => keys(body).map((button) => button.text)

  await says(OWNER, '/open')
  const first = sent().at(-1)
  assert.match(first.text, /Folders 1 to 10 of 12/)
  assert.deepEqual(names(first), ['✅ Open this folder', ...Array.from({ length: 10 }, (_, n) => `📁 app ${n + 1}`), 'Next ▸', '⬆ Up'])
  await presses(data(first, 'Next ▸'))
  const second = edits().at(-1)
  assert.deepEqual(names(second), ['✅ Open this folder', '📁 app 11', '📁 app 12', '◂ Previous', '⬆ Up'])

  // a button of the list before, as after a double press, does nothing
  const before = edits().length
  await presses(data(first, '📁 app 1'))
  assert.match(calls.at(-1).body.text, /This list is old/)
  assert.equal(edits().length, before)

  await presses(data(second, '📁 app 12'))
  await presses(data(edits().at(-1), '📁 a & b'))
  const inside = edits().at(-1)
  assert.match(inside.text, /a &amp; b<\/code>\nThere are no folders in it/)
  await presses(data(inside, '⬆ Up'))
  assert.deepEqual(names(edits().at(-1)), ['✅ Open this folder', '📁 a & b', '⬆ Up'])

  // a folder that is gone says so, and the list stays usable
  fs.rmdirSync(path.join(home, 'app 12', 'a & b'))
  const list = edits().at(-1)
  await presses(data(list, '📁 a & b'))
  assert.match(calls.at(-1).body.text, /^Folder not found/)
  const eve = people.add({ name: 'Eve', role: 'admin' })
  bot.keep(eve.token, { chat_id: EVE, chat_name: 'Eve' })
  await presses(data(list, '✅ Open this folder'), EVE)
  assert.match(calls.at(-1).body.text, /Only the owner/)
  assert.equal(store.get('projects').length, 1)
  await presses(data(list, '✅ Open this folder'))
  const project = store.get('projects').at(-1)
  assert.equal(project.name, 'app 12')
  assert.match(edits().at(-1).text, /<b>app 12<\/b> is a project now/)
  assert.equal(keys(edits().at(-1))[0].callback_data, `n:p:${project.id}`)
})

test('a GitHub login shows its code, and says when it is done or why it failed', async (t) => {
  const { kernel, admin, sent, edits, keys, says, presses, calls } = setup(t)
  let session = null
  let polls = 0
  const auth = {
    get session() { return session },
    serializeSession: (value) => value,
    connection: async () => ({ connected: Boolean(auth.token), login: auth.token ? 'octo' : null }),
    startLogin: async () => (session = { status: 'pending', user_code: 'ABCD-1234', verification_uri: 'https://github.com/login/device' }),
    read: async () => ({ token: 'gho_secret', login: 'octo' }),
    cancelLogin: () => { session = null },
    logout: async () => { auth.token = null },
  }
  kernel.githubAuth = auth
  kernel.connect = { clients: { huggingface: {} }, connected: async () => false }
  await says(OWNER, '/login')
  assert.match(sent().at(-1).text, /GitHub: not logged in\nHugging Face: not logged in/)
  assert.deepEqual(keys(sent().at(-1)).map((button) => button.callback_data), ['lg:i:gh', 'lg:i:hf'])

  // the poll sees the session change after two looks
  const real = auth.serializeSession
  auth.serializeSession = (value) => { polls += 1; if (polls === 2) { value.status = 'connected'; auth.token = 'gho_secret' } return real(value) }
  await presses('lg:i:gh')
  assert.match(sent().at(-1).text, /<code>ABCD-1234<\/code>/)
  assert.deepEqual(keys(sent().at(-1)).map((button) => button.url || button.callback_data), ['https://github.com/login/device', 'lg:c:gh'])
  await presses('lg:i:gh') // a second press while it waits
  assert.match(calls.at(-1).body.text, /open already/)
  await admin.idle()
  assert.match(edits().at(-1).text, /✅ GitHub: logged in as octo\./)
  assert.equal(JSON.stringify(calls).includes('gho_secret'), false)

  // failed
  auth.serializeSession = real
  auth.startLogin = async () => (session = { status: 'pending', user_code: 'WXYZ-0000', verification_uri: 'https://github.com/login/device' })
  await presses('lg:i:gh')
  session.status = 'error'
  session.error = 'The GitHub device code expired before it was approved.'
  await admin.idle()
  assert.match(edits().at(-1).text, /⚠️ GitHub: The GitHub device code expired/)

  // logging out asks first
  await presses('lg:o:gh')
  assert.ok(auth.token)
  await presses('lg:o:gh:1')
  assert.equal(auth.token, null)
})

test('a Hugging Face login shows its code, and the token never goes into a message', async (t) => {
  const { kernel, admin, sent, edits, says, presses, calls } = setup(t)
  const hf = { loginSession: null }
  let looks = 0
  kernel.connect = {
    clients: { huggingface: hf },
    connected: async () => false,
    login: async () => {
      hf.loginSession = { status: 'pending' }
      return { status: 'pending', login: { verification_uri_complete: 'https://huggingface.co/device?user_code=HF-1', user_code: 'HF-1' } }
    },
    keys: async () => ((looks += 1) < 3 ? { status: 'pending', login: {} } : { access_token: 'hf_secret_token' }),
    cancelLogin: async () => { hf.loginSession = null },
    logout: async () => {},
  }
  await says(OWNER, '/login')
  await presses('lg:i:hf')
  assert.match(sent().at(-1).text, /<b>Hugging Face<\/b>.*<code>HF-1<\/code>/s)
  await admin.idle()
  assert.match(edits().at(-1).text, /✅ Hugging Face: logged in\./)
  assert.equal(JSON.stringify(calls).includes('hf_secret_token'), false)

  // the program that logs in is missing
  kernel.connect.login = async () => ({ status: 'error', error: 'spawn hf ENOENT' })
  await presses('lg:i:hf')
  assert.equal(calls.at(-1).body.text, 'spawn hf ENOENT')
})
