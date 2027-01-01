// People: who else may use this Pinokio, and what they may do.
//
//   admin       everything, like the owner of this computer
//   developer   the projects they were given: files, commands, terminals and workspaces;
//               the apps of My Apps they were given: start, stop and open
//   viewer      the same projects, to look at, and the same apps, to open while they run
//
// An admin is let through to all of Pinokio (access.js). For the others nothing is open but what
// may() and socketRequest() name, whatever pages or calls Pinokio gets later.
//
// This decides what a person can ask of Pinokio. It does not lock in the commands a developer runs:
// those run as the user of this computer and can read what that user can.
const crypto = require("crypto")
const fs = require("fs")
const path = require("path")
const Rules = require("./rules")

const STORE_KEY = "people"
const ROLES = ["admin", "developer", "viewer"]
const AUDIT_LIMIT = 1024 * 1024
const UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}"
const PROJECT_PATH = new RegExp(`^/projects/(${UUID})(?:/workspaces(?:/${UUID}(?:/(?:status|start|stop|delete|files))?)?)?$`)
const APP_PATH = /^\/projects\/apps\/([^/]+)\/(status|start|stop)$/
// The calls of the file editor. Which folder they are for is checked where they are answered: see folder()
const FILE_CALLS = new Set(["GET /api/files/list", "GET /api/files/read", "GET /api/files/search", "POST /api/files/save", "POST /api/files/delete", "POST /api/files/rename"])
const SHELL_PATH = new RegExp(`^/shell/workspace-(${UUID})(-terminal)?$`)
const SHELL_ID = new RegExp(`^shell/workspace-(${UUID})(-terminal)?\\?session=([\\w-]{8,64})$`)

const fail = (status, message) => Object.assign(new Error(message), { status })
const size = (value, most) => Math.min(Math.max(Math.trunc(Number(value)) || 0, 1), most)

class People {
  // newCode() gives { code, token }, see Access; changed(id) is told whose rights changed
  constructor({ kernel, newCode, changed = () => {} }) {
    this.kernel = kernel
    this.newCode = newCode
    this.changed = changed
    this.rules = null // rules.js, set by the server
  }

  // ---- the list --------------------------------------------------------------
  list() {
    const saved = this.kernel.store.get(STORE_KEY)
    return Array.isArray(saved) ? saved : []
  }
  get(id) {
    const person = this.list().find((item) => item.id === id)
    if (!person) throw fail(404, "This person is not on the list.")
    return person
  }
  save(people, id) {
    if (this.rules) this.rules.sync(people) // first: when it fails, nothing is saved
    this.kernel.store.set(STORE_KEY, people)
    this.changed(id)
  }
  // Somebody typed in a terminal. person is null for the owner
  typed(person, shell) {
    if (this.rules) this.rules.use(shell, person)
  }
  // What a form sends, checked. Without a rule in it, the rule stays as it is
  read({ name, role, projects, apps, rule } = {}, id) {
    const clean = typeof name === "string" ? name.trim().replace(/\s+/g, " ") : ""
    if (!clean || clean.length > 60) throw fail(400, "Enter a name of up to 60 characters.")
    if (clean.toLowerCase() === "super admin" || this.list().some((item) => item.id !== id && item.name.toLowerCase() === clean.toLowerCase())) throw fail(409, `${clean} is on the list already.`)
    if (!ROLES.includes(role)) throw fail(400, "Choose a role.")
    const text = typeof rule === "string" ? rule.replace(/\r\n?/g, "\n").trim() : undefined
    if (text && text.length > Rules.LIMIT) throw fail(400, `A rule can have ${Rules.LIMIT} characters.`)
    const known = (this.kernel.store.get("projects") || []).map((project) => project.id)
    return {
      name: clean,
      role,
      projects: known.filter((project) => Array.isArray(projects) && projects.includes(project)),
      apps: this.appNames().filter((app) => Array.isArray(apps) && apps.includes(app)),
      ...(text === undefined ? {} : { rule: text }),
    }
  }
  // An app has no id but the name of its folder
  appNames() {
    try { return fs.readdirSync(this.kernel.path("api")) } catch (_) { return [] }
  }
  add(input) {
    const person = { id: crypto.randomUUID(), ...this.read(input), ...this.newCode(), created_at: new Date().toISOString() }
    this.save([...this.list(), person], person.id)
    return person
  }
  update(id, input) {
    const person = { ...this.get(id), ...this.read(input, id) }
    this.save(this.list().map((item) => (item.id === id ? person : item)), id)
    return person
  }
  // Signs the person out everywhere
  renew(id) {
    const person = { ...this.get(id), ...this.newCode() }
    this.save(this.list().map((item) => (item.id === id ? person : item)), id)
    return person
  }
  remove(id) {
    const person = this.get(id)
    this.save(this.list().filter((item) => item.id !== id), id)
    return person
  }

  // ---- what developers and viewers may ask -------------------------------------
  has(person, projectId) {
    return person.projects.includes(projectId)
  }
  // Whoever was added before apps could be given has no list of them
  hasApp(person, app) {
    return (person.apps || []).includes(app)
  }
  // A workspace, or a project itself, by its id
  workspace(person, id) {
    const workspace = this.places().find((item) => item.id === id)
    return workspace && this.has(person, workspace.project_id) ? workspace : null
  }
  places() {
    return [
      ...(this.kernel.store.get("workspaces") || []),
      ...(this.kernel.store.get("projects") || []).map(({ id, path, command = "" }) => ({ id, project_id: id, path, command })),
    ]
  }
  // The folder of a project or workspace, if this is one; for a person only of the given projects
  folder(person, folder) {
    const key = (value) => (process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value))
    const place = this.places().find((item) => key(item.path) === key(folder) && (!person || (person.role === "developer" && this.has(person, item.project_id))))
    return place ? place.path : null
  }
  may(person, method, url) {
    if (url === "/projects" || url === "/xterm_config") return method === "GET"
    if (FILE_CALLS.has(`${method} ${url}`)) return person.role === "developer"
    const shell = SHELL_PATH.exec(url)
    if (shell) return method === "GET" && !!this.workspace(person, shell[1]) && (!shell[2] || person.role === "developer")
    const app = APP_PATH.exec(url)
    if (app) {
      let name
      try { name = decodeURIComponent(app[1]) } catch (_) { return false }
      return this.hasApp(person, name) && (app[2] === "status" ? method === "GET" : method === "POST" && person.role === "developer")
    }
    const project = PROJECT_PATH.exec(url)
    if (!project || !this.has(person, project[1])) return false
    if (person.role === "developer") return method === "GET" || method === "POST"
    return method === "GET" && !url.endsWith("/files")
  }
  // The page of a shell takes its folder, command and more from the address. Theirs are fixed.
  shellQuery(person, url, { session } = {}) {
    const [, id, terminal] = SHELL_PATH.exec(url)
    const workspace = this.workspace(person, id)
    if (typeof session !== "string" || !SHELL_ID.test(`shell/workspace-${id}${terminal || ""}?session=${session}`)) return null
    // it decodes them once more
    const folder = { session, path: encodeURIComponent(workspace.path) }
    return terminal ? { ...folder, input: "1" } : { ...folder, message: encodeURIComponent(workspace.command) }
  }
  // A message from a shell page, made anew from the parts that are allowed; null for all others.
  // { kill } asks to end that shell.
  socketRequest(person, request) {
    const wanted = request && (request.id || (request.params && request.params.id))
    const [, workspaceId, terminal, session] = SHELL_ID.exec(typeof wanted === "string" ? wanted : "") || []
    const workspace = workspaceId && this.workspace(person, workspaceId)
    if (!workspace || (!terminal && session !== workspace.id)) return null
    const id = wanted
    const method = "kernel.bin.exec"
    const developer = person.role === "developer"
    if (terminal && !developer) return null
    if (request.method === method && request.mode === "listen") return { id, method, mode: "listen" }
    if (!developer) return null
    if (request.method === method) {
      const client = { cols: size(request.client && request.client.cols, 1000), rows: size(request.client && request.client.rows, 1000) }
      if (terminal) return { id, method, mode: "run", path: workspace.path, input: true, client }
      return workspace.command ? { id, method, mode: "run", path: workspace.path, message: workspace.command, client } : null
    }
    if (request.method === "kernel.bin.shell_kill") return { kill: id }
    if (typeof request.key === "string") return { id, key: request.key, paste: request.paste === true }
    if (request.resize) return { id, resize: { cols: size(request.resize.cols, 1000), rows: size(request.resize.rows, 1000) } }
    return null
  }

  // ---- the log of who did what ---------------------------------------------------
  auditFile() {
    return path.join(this.kernel.store.root, "audit.log")
  }
  audit(who, what) {
    try {
      const file = this.auditFile()
      if (fs.existsSync(file) && fs.statSync(file).size > AUDIT_LIMIT) fs.renameSync(file, `${file}.old`)
      fs.appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), who, what: String(what).slice(0, 300) })}\n`)
    } catch (error) {
      console.error("[people] the audit log can't be written:", error.message)
    }
  }
  // the newest first
  recent(count = 50) {
    let lines = []
    try { lines = fs.readFileSync(this.auditFile(), "utf8").split("\n").filter(Boolean).slice(-count) } catch (_) {}
    return lines.reverse().flatMap((line) => { try { return [JSON.parse(line)] } catch (_) { return [] } })
  }
}

module.exports = People
module.exports.ROLES = ROLES
