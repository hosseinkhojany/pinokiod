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
// and its workspaces (server/lib/workspaces.js), below /projects/:id/workspaces:
//   POST /                            { branch }   -> { ok, workspace }
//   GET  /:workspace                  one workspace
//   GET  /:workspace/status           { ok, workspace: { running, terminals, ... } }
//   POST /:workspace/start            { command }  -> { ok, workspace }
//   POST /:workspace/stop             ends everything that runs in it
//   POST /:workspace/reveal
//   POST /:workspace/delete           { force }; 409 with { changes } when work would be lost
//
// They answer Pinokio's own pages only, reads included: the server lets every website read its
// answers (CORS), and these name folders of this computer.
const express = require("express")
const Projects = require("../lib/projects")
const Workspaces = require("../lib/workspaces")
const { isSameOriginRequest } = require("../lib/privacy_filter_cache")

module.exports = function registerProjectRoutes(app, { kernel, getPageContext = () => ({}), projects = new Projects({ kernel }), workspaces = new Workspaces({ kernel, projects }) }) {
  const router = express.Router()
  const json = (fn) => async (req, res) => {
    try {
      res.json({ ok: true, ...(await fn(req)) })
    } catch (error) {
      res.status(error.status || 500).json({ ok: false, error: error.message, changes: error.changes })
    }
  }

  router.use((req, res, next) => {
    res.set("Cache-Control", "no-store")
    if (!isSameOriginRequest(req)) return res.status(403).json({ ok: false, error: "only from Pinokio's own pages" })
    // a form on another site cannot send JSON
    if (req.method === "POST" && !req.is("application/json")) return res.status(400).json({ ok: false, error: "bad request" })
    next()
  })

  router.get("/", async (req, res, next) => {
    if (!kernel.homedir) return res.redirect("/home?mode=settings")
    try {
      const items = await Promise.all(projects.list().map((project) => projects.describe(project)))
      res.render("projects", { ...getPageContext(req), items, add: req.query.add === "1", defaultParent: projects.defaultParent })
    } catch (error) {
      next(error)
    }
  })
  router.get("/folders", json((req) => projects.browse(req.query.path)))
  router.get("/:id", async (req, res, next) => {
    const project = projects.list().find((item) => item.id === req.params.id)
    if (!project) return res.status(404).send("Project not found")
    try {
      const items = await Promise.all(workspaces.of(project.id).map((item) => workspaces.inspect(item)))
      res.render("project", { ...getPageContext(req), project: await projects.describe(project), workspace: null, workspaces: items })
    } catch (error) {
      next(error)
    }
  })

  router.post("/open", json(async (req) => ({ project: await projects.open(req.body.path) })))
  router.post("/clone", json(async (req) => ({ job: await projects.clone(req.body) })))
  router.get("/clone/:job", json((req) => projects.job(req.params.job)))
  router.post("/clone/:job/cancel", json((req) => projects.cancel(req.params.job)))
  router.post("/:id/reveal", json((req) => projects.reveal(projects.get(req.params.id))))
  router.post("/:id/remove", json((req) => {
    if (workspaces.of(req.params.id).length) throw Projects.fail(409, "Delete the workspaces of this project first.")
    projects.remove(req.params.id)
  }))

  // The page of a workspace is the page of a project, for another folder
  router.get("/:id/workspaces/:workspace", async (req, res, next) => {
    const project = projects.list().find((item) => item.id === req.params.id)
    const found = workspaces.of(req.params.id).find((item) => item.id === req.params.workspace)
    if (!project || !found) return res.status(404).send("Workspace not found")
    try {
      const workspace = await workspaces.inspect(found)
      const [folder, { remote }] = await Promise.all([projects.describe(workspace), projects.describe(project)])
      res.render("project", { ...getPageContext(req), project: { ...folder, name: project.name, branch: workspace.branch, remote }, workspace, workspaces: [] })
    } catch (error) {
      next(error)
    }
  })
  const one = (req) => [req.params.id, req.params.workspace]
  router.post("/:id/workspaces", json(async (req) => ({ workspace: await workspaces.create(req.params.id, req.body.branch) })))
  router.get("/:id/workspaces/:workspace/status", json(async (req) => ({ workspace: await workspaces.inspect(workspaces.get(...one(req))) })))
  router.post("/:id/workspaces/:workspace/start", json(async (req) => ({ workspace: await workspaces.start(...one(req), req.body.command) })))
  router.post("/:id/workspaces/:workspace/stop", json((req) => workspaces.stop(...one(req))))
  router.post("/:id/workspaces/:workspace/reveal", json((req) => projects.reveal(workspaces.get(...one(req)))))
  router.post("/:id/workspaces/:workspace/delete", json((req) => workspaces.delete(...one(req), { force: req.body.force === true })))

  app.use("/projects", router)
}
