// Who may use the server (server/lib/access.js). A real server on this computer; another device is
// one whose address a proxy passes on, as Caddy does for Home Server and tailscaled for Remote.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const express = require('express')
const { WebSocket, Server: WebSocketServer } = require('ws')
const Access = require('../server/lib/access')
const Anywhere = require('../kernel/anywhere')
const PeerDiscovery = require('../kernel/peer')
const Router = require('../kernel/router')

const NODE = 'pinokio.tail1.ts.net'
const CHROME = 'Mozilla/5.0 (Windows NT 10.0) Chrome/140'
const lanAddress = Object.values(os.networkInterfaces()).flat().find((item) => item.family === 'IPv4' && !item.internal)?.address

async function setup(t, { homeServer = true } = {}) {
  const anywhere = new Anywhere({})
  anywhere.config = { enabled: true }
  anywhere.lastStatus = { Self: { DNSName: `${NODE}.`, UserID: 7 }, User: { 7: { LoginName: 'Me@example.com' } } }
  const saved = {}
  const store = { get: (key) => saved[key], set: (key, value) => { saved[key] = value } }
  const kernel = { peer: { peer_active: homeServer }, anywhere, store }
  const access = new Access({ kernel })
  const app = express()
  app.use(access.routes())
  app.all('*', (req, res) => res.send('PINOKIO'))
  const server = http.createServer(app)
  const wss = new WebSocketServer({ server, verifyClient: ({ req }) => !access.refusal(req) })
  await new Promise((resolve) => server.listen(0, resolve))
  t.after(() => { wss.close(); server.closeAllConnections(); server.close() })
  const { port } = server.address()
  // headers as given, Host included, which fetch() does not allow
  const ask = (url, { method = 'GET', headers = {}, body, address = '127.0.0.1' } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: address, port, path: url, method, headers: { host: `localhost:${port}`, ...headers } }, (res) => {
      let text = ''
      res.on('data', (chunk) => { text += chunk })
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }))
    })
    req.on('error', reject)
    req.end(body)
  })
  const socket = (headers = {}, address = '127.0.0.1') => new Promise((resolve) => {
    const ws = new WebSocket(`ws://${address}:${port}`, { headers })
    ws.on('open', () => { ws.close(); resolve(true) })
    ws.on('error', () => resolve(false))
  })
  const enter = (code, { headers = device(), next = '/' } = {}) => ask('/access', {
    method: 'POST', headers: { ...headers, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ code, next }).toString(),
  })
  return { access, kernel, saved, port, ask, socket, enter }
}
// a request that another device made through a proxy on this computer
const device = (more = {}) => ({ host: '192.168.1.48:42010', 'x-forwarded-for': '192.168.1.9', 'user-agent': CHROME, accept: 'text/html', ...more })
const remote = (more = {}) => ({ host: NODE, 'tailscale-user-login': 'me@example.com', 'x-forwarded-for': '100.101.102.103', 'x-forwarded-proto': 'https', 'user-agent': CHROME, ...more })
const visit = (more = {}) => ({ 'user-agent': CHROME, accept: 'text/html', 'sec-fetch-mode': 'navigate', 'sec-fetch-site': 'cross-site', ...more })

// ---- what has to keep working -----------------------------------------------

test('pterm and other programs on this computer need no code', async (t) => {
  const { ask, socket, port } = await setup(t, { homeServer: false })
  const pterm = { 'x-pinokio-client': 'pterm', 'user-agent': 'axios/1.4.0' }
  assert.equal((await ask('/pinokio/version', { headers: pterm })).text, 'PINOKIO')
  assert.equal((await ask('/push', { method: 'POST', headers: pterm })).status, 200)
  assert.equal((await ask('/pinokio/grid/command/x', { method: 'POST', headers: { ...pterm, origin: `http://127.0.0.1:${port}`, host: `127.0.0.1:${port}` } })).status, 200)
  assert.equal(await socket(pterm), true)
})

test('pterm can use the network address that ~/.pinokio/config.json names; a browser there needs the code', { skip: !lanAddress }, async (t) => {
  const { ask, socket, port } = await setup(t, { homeServer: false })
  const headers = { host: `${lanAddress}:${port}`, 'user-agent': 'axios/1.4.0' }
  assert.equal((await ask('/pinokio/version', { headers, address: lanAddress })).status, 200)
  assert.equal(await socket({}, lanAddress), true)
  assert.equal((await ask('/shell/x?message=calc', { headers: { ...headers, 'user-agent': CHROME }, address: lanAddress })).status, 401)
  assert.equal((await ask('/', { headers: { ...headers, host: `evil.example:${port}` }, address: lanAddress })).status, 401)
})

test('the pages in a browser on this computer work, directly and through Caddy', async (t) => {
  const { ask, socket, port } = await setup(t)
  const own = { 'user-agent': CHROME, 'sec-fetch-site': 'same-origin' }
  assert.equal((await ask('/shell/x?message=ls', { headers: { ...own, 'sec-fetch-mode': 'navigate' } })).status, 200)
  assert.equal((await ask('/restart', { method: 'POST', headers: { ...own, origin: `http://localhost:${port}` } })).status, 200)
  assert.equal((await ask('/', { headers: { 'user-agent': CHROME, 'sec-fetch-site': 'none', 'sec-fetch-mode': 'navigate' } })).status, 200)
  assert.equal(await socket({ origin: `http://localhost:${port}`, host: `localhost:${port}` }), true)
  // an app of this computer in a frame, which can carry a script that Pinokio put there
  const app = await ask('/pinokio/event', { method: 'POST', headers: { ...own, origin: 'http://localhost:7860' } })
  assert.deepEqual([app.status, app.headers['access-control-allow-origin']], [200, 'http://localhost:7860'])
  const caddy = { host: 'pinokio.localhost', 'x-forwarded-for': '127.0.0.1', 'x-forwarded-proto': 'https', 'x-pinokio-router': '1' }
  assert.equal((await ask('/restart', { method: 'POST', headers: { ...caddy, origin: 'https://pinokio.localhost' } })).status, 200)
  assert.equal(await socket({ ...caddy, origin: 'https://pinokio.localhost' }), true)
  assert.equal((await ask('/p/x', { headers: { ...caddy, ...visit({ referer: `http://localhost:${port}/` }) } })).status, 200)
})

test('Remote needs no code: Tailscale signed the device in', async (t) => {
  const { ask, socket, kernel } = await setup(t, { homeServer: false })
  assert.equal((await ask('/home', { headers: remote() })).status, 200)
  assert.equal((await ask('/restart', { method: 'POST', headers: remote({ origin: `https://${NODE}` }) })).status, 200)
  assert.equal(await socket(remote({ origin: `https://${NODE}` })), true)
  // the Remote page of pinokio.co, on the phone
  const portal = remote({ origin: 'https://pinokio.co' })
  for (const [method, url] of [['GET', '/anywhere/status?light=1'], ['GET', '/anywhere/apps'], ['POST', '/anywhere/apps/launch'], ['POST', '/anywhere/apps/stop']]) {
    const answer = await ask(url, { method, headers: portal })
    assert.deepEqual([answer.status, answer.headers['access-control-allow-origin']], [200, 'https://pinokio.co'], url)
  }
  const preflight = await ask('/anywhere/apps/launch', { method: 'OPTIONS', headers: { ...portal, 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' } })
  assert.deepEqual([preflight.status, preflight.headers['access-control-allow-headers']], [204, 'content-type'])
  assert.equal((await ask('/', { headers: remote(visit({ referer: 'https://pinokio.co/' })) })).status, 200)
  assert.equal((await ask('/restart', { method: 'POST', headers: portal })).status, 403)
  // somebody else in the same Tailscale network, or a device without a user
  assert.equal((await ask('/home', { headers: remote({ 'tailscale-user-login': 'you@example.com' }) })).status, 401)
  assert.equal((await ask('/home', { headers: { ...remote(), 'tailscale-user-login': '' } })).status, 401)
  kernel.anywhere.config.enabled = false
  assert.equal((await ask('/home', { headers: remote() })).status, 401)
})

test('another Pinokio can still find this one, and gets no further', async (t) => {
  const { access, kernel } = await setup(t)
  const peer = (method, url, headers = {}) => access.refusal({ method, url, headers: { host: '192.168.1.48:42000', ...headers }, socket: { remoteAddress: '192.168.1.9', localAddress: '192.168.1.48' } })
  assert.equal(peer('GET', '/pinokio/peer'), '')
  assert.equal(peer('POST', '/pinokio/peer/refresh'), '')
  assert.equal(peer('POST', '/pinokio/open', { 'x-pinokio-peer': '1' }), 'login')
  assert.equal(peer('GET', '/pinokio/peer', { origin: 'http://192.168.1.48:42000' }), 'login')
  kernel.peer.peer_active = false
  assert.equal(peer('GET', '/pinokio/peer'), 'login')
})

// ---- other websites ---------------------------------------------------------

test('a page of another website can not call the server, on this computer or from a signed-in device', async (t) => {
  const { ask, socket, access } = await setup(t)
  const cookie = `pinokio_access=${access.login().token}`
  for (const who of [{}, device({ cookie }), remote()]) {
    for (const origin of ['https://evil.example', 'null', 'https://evil.p49.localhost', 'chrome-extension://abc', 'http://localhost.evil.example', 'http://pinokio.co']) {
      const answer = await ask('/restart', { method: 'POST', headers: { ...who, origin } })
      assert.deepEqual([answer.status, answer.headers['access-control-allow-origin']], [403, undefined], origin)
      assert.equal((await ask('/restart', { method: 'OPTIONS', headers: { ...who, origin, 'access-control-request-method': 'POST' } })).status, 403)
      assert.equal(await socket({ ...who, origin }), false, origin)
    }
    // an image or script tag, which sends no Origin
    assert.equal((await ask('/pinokio/info', { headers: { ...who, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors' } })).status, 403)
  }
})

test('a link on another website opens a question first, not the page', async (t) => {
  const { ask } = await setup(t)
  for (const url of [
    '/shell/x?message=calc&path=%2F', '/?page=/shell/x', '/run/api/app/start.js', '/home?mode=terminals', '/home?mode=download&mode=create', '/home?uri=x',
    '/pinokio/download?uri=x&path=tasks', '/home?mode=download&uri=x&path=tasks',
  ]) {
    const answer = await ask(url, { headers: visit({ referer: 'https://evil.example/' }) })
    assert.equal(answer.status, 403, url)
    assert.match(answer.text, /Open this page in Pinokio\?/)
    assert.match(answer.headers['content-security-policy'], /^frame-ancestors 'self'/)
    assert.ok(answer.text.includes(`href="${url.replace(/&/g, '&amp;')}"`), url)
  }
  const nasty = await ask('/x?"><script>alert(1)</script>', { headers: visit() })
  assert.equal(nasty.text.includes('<script>'), false)
  // the start page, the way back from a login elsewhere, and install links, which ask by themselves
  for (const url of ['/', '/home', '/connect/x?code=1', '/pinokio/download?uri=x&branch=y', '/home?mode=download&uri=x']) {
    assert.equal((await ask(url, { headers: visit() })).status, 200, url)
  }
})

test('a website whose name leads to this computer gets the code page', async (t) => {
  const { ask, socket, port } = await setup(t)
  const headers = { host: `evil.example:${port}`, 'user-agent': CHROME }
  assert.equal((await ask('/pinokio/info', { headers: { ...headers, 'sec-fetch-site': 'same-origin' } })).status, 401)
  assert.equal((await ask('/restart', { method: 'POST', headers: { ...headers, origin: `http://evil.example:${port}` } })).status, 401)
  assert.equal(await socket({ ...headers, origin: `http://evil.example:${port}` }), false)
})

// ---- other devices ----------------------------------------------------------

test('without Home Server other devices are not even connected', async (t) => {
  const { access, kernel } = await setup(t, { homeServer: false })
  const from = (remoteAddress, localAddress = '192.168.1.48') => access.accepts({ remoteAddress, localAddress })
  assert.deepEqual([from('192.168.1.9'), from('::ffff:192.168.1.9'), from('fe80::1'), from(undefined, undefined)], [false, false, false, false])
  assert.deepEqual([from('127.0.0.1'), from('::1'), from('::ffff:127.0.0.1'), from('::ffff:192.168.1.48')], [true, true, true, true])
  kernel.peer.peer_active = true
  assert.equal(from('192.168.1.9'), true)
  delete kernel.peer
  assert.equal(from('192.168.1.9'), false)
})

test('another device enters the code once', async (t) => {
  const { ask, socket, enter, access, saved } = await setup(t)
  const first = await ask('/p/app?x=1&y=2', { headers: device() })
  assert.equal(first.status, 401)
  assert.match(first.text, /Access code/)
  assert.ok(first.text.includes('name="next" value="/p/app?x=1&amp;y=2"'))
  assert.equal((await ask('/pinokio/info', { headers: device({ accept: '*/*' }) })).headers['content-type'].startsWith('application/json'), true)
  assert.equal(await socket(device()), false)

  assert.match(access.code(), /^[A-Z2-9]{4}-[A-Z2-9]{4}$/)
  const wrong = await enter('AAAA-AAAA')
  assert.deepEqual([wrong.status, wrong.headers['set-cookie']], [401, undefined])
  const right = await enter(` ${access.code().toLowerCase()} `, { next: '/p/app?x=1&y=2' })
  assert.deepEqual([right.status, right.headers.location], [303, '/p/app?x=1&y=2'])
  const [set] = right.headers['set-cookie']
  assert.match(set, /HttpOnly/)
  assert.match(set, /SameSite=Strict/)
  assert.doesNotMatch(set, /Secure/)
  assert.match((await enter(access.code(), { headers: device({ 'x-forwarded-proto': 'https' }) })).headers['set-cookie'][0], /Secure/)

  const signedIn = device({ cookie: `a=b; ${set.split(';')[0]}` })
  assert.equal((await ask('/p/app', { headers: signedIn })).text, 'PINOKIO')
  assert.equal(await socket({ ...signedIn, origin: 'http://192.168.1.48:42010' }), true)
  assert.equal((await ask('/', { headers: device({ cookie: `pinokio_access=${'0'.repeat(64)}` }) })).status, 401)

  // kept over a restart
  assert.equal(new Access({ kernel: { store: { get: (key) => saved[key] } } }).code(), access.code())
  // another code signs the devices with the old one out
  const old = access.code()
  access.setCode('my own code 2027')
  assert.equal(access.code(), 'MYOWNCODE2027')
  assert.equal((await ask('/p/app', { headers: signedIn })).status, 401)
  assert.equal((await enter(old)).status, 401)
  assert.equal((await enter('My-Own-Code-2027')).status, 303)
})

test('the code can not be guessed, and does not lead to another website', async (t) => {
  const { enter, access } = await setup(t)
  for (const next of ['//evil.example', '/\\evil.example', 'https://evil.example/', 'javascript:alert(1)', '/.//evil.example']) {
    assert.equal((await enter(access.code(), { next })).headers.location, '/', next)
  }
  for (let i = 0; i < 10; i += 1) assert.equal((await enter('WRONG')).status, 401)
  assert.equal((await enter(access.code())).status, 429)
  access.wrong.since -= 60001
  assert.equal((await enter(access.code())).status, 303)
})

test('a device can not pass for this computer or for Remote', async (t) => {
  const { ask } = await setup(t)
  const refused = async (headers) => assert.equal((await ask('/home', { headers })).status, 401, JSON.stringify(headers))
  await refused(device({ host: 'localhost:42000' }))
  await refused(device({ host: 'pinokio.localhost' }))
  await refused(device({ 'x-forwarded-for': '127.0.0.1, 192.168.1.9' }))
  await refused(device({ 'x-forwarded-for': '127.0.0.1' }))
  await refused(device({ 'x-forwarded-for': '' }))
  await refused(remote({ 'x-forwarded-for': '192.168.1.9' }))
  await refused(remote({ 'x-forwarded-for': '100.128.0.1' }))
  // through Home Server or local sharing, which pass on any Host
  await refused(remote({ 'x-pinokio-router': '1' }))
  await refused(remote({ host: 'other.tail1.ts.net' }))
  // cloudflared
  await refused(device({ host: 'a-b-c.trycloudflare.com', 'x-forwarded-for': '203.0.113.5' }))
})

test('the proxies of Pinokio say that they are one', async (t) => {
  const Lproxy = require('../kernel/lproxy')
  let headers
  const server = http.createServer((req, res) => { headers = req.headers; res.end() })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const lproxy = new Lproxy()
  const log = console.log
  console.log = () => {}
  t.after(() => { console.log = log; server.closeAllConnections(); server.close() })
  const target = `http://127.0.0.1:${server.address().port}`
  const url = new URL(await lproxy.start(target))
  t.after(() => lproxy.stop(target))
  await fetch(`http://127.0.0.1:${url.port}/`, { headers: { 'x-forwarded-for': '10.0.0.1' } })
  assert.match(headers['x-forwarded-for'], /^10\.0\.0\.1,(::ffff:)?127\.0\.0\.1$/)
  assert.equal(headers['x-pinokio-router'], '1')
  for (const file of ['common', 'connector', 'localhost_home_router']) {
    const source = fs.readFileSync(path.join(__dirname, `../kernel/router/${file}.js`), 'utf8')
    assert.match(source, /^\s*"X-Pinokio-Router": \["1"\]/m, file)
  }
})

// ---- Home Server: what another computer says about itself --------------------

test('another computer can not speak for this one', async () => {
  const peer = new PeerDiscovery({})
  peer.host = '192.168.1.48'
  peer.info = {}
  peer._refresh = async () => ({ host: '192.168.1.48', name: 'evil', rewrite_mapping: { x: {} } })
  await peer.refresh(['192.168.1.9'])
  await peer.refresh_host('192.168.1.10')
  assert.deepEqual(Object.entries(peer.info).map(([host, info]) => [host, info.host]), [['192.168.1.9', '192.168.1.9'], ['192.168.1.10', '192.168.1.10']])

  const served = []
  await Router.prototype.static.call({
    localhost_static_router: { handle() {} },
    peer_static_router: { handle: (entry) => served.push(entry) },
    kernel: { peer: { host: '192.168.1.48', info: { '192.168.1.9': { rewrite_mapping: { x: 'theirs' } }, '192.168.1.48': { rewrite_mapping: { x: 'ours' } } } } },
  })
  assert.deepEqual(served, ['ours'])
})

test('the server asks the guard before anything else', () => {
  const read = (name) => fs.readFileSync(path.join(__dirname, '../server', name), 'utf8')
  const server = read('index.js')
  const created = server.indexOf('this.app = express()')
  assert.equal(server.indexOf('this.app.use(', created), server.indexOf('this.app.use(this.access.routes())', created))
  assert.match(server, /this\.server\.on\("connection", \(socket\) => \{\s*if \(!this\.access\.accepts\(socket\)\) socket\.destroy\(\)/)
  assert.match(read('socket.js'), /verifyClient: \(\{ req \}\) => !access\.refusal\(req\)/)
})
