// The buttons of the People page (server/public/people.js) while the server works
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const { JSDOM } = require('jsdom')

const read = (name) => fs.readFileSync(path.resolve(__dirname, '../server/public', name), 'utf8')

test('Save shows that it is at work, and is free again after an error', async (t) => {
  const dom = new JSDOM(`<form data-person=""><input name="name" value="Ada"><select name="role"><option value="viewer"></option></select>
    <div data-person-projects></div><button type="submit">Add to list</button></form><div data-people-error hidden></div>`, { url: 'http://localhost:42000/people', runScripts: 'outside-only' })
  t.after(() => dom.window.close())
  const { window } = dom
  let answer
  window.fetch = () => new Promise((resolve) => { answer = (payload) => resolve({ ok: payload.ok, status: 409, json: async () => payload }) })
  window.HTMLElement.prototype.scrollIntoView = () => {}
  for (const name of ['busy.js', 'people.js']) window.eval(read(name))
  const button = window.document.querySelector('button')
  const error = window.document.querySelector('[data-people-error]')
  button.click()
  assert.deepEqual([button.disabled, button.getAttribute('aria-busy')], [true, 'true'])
  answer({ ok: false, error: 'Ada is on the list already.' })
  for (let i = 0; i < 100 && button.disabled; i += 1) await new Promise((resolve) => setTimeout(resolve, 10))
  assert.deepEqual([button.disabled, error.hidden, error.textContent], [false, false, 'Ada is on the list already.'])
})
