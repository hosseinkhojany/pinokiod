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
// They answer Pinokio's own pages only, reads included: the server lets every website read its
// answers (CORS), and these name folders of this computer.
const express = require("express")
const Projects = require("../lib/projects")
const { isSameOriginRequest } = require("../lib/privacy_filter_cache")

module.exports = function registerProjectRoutes(app, { kernel, getPageContext = () => ({}), projects = new Projects({ kernel }) }) {
  const router = express.Router()
  const json = (fn) => async (req, res) => {
    try {
      res.json({ ok: true, ...(await fn(req)) })
    } catch (error) {
      res.status(error.status || 500).json({ ok: false, error: error.message })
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
      res.render("project", { ...getPageContext(req), project: await projects.describe(project) })
    } catch (error) {
      next(error)
    }
  })

  router.post("/open", json(async (req) => ({ project: await projects.open(req.body.path) })))
  router.post("/clone", json(async (req) => ({ job: await projects.clone(req.body) })))
  router.get("/clone/:job", json((req) => projects.job(req.params.job)))
  router.post("/clone/:job/cancel", json((req) => projects.cancel(req.params.job)))
  router.post("/:id/reveal", json((req) => projects.reveal(req.params.id)))
  router.post("/:id/remove", json((req) => projects.remove(req.params.id)))

  app.use("/projects", router)
}
