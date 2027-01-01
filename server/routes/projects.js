// Projects: open a folder of this computer or clone a Git repository (server/lib/projects.js).
//
//   GET  /projects                    the list; ?add=1 opens the Open / Clone dialog
//   GET  /projects/:id                one project
//   GET  /projects/folders?path=      { path, parent, items: [{ name, path, folder }], more }, to pick a folder
//   POST /projects/open               { path }               -> { ok, project }
//   POST /projects/clone              { url, parent, name }  -> { ok, job }
//   GET  /projects/clone/:job         { ok, status, progress, error, project }
//   POST /projects/clone/:job/cancel
//   POST /projects/:id/reveal         shows the folder in the file manager
//   POST /projects/:id/remove         takes it off the list; the folder stays
//
// and its workspaces (server/lib/workspaces.js), below /projects/:id/workspaces. The id of the project
// itself in place of :workspace means its own folder:
//   POST /                            { branch }   -> { ok, workspace }
//   GET  /:workspace                  one workspace
//   GET  /:workspace/status           { ok, workspace: { running, terminals, ... } }
//   POST /:workspace/start            { command }  -> { ok, workspace }
//   POST /:workspace/stop             ends everything that runs in it
//   GET  /:workspace/files            the file editor (server/routes/files.js) for its folder
//   POST /:workspace/reveal
//   POST /:workspace/delete           { force }; 409 with { changes } when work would be lost
//
// and the apps of My Apps that a developer or viewer was given, by the name of their folder. The
// list shows them to that person below the projects:
//   GET  /projects/apps/:app/status   { ok, app: { name, running, ready, url, ... } }
//   POST /projects/apps/:app/start    { href }  -> { ok, app, menu }; menu, to choose an href from,
//                                     when the app does not say what to start
//   POST /projects/apps/:app/stop     -> { ok, app }
//
// They answer Pinokio's own pages only, reads included: the server lets every website read its
// answers (CORS), and these name folders of this computer.
const path = require("path")
const express = require("express")
const Projects = require("../lib/projects")
const Workspaces = require("../lib/workspaces")
const { ownPagesOnly } = require("../lib/access")

// req.person is a developer or viewer (server/lib/people.js), who was already checked: this only
// leaves out what they can not use. It is not there for everybody else.
// `apps` is { describe(id, source), start(id, href), stop(id) }, from server/index.js.
module.exports = function registerProjectRoutes(app, { kernel, apps, audit = () => {}, getPageContext = () => ({}), projects = new Projects({ kernel }), workspaces = new Workspaces({ kernel, projects }) }) {
  const router = express.Router()
  // `did` is what the log says about it
  const json = (fn, did) => async (req, res) => {
    try {
      const about = did && target(req)
      const answer = await fn(req)
      if (did) audit(req, `${did} ${about || (answer && (answer.project || {}).name) || ""}`.trim())
      res.json({ ok: true, ...answer })
    } catch (error) {
      res.status(error.status || 500).json({ ok: false, error: error.message, changes: error.changes })
    }
  }

  // "shop" or "shop, workspace feature/cart"
  const target = (req) => {
    const project = projects.list().find((item) => item.id === req.params.id)
    const workspace = workspaces.list().find((item) => item.id === req.params.workspace)
    return [project && project.name, workspace ? `workspace ${workspace.branch}` : req.body && req.body.branch && `workspace ${req.body.branch}`].filter(Boolean).join(", ")
  }
  router.use(ownPagesOnly)

  router.get("/", async (req, res, next) => {
    if (!kernel.homedir) return res.redirect("/home?mode=settings")
    try {
      const mine = projects.list().filter((project) => !req.person || req.person.projects.includes(project.id))
      const items = await Promise.all(mine.map((project) => projects.describe(project)))
      const given = await Promise.all(((req.person && req.person.apps) || []).map((id) => apps.describe(id, req.$source)))
      res.render("projects", { ...getPageContext(req), person: req.person || null, items, apps: given, add: req.query.add === "1", defaultParent: projects.defaultParent })
    } catch (error) {
      next(error)
    }
  })
  router.get("/folders", json((req) => projects.browse(req.query.path)))
  // before the workspaces: an app can have the name "workspaces"
  router.get("/apps/:app/status", json(async (req) => ({ app: await apps.describe(req.params.app, req.$source) })))
  router.post("/apps/:app/start", json(async (req) => {
    const answer = await apps.start(req.params.app, req.body.href)
    if (!answer.menu) audit(req, `started the app ${req.params.app}`)
    return { ...answer, app: await apps.describe(req.params.app, req.$source) }
  }))
  router.post("/apps/:app/stop", json(async (req) => {
    await apps.stop(req.params.app)
    audit(req, `stopped the app ${req.params.app}`)
    return { app: await apps.describe(req.params.app, req.$source) }
  }))
  router.get("/:id", async (req, res, next) => {
    const project = projects.list().find((item) => item.id === req.params.id)
    if (!project) return res.status(404).send("Project not found")
    try {
      const [main, ...items] = await Promise.all([workspaces.get(project.id, project.id), ...workspaces.of(project.id)].map((item) => workspaces.inspect(item)))
      const folder = await projects.describe(project)
      // a branch can be open in one folder only
      const taken = [main, ...items].map((item) => item.branch)
      const branches = (folder.branches || []).filter((name) => !taken.includes(name))
      res.render("project", { ...getPageContext(req), person: req.person || null, project: { ...folder, branches }, workspace: null, place: main, workspaces: items, makeApp: req.person || folder.missing ? "" : Projects.makeAppUrl(project) })
    } catch (error) {
      next(error)
    }
  })

  router.post("/open", json(async (req) => ({ project: await projects.open(req.body.path) }), "opened project"))
  router.post("/clone", json(async (req) => ({ job: await projects.clone(req.body) }), "cloned a project"))
  router.get("/clone/:job", json((req) => projects.job(req.params.job)))
  router.post("/clone/:job/cancel", json((req) => projects.cancel(req.params.job)))
  router.post("/:id/reveal", json((req) => projects.reveal(projects.get(req.params.id))))
  router.post("/:id/remove", json((req) => {
    if (workspaces.of(req.params.id).length) throw Projects.fail(409, "Delete the workspaces of this project first.")
    projects.remove(req.params.id)
  }, "removed from the list:"))

  // The page of a workspace is the page of a project, for another folder
  router.get("/:id/workspaces/:workspace", async (req, res, next) => {
    const project = projects.list().find((item) => item.id === req.params.id)
    const found = workspaces.of(req.params.id).find((item) => item.id === req.params.workspace)
    if (!project || !found) return res.status(404).send("Workspace not found")
    try {
      const workspace = await workspaces.inspect(found)
      const [folder, { remote }] = await Promise.all([projects.describe(workspace), projects.describe(project)])
      res.render("project", { ...getPageContext(req), person: req.person || null, project: { ...folder, name: project.name, branch: workspace.branch, remote }, workspace, place: workspace, workspaces: [] })
    } catch (error) {
      next(error)
    }
  })
  const one = (req) => [req.params.id, req.params.workspace]
  router.post("/:id/workspaces", json(async (req) => ({ workspace: await workspaces.create(req.params.id, req.body.branch) }), "created"))
  router.get("/:id/workspaces/:workspace/status", json(async (req) => ({ workspace: await workspaces.inspect(workspaces.get(...one(req))) })))
  router.post("/:id/workspaces/:workspace/start", json(async (req) => ({ workspace: await workspaces.start(...one(req), req.body.command) }), "started"))
  router.post("/:id/workspaces/:workspace/stop", json((req) => workspaces.stop(...one(req)), "stopped"))
  router.get("/:id/workspaces/:workspace/files", (req, res) => {
    try {
      const { path: folder } = workspaces.get(...one(req))
      const name = path.basename(folder)
      res.render("file_browser", {
        ...getPageContext(req), person: req.person || null, workspaceLabel: name, workspaceSlug: name, workspaceRoot: folder,
        workspaceRootEncoded: Buffer.from(folder).toString("base64"), initialPath: "", initialPathType: "directory", workspaceMeta: {},
      })
    } catch (error) {
      res.status(error.status || 500).send(error.message)
    }
  })
  router.post("/:id/workspaces/:workspace/reveal", json((req) => projects.reveal(workspaces.get(...one(req)))))
  router.post("/:id/workspaces/:workspace/delete", json((req) => workspaces.delete(...one(req), { force: req.body.force === true }), "deleted"))

  app.use("/projects", router)
}
