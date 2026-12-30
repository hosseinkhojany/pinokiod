// People (server/lib/people.js): the page where the owner and admins decide who may use Pinokio.
//
//   GET  /people
//   POST /people                 { name, role, projects }  -> { ok, person }
//   POST /people/:id             { name, role, projects }  -> { ok, person }
//   POST /people/:id/new-code    signs the person out      -> { ok, person }
//   POST /people/:id/remove
//
// Developers and viewers never get here: People.may() does not name these.
const express = require("express")
const Access = require("../lib/access")

module.exports = function registerPeopleRoutes(app, { kernel, access, getPageContext = () => ({}) }) {
  const router = express.Router()
  const { people } = access
  const json = (action, what) => (req, res) => {
    try {
      const person = action(req)
      access.audit(req, what(person))
      res.json({ ok: true, person: { id: person.id, name: person.name, role: person.role, projects: person.projects } })
    } catch (error) {
      res.status(error.status || 500).json({ ok: false, error: error.message })
    }
  }
  router.use(Access.ownPagesOnly)

  router.get("/", (req, res) => {
    const list = people.list().map((person) => ({ ...person, code: Access.readable(person.code) }))
    res.render("people", { ...getPageContext(req), people: list, projects: kernel.store.get("projects") || [], recent: people.recent() })
  })
  const names = (person) => (kernel.store.get("projects") || []).filter((project) => person.projects.includes(project.id)).map((project) => project.name)
  const rights = (person) => `${person.name}, ${person.role} of ${person.role === "admin" ? "everything" : names(person).join(", ") || "no projects"}`
  router.post("/", json((req) => people.add(req.body), (person) => `added ${rights(person)}`))
  router.post("/:id", json((req) => people.update(req.params.id, req.body), (person) => `changed ${rights(person)}`))
  router.post("/:id/new-code", json((req) => people.renew(req.params.id), (person) => `gave ${person.name} a new code`))
  router.post("/:id/remove", json((req) => people.remove(req.params.id), (person) => `removed ${person.name}`))

  app.use("/people", router)
}
