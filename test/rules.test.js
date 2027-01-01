// The rule of a person, which Claude Code gets with each message of theirs (server/lib/rules.js).
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const Rules = require('../server/lib/rules')
const People = require('../server/lib/people')
const Store = require('../kernel/store')

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rules-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const store = Object.assign(Object.create(Store.prototype), { root })
  const settings = path.join(root, '.claude', 'settings.json')
  let codes = 0
  const people = new People({ kernel: { store, path: (...parts) => path.join(root, ...parts) }, newCode: () => ({ code: `CODE${(codes += 1)}`, token: `token${codes}` }) })
  people.rules = new Rules({ folder: path.join(root, 'rules'), settings })
  return { root, people, settings, read: () => JSON.parse(fs.readFileSync(settings, 'utf8')) }
}
const developer = { name: 'Ada', role: 'developer', projects: [] }

test('the hook is in the settings of Claude Code only while a developer has a rule, and all else there stays', (t) => {
  const { people, settings, read } = setup(t)
  const ada = people.add(developer)
  assert.equal(fs.existsSync(settings), false) // nobody has a rule: nothing is touched
  const other = { matcher: '', hooks: [{ type: 'command', command: 'mine' }] }
  const before = { model: 'x', hooks: { Stop: [other], UserPromptSubmit: [other] } }
  fs.mkdirSync(path.dirname(settings))
  fs.writeFileSync(settings, JSON.stringify(before))
  people.update(ada.id, { ...developer, rule: '  Only docs/\r\nand .md ' })
  assert.equal(people.get(ada.id).rule, 'Only docs/\nand .md')
  assert.deepEqual([read().model, read().hooks.Stop, read().hooks.UserPromptSubmit.length], ['x', [other], 2])
  people.update(ada.id, { ...developer, projects: [] }) // a form without a rule keeps it, and the hook is there once
  assert.deepEqual([people.get(ada.id).rule, read().hooks.UserPromptSubmit.length], ['Only docs/\nand .md', 2])
  people.update(ada.id, { ...developer, role: 'admin' }) // has all rights
  assert.deepEqual(read(), before)
  people.update(ada.id, { ...developer, rule: 'x' })
  people.remove(ada.id)
  assert.deepEqual(read(), before)
  assert.throws(() => people.add({ ...developer, rule: 'x'.repeat(2001) }), { status: 400 })
})

test('settings that can not be read are not overwritten, and the rule is not saved', (t) => {
  const { people, settings } = setup(t)
  fs.mkdirSync(path.dirname(settings))
  fs.writeFileSync(settings, '{ "model": ')
  assert.throws(() => people.add({ ...developer, rule: 'x' }), { status: 409 })
  assert.deepEqual([people.list(), fs.readFileSync(settings, 'utf8')], [[], '{ "model": '])
  people.add(developer) // without a rule it does not matter
})

test('the hook prints the rule of whoever typed last, and nothing for the owner', (t) => {
  const { root, people, read } = setup(t)
  const ada = people.add({ ...developer, rule: 'Only docs/ – فقط' })
  const [{ hooks: [hook] }] = read().hooks.UserPromptSubmit
  const shell = { env: { PINOKIO_RULE_FILE: path.join(root, 'rules', 'a b.txt') } }
  const printed = (env = shell.env) => execFileSync(process.platform === 'win32' ? 'C:\\Program Files\\Git\\bin\\bash.exe' : 'sh', ['-c', hook.command], { encoding: 'utf8', env: { ...process.env, PINOKIO_RULE_FILE: '', ...env } })
  assert.equal(printed(), '')
  people.typed(ada, shell)
  assert.match(printed(), /for Ada, who wrote this message\.[\s\S]*\n\nOnly docs\/ – فقط\n$/)
  assert.equal(printed({}), '') // a session outside Pinokio
  people.typed(null, shell)
  assert.equal(printed(), '')
  people.typed({ ...ada, role: 'admin' }, shell)
  assert.equal(printed(), '')
})

test('the pages note who types before the key goes to the terminal', () => {
  const source = fs.readFileSync(path.join(__dirname, '../server/socket.js'), 'utf8')
  assert.equal([...source.matchAll(/people\.typed\(ws\._person, shell\)[\s\S]{0,120}?kernel\.shell\.emit\(/g)].length, 2)
})
