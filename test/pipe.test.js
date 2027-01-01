// The passcode page in front of an app that is shared with a public link (pipe/index.js)
const assert = require('node:assert/strict')
const http = require('node:http')
const test = require('node:test')
const Pipe = require('../pipe')

const freePort = () => new Promise((resolve) => {
  const server = http.createServer().listen(0, () => {
    const { port } = server.address()
    server.close(() => resolve(port))
  })
})

test('the passcode opens the start page of the shared app', async (t) => {
  const app = http.createServer((req, res) => res.writeHead(req.url === '/' ? 200 : 404).end(`app ${req.url}`))
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve))
  t.after(() => { app.closeAllConnections(); app.close() })
  const target = `http://127.0.0.1:${app.address().port}`
  const pipe = new Pipe({ port: freePort, api: { ondata() {} } })
  const at = await pipe.start(target, '/api/shop/start.js', 'first,second', { title: 'Shop' })
  t.after(() => pipe.stop(target, '/api/shop/start.js'))

  const shut = await fetch(at, { redirect: 'manual' })
  assert.deepEqual([shut.status, shut.headers.get('location')], [302, '/pinokio/login'])
  const cookie = shut.headers.get('set-cookie').split(';')[0]
  const enter = (password) => fetch(`${at}/pinokio/login`, { method: 'POST', redirect: 'manual', headers: { cookie }, body: new URLSearchParams({ password }) })
  assert.equal((await enter('wrong')).status, 401)
  assert.equal((await fetch(at, { redirect: 'manual', headers: { cookie } })).status, 302)
  const open = await enter('second')
  assert.deepEqual([open.status, open.headers.get('location')], [302, '/'])
  const page = await fetch(at, { headers: { cookie } })
  assert.deepEqual([page.status, await page.text()], [200, 'app /'])
})
