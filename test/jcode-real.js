// The AI Agent with the real jcode and a scripted model on this computer: what test/agents.test.js can
// not know. It downloads jcode (58 MB). Run it by hand before a new version of jcode goes in:
//   node test/jcode-real.js
const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const Store = require('../kernel/store')
const Agents = require('../server/lib/agents')

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const until = async (check, ms = 20_000) => { const end = Date.now() + ms; while (Date.now() < end) { if (check()) return; await wait(50) } assert.fail(`never happened: ${check}`) }
const textOf = (content) => (typeof content === 'string' ? content : (content || []).map((part) => part.text || '').join('\n'))

// The model calls the tool that the message names: "tool {json}". After the tool it says "over".
const seen = []
const model = http.createServer(async (request, response) => {
  let body = ''
  for await (const chunk of request) body += chunk
  if (request.url.endsWith('/models')) return response.end(JSON.stringify({ data: [{ id: 'scripted' }] }))
  const { messages, tools } = JSON.parse(body)
  seen.push({ messages, tools: (tools || []).map((tool) => tool.function.name) })
  const at = messages.findLastIndex((message) => message.role === 'user' && /(^|\n|\] )tool \{/.test(textOf(message.content)))
  const wanted = tools && /tool (\{.*\})/.exec(textOf((messages[at] || {}).content))
  const call = wanted && !messages.slice(at).some((message) => message.role === 'tool') ? JSON.parse(wanted[1]) : null
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  const send = (delta, finish = null) => response.write(`data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 1, model: 'scripted', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`)
  if (call) send({ role: 'assistant', tool_calls: [{ index: 0, id: `call_${seen.length}`, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.input) } }] })
  else send({ role: 'assistant', content: 'over' })
  send({}, call ? 'tool_calls' : 'stop')
  response.end('data: [DONE]\n\n')
})

async function main() {
  await new Promise((resolve) => model.listen(0, '127.0.0.1', resolve))
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jcode real ü '))
  const folder = path.join(root, 'project')
  fs.mkdirSync(folder)
  const kernel = { envs: { ...process.env }, store: Object.assign(Object.create(Store.prototype), { root }), which: () => process.execPath }
  const agents = new Agents({ kernel })
  const { jcode } = agents
  const place = { id: 'p1', project_id: 'p1', path: folder }
  const size = (name) => { try { return fs.statSync(path.join(folder, name)).size } catch (_) { return 0 } }
  const tick = (name) => `node -e "setInterval(()=>require('fs').appendFileSync('${name}','x'),200);setTimeout(()=>process.exit(),40000)"`
  const say = async (session, name, input, answer, files) => {
    await agents.prompt(agents.get(place, session.id), name ? `tool ${JSON.stringify({ name, input })}` : 'hello', files)
    const live = agents.live.get(session.id)
    if (answer !== undefined) {
      await until(() => agents.questions.size)
      agents.answer(session, [...agents.questions.keys()][0], answer)
    }
    return { live, over: () => until(() => live.status === 'ready') }
  }
  const check = (what) => console.log(`ok  ${what}`)
  try {
    jcode.install()
    await until(() => !jcode.job || jcode.job.error, 180_000)
    assert.equal(jcode.state().installError, '')
    assert.equal(jcode.state().installed, true)
    check('download, checksum, unpack')
    await assert.rejects(jcode.signIn({ provider: 'openai-compatible', address: 'http://127.0.0.1:9' }), /No answer/)
    await jcode.signIn({ provider: 'openai-compatible', address: `http://127.0.0.1:${model.address().port}/v1` })
    check('sign-in to a server')

    const session = agents.create(place)
    await (await say(session, 'write', { file_path: 'yes.txt', content: 'x' }, true)).over()
    await (await say(session, 'write', { file_path: 'no.txt', content: 'x' }, false)).over()
    await (await say(session, 'bash', { command: 'echo x > no.txt' }, false)).over()
    assert.deepEqual([size('yes.txt'), size('no.txt')], [1, 0])
    check('a change and a command wait for the answer')
    assert.deepEqual([...seen[0].tools].sort(), ['agentgrep', 'apply_patch', 'bash', 'batch', 'bg', 'edit', 'read', 'todo', 'webfetch', 'websearch', 'write'])
    check('only the chosen tools')

    const picture = await agents.attach(session, 'a.png', Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'))
    const note = await agents.attach(session, 'a.txt', Buffer.from('pomegranate'))
    await (await say(session, '', {}, undefined, [picture, note])).over()
    assert.ok(seen.some(({ messages }) => /image_url/.test(JSON.stringify(messages)) && /pomegranate/.test(JSON.stringify(messages))))
    check('the model gets a picture and a file')

    await say(session, 'bash', { command: tick('front') }, true)
    await until(() => size('front') > 2)
    await agents.stop(session)
    await (await say(session, 'bash', { command: tick('back'), run_in_background: true }, true)).over()
    await until(() => size('back') > 2)
    await agents.stop(session)
    const [front, back] = [size('front'), size('back')]
    await wait(1200)
    assert.deepEqual([size('front'), size('back')], [front, back])
    check('Stop ends a command, also one in the background')
    await (await say(session, '', {})).over()
    assert.ok(/yes\.txt/.test(JSON.stringify(seen.at(-1).messages)) || seen.slice(-3).some(({ messages }) => /yes\.txt/.test(JSON.stringify(messages))))
    check('after Stop it still knows the conversation')

    await say(session, 'write', { file_path: 'late.txt', content: 'x' })
    await until(() => agents.questions.size)
    await wait(5000)
    assert.equal(agents.live.get(session.id).status, 'waiting')
    process.kill(agents.live.get(session.id).agent.process.pid, 'SIGKILL')
    await until(() => agents.live.get(session.id).status === 'ready')
    await wait(1000)
    assert.equal(size('late.txt'), 0)
    check('it waits for a late answer, and a crash meanwhile is a no')

    const gate = jcode.gate
    jcode.gate = `${gate}-gone`
    await agents.stop(session)
    await (await say(session, 'write', { file_path: 'nobody.txt', content: 'x' })).over()
    jcode.gate = gate
    assert.equal(size('nobody.txt'), 0)
    check('when nobody can be asked, nothing is done')

    const other = agents.create(place)
    await say(session, 'bash', { command: tick('one') }, true).catch(() => {})
    await agents.stop(session)
    await say(session, 'bash', { command: tick('one') }, true)
    await say(other, 'bash', { command: tick('two') }, true)
    await until(() => size('one') > 2 && size('two') > 2)
    await agents.stop(session)
    const [one, two] = [size('one'), size('two')]
    await wait(1200)
    assert.equal(size('one'), one)
    assert.ok(size('two') > two)
    check('Stop in one session leaves the other alone')
  } finally {
    for (const live of agents.live.values()) await agents.end(live)
    model.closeAllConnections()
    model.close()
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 })
  }
}
main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1) })
