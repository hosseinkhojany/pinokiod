// The AI Agent of a project (server/lib/agents.js), below /projects/:id/workspaces/:workspace/agent.
// The id of the project itself in place of :workspace means its own folder.
//
//   GET  /                              the page
//   GET  /state                         { ok, setup, sessions, modes }
//   POST /setup/install                 gets jcode; /state tells how it goes
//   POST /setup/sign-in                 { provider, key, address }; /state has the code to enter, if there is one
//   POST /setup/cancel
//   POST /sessions                      -> { ok, session }
//   GET  /sessions/:session             { ok, session, trust }
//   GET  /sessions/:session/events      what happens in it, as server-sent events
//   POST /sessions/:session/message     { text, files }; 409 with { trust } when the project starts programs
//   POST /sessions/:session/trust       { hash }
//   POST /sessions/:session/stop        answers when nothing of it runs any more
//   POST /sessions/:session/answer      { question, allow }
//   POST /sessions/:session/option      { id, value }: the model and such; { mode }: when it asks
//   POST /sessions/:session/delete
//   PUT  /sessions/:session/files?name= the file itself -> { ok, file }
//   GET  /sessions/:session/files/:file
//
// GET /agents/busy tells an update of Pinokio whether to wait.
//
// Whoever gets here can have commands run, as with a terminal. Developers and viewers can't:
// People.may() (server/lib/people.js) does not name these.
const express = require("express")
const Agents = require("../lib/agents")
const Projects = require("../lib/projects")
const Workspaces = require("../lib/workspaces")
const { ownPagesOnly } = require("../lib/access")

const FILE_LIMIT = "25mb"

module.exports = function registerAgentRoutes(app, { kernel, audit = () => {}, getPageContext = () => ({}), projects = new Projects({ kernel }), workspaces = new Workspaces({ kernel, projects }), agents = new Agents({ kernel }) }) {
  const router = express.Router({ mergeParams: true })
  const json = (fn) => async (req, res) => {
    try {
      res.json({ ok: true, ...(await fn(req)) })
    } catch (error) {
      res.status(error.status || 500).json({ ok: false, error: error.message, trust: error.trust })
    }
  }
  const project = (req) => projects.get(req.params.id)
  const place = (req) => {
    const { id, workspace } = req.params
    return workspace === id ? { ...project(req), project_id: id } : workspaces.get(id, workspace)
  }
  const session = (req) => agents.get(place(req), req.params.session)

  router.use(ownPagesOnly, (req, res, next) => (req.person ? res.status(403).json({ ok: false, error: "You have no access to this." }) : next()))

  router.get("/", async (req, res, next) => {
    try {
      const folder = place(req)
      const { branch, missing } = await projects.describe(folder)
      res.render("agent", { ...getPageContext(req), project: project(req), workspace: folder.id === req.params.id ? null : folder, folder: folder.path, branch, missing })
    } catch (error) {
      if (error.status) return res.status(error.status).send(error.message)
      next(error)
    }
  })
  router.get("/state", json((req) => ({ setup: agents.jcode.state(), sessions: agents.list(place(req)), modes: Agents.MODES })))
  router.post("/setup/install", json(() => agents.jcode.install()))
  router.post("/setup/sign-in", json(async (req) => {
    await agents.jcode.signIn(req.body)
    audit(req, "signed the AI Agent in to a model")
  }))
  router.post("/setup/cancel", json(() => agents.jcode.cancelSignIn()))

  router.post("/sessions", json((req) => ({ session: { id: agents.create(place(req)).id } })))
  router.get("/sessions/:session", json((req) => {
    const { id, title, mode, model } = session(req)
    return { session: { id, title, mode, model }, ...agents.blocked(session(req)) }
  }))
  router.get("/sessions/:session/events", (req, res) => {
    let found
    try { found = session(req) } catch (error) { return res.status(404).end() }
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive" })
    const since = Number(req.get("Last-Event-ID")) || 0
    const stop = agents.listen(found, since, (event) => res.write(`id: ${event.n}\ndata: ${JSON.stringify(event)}\n\n`))
    const beat = setInterval(() => res.write(": still here\n\n"), 20_000)
    req.on("close", () => {
      stop()
      clearInterval(beat)
    })
  })
  router.post("/sessions/:session/message", json(async (req) => {
    await agents.prompt(session(req), req.body.text, req.body.files)
    audit(req, `asked the AI Agent in ${project(req).name}`)
  }))
  router.post("/sessions/:session/start", json(async (req) => { await agents.ready(session(req)) }))
  router.post("/sessions/:session/trust", json((req) => {
    agents.trust(session(req), req.body.hash)
    audit(req, `let ${project(req).name} start its programs with the AI Agent`)
  }))
  router.post("/sessions/:session/stop", json((req) => agents.stop(session(req))))
  router.post("/sessions/:session/answer", json((req) => {
    agents.answer(session(req), req.body.question, req.body.allow)
    audit(req, `${req.body.allow === true ? "allowed" : "refused"} the AI Agent something in ${project(req).name}`)
  }))
  router.post("/sessions/:session/option", json(async (req) => {
    if (req.body.mode === undefined) return agents.setOption(session(req), req.body.id, req.body.value)
    agents.setMode(session(req), req.body.mode)
    audit(req, `set the AI Agent in ${project(req).name} to: ${Agents.MODES[req.body.mode]}`)
  }))
  router.post("/sessions/:session/delete", json((req) => agents.remove(place(req), req.params.session)))
  router.put("/sessions/:session/files", express.raw({ type: () => true, limit: FILE_LIMIT }), json(async (req) => ({ file: await agents.attach(session(req), req.query.name, req.body) })))
  router.get("/sessions/:session/files/:file", (req, res) => {
    try {
      const { path: file, type, name } = agents.file(session(req), req.params.file)
      res.set({ "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'; sandbox" })
      if (type) return res.type(type).sendFile(file)
      res.download(file, name)
    } catch (error) {
      res.status(error.status || 500).send(error.message)
    }
  })
  // a file that is too large
  router.use((error, req, res, next) => (error.type === "entity.too.large" ? res.status(413).json({ ok: false, error: `A file can have ${FILE_LIMIT.toUpperCase()}.` }) : next(error)))

  app.get("/agents/busy", ownPagesOnly, (req, res) => res.json({ ok: true, busy: agents.busy() }))
  app.use("/projects/:id/workspaces/:workspace/agent", router)
}
