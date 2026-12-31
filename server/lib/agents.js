// The AI Agent's sessions: conversations about a project's folder, or that of a workspace.
//
// Each open session has a jcode of its own (jcode.js). Stop ends that jcode with everything it runs,
// also what it put in the background; the next message starts it again where it was.
//
// In ~/.pinokio/agents:
//   sessions.json         the list: { id, project_id, workspace_id, folder, title, agent_id, mode, ... }
//   sessions/<id>.jsonl   what the page shows of it, one event a line
//   files/<id>/           what the user attached
//
// Before a tool runs, jcode asks decide(). An operation waits until the user has answered on a page.
// No answer, an error or Stop is a no.
const crypto = require("crypto")
const fs = require("fs")
const path = require("path")
const { createPatch } = require("diff")
const escapeHtml = require("escape-html")
const { isBinaryFileSync } = require("isbinaryfile")
const marked = require("marked")
const Jcode = require("./jcode")
const { fail, text } = require("./projects")

const MODES = {
  ask: "Ask before changes",
  edits: "Accept edits",
  full: "Don't ask",
}
const MESSAGE_LIMIT = 30_000
const OUTPUT_LIMIT = 20_000
const DIFF_LINES = 400
const IMAGE_LIMIT = 5 * 1024 * 1024
const EMBED_LIMIT = 200 * 1024
const IMAGES = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" }
const KEPT = new Set(["user", "message", "tool", "note", "error"])

// Nothing an agent writes is trusted: no HTML of its own, links only to the web, no pictures
const renderer = new marked.Renderer()
renderer.html = (html) => escapeHtml(html)
renderer.link = (href, title, label) => (/^https?:\/\//i.test(href || "") ? `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${label}</a>` : label)
renderer.image = (href, title, label) => escapeHtml(label || "")
const markdown = (value) => marked.parse(value, { renderer, mangle: false, headerIds: false })

const cut = (value, limit = OUTPUT_LIMIT) => (value.length > limit ? `${value.slice(0, limit)}\n… ${value.length - limit} more characters` : value)
const isWithin = (folder, file) => {
  const place = path.relative(folder, file)
  return !place || (!place.startsWith("..") && !path.isAbsolute(place))
}
// Where a path really leads: a link in the folder can point out of it. The file may not be there yet.
function realPlace(file) {
  let rest = ""
  for (let place = file; ; place = path.dirname(place)) {
    try { return path.join(fs.realpathSync.native(place), rest) } catch (_) {}
    if (path.dirname(place) === place) return file
    rest = path.join(path.basename(place), rest)
  }
}

class Agents {
  constructor({ kernel, jcode = new Jcode({ kernel }) }) {
    this.jcode = jcode
    this.root = path.join(kernel.store.root, "agents")
    this.live = new Map() // id -> what is only known while Pinokio runs
    this.questions = new Map()
    this.watchers = new Set() // (live, event) for every event of every session: Telegram
    // sessions that wait start again with the new provider
    jcode.providerChanged = () => { for (const live of this.live.values()) if (live.status === "ready") this.end(live).catch(() => {}) }
  }

  // ---- the list ------------------------------------------------------------------
  saved() {
    try { return JSON.parse(fs.readFileSync(path.join(this.root, "sessions.json"), "utf8")) } catch (error) {
      if (error.code === "ENOENT") return []
      throw fail(500, `The list of sessions can't be read: ${error.message}`) // and must not be replaced by an empty one
    }
  }
  save(sessions) {
    fs.mkdirSync(this.root, { recursive: true })
    const file = path.join(this.root, "sessions.json")
    fs.writeFileSync(`${file}.new`, JSON.stringify(sessions, null, 2))
    fs.renameSync(`${file}.new`, file)
  }
  change(id, values) {
    this.save(this.saved().map((item) => (item.id === id ? { ...item, ...values } : item)))
  }
  of(place) {
    return this.saved().filter((item) => item.project_id === place.project_id && item.workspace_id === place.id)
  }
  list(place) {
    return this.of(place).filter((item) => item.title).sort((a, b) => b.last_used_at.localeCompare(a.last_used_at))
      .map(({ id, title, last_used_at }) => ({ id, title, last_used_at, status: this.live.has(id) ? this.live.get(id).status : "ready" }))
  }
  get(place, id) {
    const session = this.of(place).find((item) => item.id === id)
    if (!session) throw fail(404, "This session is not known.")
    return session
  }
  // How many work right now: an update of Pinokio waits for them
  busy() {
    return [...this.live.values()].filter((item) => item.status !== "ready").length
  }
  create(place) {
    const now = new Date().toISOString()
    const session = { id: crypto.randomUUID(), project_id: place.project_id, workspace_id: place.id, folder: place.path, title: "", agent_id: "", mode: "ask", model: "", created_at: now, last_used_at: now }
    // those that were opened and never used
    this.save([...this.saved().filter((item) => item.title || this.live.has(item.id)), session])
    return session
  }
  async remove(place, id) {
    const session = this.get(place, id)
    await this.end(this.open(session))
    this.live.delete(id)
    this.save(this.saved().filter((item) => item.id !== id))
    await Promise.all([
      fs.promises.rm(this.logFile(id), { force: true }),
      fs.promises.rm(this.folderOf(id), { recursive: true, force: true }),
      this.jcode.forget(session.agent_id),
    ])
  }

  // ---- what the page shows -----------------------------------------------------------
  logFile(id) { return path.join(this.root, "sessions", `${id}.jsonl`) }
  folderOf(id) { return path.join(this.root, "files", id) }
  open(session) {
    let live = this.live.get(session.id)
    if (!live) {
      let lines = []
      try { lines = fs.readFileSync(this.logFile(session.id), "utf8").split("\n").filter(Boolean) } catch (_) {}
      const events = lines.flatMap((line) => { try { return [JSON.parse(line)] } catch (_) { return [] } }).map((event, index) => ({ ...event, n: index + 1 }))
      live = { id: session.id, folder: session.folder, status: "ready", events, count: events.length, listeners: new Set(), tools: new Map(), options: [] }
      this.live.set(session.id, live)
    }
    return live
  }
  tell(live, type, data = {}) {
    const event = { n: (live.count += 1), type, ...data }
    // A page that comes later needs the last state of a thing only, in its old place
    const old = live.events.findIndex((item) => (type === "status" || type === "options" ? item.type === type : (type === "tool" || type === "ask") && item.type === type && item.id === data.id))
    if (type === "message") live.events = live.events.filter((item) => !(item.type === "delta" && item.id === data.id))
    if (old >= 0) live.events[old] = event
    else live.events.push(event)
    if (KEPT.has(type) && (type !== "tool" || ["completed", "failed"].includes(data.status))) {
      fs.mkdirSync(path.join(this.root, "sessions"), { recursive: true })
      const { n, ...kept } = event
      fs.appendFileSync(this.logFile(live.id), `${JSON.stringify(kept)}\n`)
    }
    for (const listener of live.listeners) listener(event)
    // what fails there never stops the agent
    for (const watch of this.watchers) try { watch(live, event) } catch (_) {}
  }
  status(live, status) {
    live.status = status
    this.tell(live, "status", { status })
  }
  // since: the number of the last event the page has; a page that was away gets the rest
  listen(session, since, listener) {
    const live = this.open(session)
    const from = since > live.count ? 0 : since // Pinokio was restarted in between
    for (const event of live.events) if (event.n > from) listener(event)
    live.listeners.add(listener)
    return () => live.listeners.delete(listener)
  }

  // ---- what the agent reports ----------------------------------------------------------
  hear(live, update) {
    if (live.loading) return
    const kind = update.sessionUpdate
    if (kind === "agent_message_chunk" && update.content && update.content.type === "text") {
      if (!live.message) live.message = { id: crypto.randomUUID(), text: "" }
      live.message.text += update.content.text
      this.tell(live, "delta", { id: live.message.id, text: update.content.text })
    } else if (kind === "tool_call" || kind === "tool_call_update") {
      this.finishMessage(live)
      const tool = { ...live.tools.get(update.toolCallId), ...Object.fromEntries(Object.entries(update).filter(([, value]) => value !== null && value !== undefined)) }
      live.tools.set(update.toolCallId, tool)
      this.tell(live, "tool", { id: update.toolCallId, ...this.describe(live, tool) })
    } else if (kind === "config_option_update") this.setOptions(live, update.configOptions)
  }
  finishMessage(live) {
    if (!live.message) return
    const { id, text: said } = live.message
    live.message = null
    if (said.trim()) this.tell(live, "message", { id, html: markdown(said) })
  }
  short(live, file) {
    const full = path.resolve(live.folder, file)
    return (isWithin(live.folder, full) ? path.relative(live.folder, full) || "." : full).replaceAll("\\", "/")
  }
  // One line about a tool, for its card and for the question
  title(live, tool, input) {
    const file = input.file_path || input.path
    if (typeof input.command === "string") return input.command
    if (typeof file === "string") return this.short(live, file)
    return text(input.query || input.pattern || input.url || input.action) || tool
  }
  describe(live, { title, kind, status, rawInput, content }) {
    const input = rawInput && typeof rawInput === "object" ? rawInput : {}
    let output = (content || []).filter((item) => item.type === "content" && item.content.type === "text").map((item) => item.content.text).join("\n")
    const patch = /(?:\n|^)(?:File diff:\n)?```diff\n([\s\S]*?)\n?```\n?/.exec(output)
    if (patch) output = output.slice(0, patch.index)
    const isEdit = kind === "edit"
    return {
      title: cut(this.title(live, title || "Tool", input), 300),
      kind: kind || "other",
      status: status === "in_progress" ? "running" : status || "pending",
      output: isEdit && patch ? "" : cut(output.replace(/^\[tool timing:[^\]]*\]\s*/, "").trim()),
      diff: patch ? linesOf(patch[1]) : [],
    }
  }
  setOptions(live, options) {
    live.options = (options || []).filter((option) => option.type === "select").map(({ id, name, category, currentValue, options: values }) => ({
      id, name, category, value: currentValue, values: (values || []).flatMap((item) => item.options || item).map((item) => ({ value: item.value, name: item.name || item.value })),
    }))
    this.tell(live, "options", { options: live.options })
  }

  // ---- permission -----------------------------------------------------------------------
  // "allow", or a sentence for the agent that says why not
  async decide(live, tool, input) {
    if (live.stopping) return "The user stopped the agent."
    const mode = (this.saved().find((item) => item.id === live.id) || {}).mode
    const file = input.file_path || input.path
    const place = realPlace(path.resolve(live.folder, typeof file === "string" ? file : "."))
    const inside = isWithin(realPlace(live.folder), place)
    if (["todo", "batch", "bg"].includes(tool)) return "allow" // batch: each tool in it is asked by itself
    if (["read", "agentgrep"].includes(tool) && (inside || isWithin(this.folderOf(live.id), place))) return "allow"
    if (mode === "full") return "allow"
    // hooks and settings in .git run as programs
    if (mode === "edits" && ["write", "edit"].includes(tool) && inside && !/(^|[\\/])\.git([\\/]|$)/i.test(place)) return "allow"
    return (await this.ask(live, tool, input)) ? "allow" : "The user refused this. Ask what to do instead."
  }
  ask(live, tool, input) {
    this.finishMessage(live)
    const id = crypto.randomUUID()
    const kind = { bash: "execute", write: "edit", edit: "edit", apply_patch: "edit", read: "read", agentgrep: "search" }[tool] || (/^web/.test(tool) ? "fetch" : "other")
    const question = { id, kind, title: cut(this.title(live, tool, input), 4000), diff: kind === "edit" ? this.preview(live, tool, input) : [] }
    return new Promise((resolve) => {
      const close = (outcome) => {
        if (!this.questions.delete(id)) return
        this.tell(live, "ask", { ...question, outcome })
        if (live.status === "waiting" && ![...this.questions.values()].some((item) => item.live === live)) this.status(live, "working")
        resolve(outcome === "allowed")
      }
      this.questions.set(id, { live, close })
      this.tell(live, "ask", question)
      this.status(live, "waiting")
    })
  }
  // What a change would do, before it is made
  preview(live, tool, { file_path: file, content, old_string: from, new_string: to, replace_all: all, patch_text: patch, patch: other }) {
    if (tool === "apply_patch") return linesOf(String(patch || other || ""))
    if (typeof file !== "string") return []
    let before = ""
    try {
      const place = path.resolve(live.folder, file)
      if (fs.statSync(place).size < 1024 * 1024) before = fs.readFileSync(place, "utf8")
    } catch (_) {} // a new file
    if (tool === "write") return linesOf(createPatch("", before, String(content || ""), "", "", { context: 2 }))
    if (typeof from !== "string" || typeof to !== "string") return []
    if (!before.includes(from)) return linesOf(createPatch("", from, to, "", "", { context: 2 }))
    const after = all ? before.split(from).join(to) : before.replace(from, () => to)
    return linesOf(createPatch("", before, after, "", "", { context: 2 }))
  }
  answer(session, id, allow) {
    const question = this.questions.get(id)
    if (!question || question.live.id !== session.id) throw fail(409, "This question is no longer open.")
    question.close(allow === true ? "allowed" : "denied")
  }
  refuseAll(live, outcome) {
    for (const question of [...this.questions.values()]) if (question.live === live) question.close(outcome)
  }

  // ---- files -----------------------------------------------------------------------------
  async attach(session, name, data) {
    if (!Buffer.isBuffer(data) || !data.length) throw fail(400, "This file is empty.")
    const clean = path.basename(text(name)).replace(/[^\p{L}\p{N} ._()-]+/gu, "_").slice(-100) || "file"
    const type = IMAGES[path.extname(clean).toLowerCase()]
    const file = {
      id: `${crypto.randomUUID().slice(0, 8)}-${clean}`,
      name: clean,
      size: data.length,
      kind: type && data.length <= IMAGE_LIMIT ? "image" : data.length <= EMBED_LIMIT && !isBinaryFileSync(data) ? "text" : "file",
    }
    await fs.promises.mkdir(this.folderOf(session.id), { recursive: true })
    await fs.promises.writeFile(path.join(this.folderOf(session.id), file.id), data)
    return file
  }
  // { path, type, name }; type only for pictures, which a page may show
  file(session, id) {
    const place = path.join(this.folderOf(session.id), path.basename(text(id)))
    if (!text(id) || !fs.existsSync(place) || !fs.statSync(place).isFile()) throw fail(404, "This file is not here.")
    return { path: place, name: path.basename(place).slice(9), type: IMAGES[path.extname(place).toLowerCase()] || "" }
  }
  // Pictures and short texts go to the model with the message; it reads the others from the disk
  content(session, message, files) {
    const parts = []
    const onDisk = []
    for (const file of files) {
      const { path: place, type, name } = this.file(session, file.id)
      if (file.kind === "image") parts.push({ type: "image", mimeType: type, data: fs.readFileSync(place).toString("base64") })
      else if (file.kind === "text") parts.push({ type: "resource", resource: { uri: `file:///${encodeURIComponent(name)}`, mimeType: "text/plain", text: fs.readFileSync(place, "utf8") } })
      else onDisk.push(`Attached file: ${place}`)
    }
    return [{ type: "text", text: [message || "See the attached files.", ...onDisk].join("\n\n") }, ...parts]
  }

  // ---- a turn -------------------------------------------------------------------------------
  // What has to happen first: null, or { trust } with the programs the repository would start
  blocked(session) {
    const live = this.open(session)
    if (live.agent) return null
    const starters = this.jcode.starters(session.folder)
    if (!starters || (this.jcode.settings().trusted || []).includes(starters.hash)) return null
    return { trust: starters }
  }
  trust(session, hash) {
    const starters = this.jcode.starters(session.folder)
    if (!starters || starters.hash !== hash) throw fail(409, "These programs have changed. Look at them again.")
    this.jcode.save({ trusted: [...new Set([...(this.jcode.settings().trusted || []), hash])] })
  }
  // The jcode of a session, started when it is needed
  ready(session) {
    const live = this.open(session)
    if (!live.starting) {
      live.starting = (async () => {
        const blocked = this.blocked(session)
        if (blocked) throw Object.assign(fail(409, "This project wants to start programs of its own."), blocked)
        const agent = await this.jcode.start({ folder: session.folder, ask: (tool, input) => this.decide(live, tool, input), onUpdate: (update) => this.hear(live, update) })
        agent.exited.then(() => {
          if (live.agent !== agent) return
          live.agent = live.starting = null
          this.refuseAll(live, "cancelled")
        })
        try {
          const { agent_id: agentId, model } = this.saved().find((item) => item.id === session.id) || {}
          const params = { cwd: session.folder, mcpServers: [] }
          live.loading = true
          const opened = agentId ? await agent.request("session/resume", { ...params, sessionId: agentId }) : await agent.request("session/new", params)
          live.loading = false
          live.agentId = agentId || opened.sessionId
          if (!agentId) this.change(session.id, { agent_id: live.agentId })
          live.agent = agent
          this.setOptions(live, opened.configOptions)
          const choice = live.options.find((option) => option.category === "model")
          if (model && choice && choice.value !== model && choice.values.some((item) => item.value === model)) await this.setOption(session, choice.id, model)
          return agent
        } catch (error) {
          live.loading = false
          await agent.end(0)
          throw error
        }
      })().catch((error) => { live.starting = null; throw error })
    }
    return live.starting
  }
  async setOption(session, id, value) {
    const live = this.open(session)
    const agent = live.agent || await this.ready(session)
    const option = live.options.find((item) => item.id === id)
    if (!option || !option.values.some((item) => item.value === value)) throw fail(400, "This is not one of the choices.")
    const { configOptions } = await agent.request("session/set_config_option", { sessionId: live.agentId, configId: id, value })
    if (configOptions) this.setOptions(live, configOptions)
    if (option.category === "model") this.change(session.id, { model: value })
  }
  setMode(session, mode) {
    if (!Object.hasOwn(MODES, mode)) throw fail(400, "This is not one of the choices.")
    this.change(session.id, { mode })
  }
  async prompt(session, input, files) {
    const message = text(input)
    const attached = (Array.isArray(files) ? files : []).slice(0, 20).map((file) => ({ id: String(file.id), name: String(file.name), kind: String(file.kind) }))
    if (!message && !attached.length) throw fail(400, "Enter a message.")
    if (message.length > MESSAGE_LIMIT) throw fail(400, `A message can have ${MESSAGE_LIMIT} characters. Attach a longer text as a file.`)
    const live = this.open(session)
    if (live.status !== "ready") throw fail(409, "The agent is still at work.")
    const content = this.content(session, message, attached) // before anything is shown: a file can be gone
    const blocked = this.blocked(session)
    if (blocked) throw Object.assign(fail(409, "This project wants to start programs of its own."), blocked)
    const title = session.title || (message || attached[0].name).replace(/\s+/g, " ").slice(0, 80)
    this.change(session.id, { title, last_used_at: new Date().toISOString() })
    this.tell(live, "user", { text: message, files: attached })
    this.status(live, "working")
    live.turn = (async () => {
      const agent = await this.ready(session)
      const { stopReason } = await agent.request("session/prompt", { sessionId: live.agentId, prompt: content }, 0)
      this.finishMessage(live)
      if (!live.stopping && stopReason && !["end_turn", "cancelled"].includes(stopReason)) this.tell(live, "note", { text: `The agent stopped early (${stopReason.replaceAll("_", " ")}).` })
    })().catch((error) => {
      this.finishMessage(live)
      if (!live.stopping) this.tell(live, "error", { text: error.message })
    }).then(() => {
      for (const [id, tool] of live.tools) if (!["completed", "failed"].includes(tool.status)) this.tell(live, "tool", { id, ...this.describe(live, { ...tool, status: "failed" }) })
      live.tools.clear()
      if (!live.stopping) this.status(live, "ready")
    })
  }

  // ---- stop -----------------------------------------------------------------------------------
  async stop(session) {
    const live = this.open(session)
    if (live.stopping || (live.status === "ready" && !live.agent)) return
    const wasWorking = live.status !== "ready"
    live.stopping = true
    this.status(live, "stopping")
    try {
      await this.end(live)
      this.tell(live, "note", { text: wasWorking ? "Stopped. Everything the agent was running has ended." : "Everything the agent left running has ended." })
    } finally {
      live.stopping = false
      this.status(live, "ready")
    }
  }
  // Lets go of the agent first: a message that comes meanwhile starts a new one
  async end(live) {
    this.refuseAll(live, "cancelled")
    const { starting, turn } = live
    live.agent = live.starting = null
    const agent = await Promise.resolve(starting).catch(() => null)
    if (agent) {
      agent.notify("session/cancel", { sessionId: live.agentId }) // so that it saves the turn as it is
      await Promise.race([turn, new Promise((resolve) => setTimeout(resolve, 1500))])
      await agent.end()
    }
    await turn
  }
}

const linesOf = (patch) => patch.split("\n").filter((line) => line && !/^(Index:|={5,}|--- |\+\+\+ |\\ )/.test(line)).slice(0, DIFF_LINES)

module.exports = Agents
module.exports.MODES = MODES
