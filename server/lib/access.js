// Decides who may use the server. Every page and call here can end in a command on this computer.
//
//   this computer   a program here, or a browser here that opened localhost
//   remote          a device of the user that owns the Tailscale network: Tailscale says who asks
//   signed in       any other device, after it entered the code of the super admin or an admin
//   person          a device with the code of a developer or viewer: only what people.js names
//
// Other devices can connect only while Home Server is on. A page of another website may not use
// the server at all, not even in a browser on this computer: see refusal().
const crypto = require("crypto")
const path = require("path")
const cors = require("cors")
const express = require("express")
const escapeHtml = require("escape-html")
const People = require("./people")
const { isSameOriginRequest } = require("./privacy_filter_cache")

const STORE_KEY = "access_login"
const COOKIE = "pinokio_access"
const LOGIN_PATH = "/access"
const LOGOUT_PATH = "/access/sign-out"
// no 0, O, 1, I or L: people read it from one screen and type it on another
const CODE_LETTERS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"
const CODE_LENGTH = 8
const WRONG_CODES_A_MINUTE = 10
// Pinokio's own website: its Remote page makes these calls
const PORTAL = "https://pinokio.co"
const PORTAL_CALLS = new Set(["/anywhere/status", "/anywhere/apps", "/anywhere/apps/launch", "/anywhere/apps/stop"])
// what another Pinokio on the network asks without a code, so that the two can find each other
const PEER_CALLS = new Set(["GET /pinokio/peer", "POST /pinokio/peer/refresh"])

const plainAddress = (value) => String(value || "").trim().toLowerCase().replace(/^::ffff:(?=\d)/, "")
const isLoopback = (address) => address === "::1" || /^127(\.\d{1,3}){3}$/.test(address)
const isTailscale = (address) => /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(address) || address.startsWith("fd7a:115c:a1e0:")
const parse = (url, base) => { try { return new URL(url, base) } catch (_) { return null } }
const nameOf = (url) => (url ? url.hostname.replace(/^\[|\]$/g, "") : "")
// Not every *.localhost: Home Server gives those names to pages of other computers too
const isThisComputer = (name) => name === "localhost" || name === "pinokio.localhost" || isLoopback(name)
const digest = (value) => crypto.createHash("sha256").update(String(value)).digest()
const same = (a, b) => crypto.timingSafeEqual(digest(a), digest(b))

// A path of this server, for a redirect or a link
const localPath = (value) => {
  const url = parse(String(value || "/"), "http://here")
  const target = url && url.origin === "http://here" ? url.pathname + url.search : "/"
  return /^\/(?!\/)/.test(target) ? target : "/"
}

// Pages that any website may link to: they do nothing until the visitor does something
const isHarmless = (url) => {
  const { pathname, search, searchParams } = parse(url, "http://here") || {}
  if (pathname === "/" || pathname === "/home") {
    if (!search) return true
  } else if (pathname !== "/pinokio/download") {
    // where a login at another service comes back to
    return !!pathname && pathname.startsWith("/connect/")
  }
  // An install link, as on pinokio.co: it asks for the folder name first. With a path it may not ask.
  const query = [...searchParams]
  return pathname !== "/" && query.every(([key, value]) => key === "uri" || key === "branch" || (key === "mode" && value === "download"))
    && (pathname === "/pinokio/download" || searchParams.has("mode"))
}

const page = (title, body) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title>
<style>
:root { color-scheme: light dark }
body { font: 16px/1.5 system-ui, sans-serif; max-width: 26rem; margin: 15vh auto 0; padding: 0 1.25rem }
h1 { font-size: 1.4rem }
input, button, .button { font: inherit; box-sizing: border-box; width: 100%; padding: .65rem .8rem; border-radius: .5rem; border: 1px solid #8886 }
input { letter-spacing: .15em; text-transform: uppercase; margin: .4rem 0 .8rem }
button, .button { display: block; text-align: center; text-decoration: none; background: #1f2937; color: #fff; cursor: pointer }
code { display: block; overflow-wrap: anywhere; padding: .6rem; margin: 1rem 0; border: 1px solid #8886; border-radius: .5rem }
[role=alert] { color: #dc2626 }
</style></head><body><main><h1>${title}</h1>${body}</main></body></html>`

const loginPage = (next, error = "") => page("Enter the access code", `
<p>Enter the code you were given. The owner of this Pinokio finds theirs on its Home Server page.</p>
${error ? `<p role="alert">${escapeHtml(error)}</p>` : ""}
<form method="post" action="${LOGIN_PATH}">
<input type="hidden" name="next" value="${escapeHtml(next)}">
<label for="code">Access code</label>
<input id="code" name="code" required autofocus autocomplete="off" autocapitalize="characters" spellcheck="false">
<button>Continue</button>
</form>`)

const linkPage = (target) => page("Open this page in Pinokio?", `
<p>Another website sent you to this page. Pages in Pinokio can run commands on this computer. Continue only if you expected this.</p>
<code>${escapeHtml(target)}</code>
<a class="button" href="${escapeHtml(target)}">Open in Pinokio</a>`)

const newCode = () => ({
  code: Array.from({ length: CODE_LENGTH }, () => CODE_LETTERS[crypto.randomInt(CODE_LETTERS.length)]).join(""),
  token: crypto.randomBytes(32).toString("hex"),
})
const readable = (code) => (code.length === CODE_LENGTH ? code.replace(/^(.{4})/, "$1-") : code)
const typed = (value) => String(value || "").toUpperCase().replace(/[^A-Z0-9]/g, "")
// The owner: built in, full access, not on the list of people and not removable
const SUPER_ADMIN = { id: "super-admin", name: "Super admin", role: "admin" }

class Access {
  constructor({ kernel }) {
    this.kernel = kernel
    this.wrong = { count: 0, since: 0 }
    this.people = new People({ kernel, newCode })
  }
  homeServerOn() {
    return !!(this.kernel.peer && this.kernel.peer.peer_active)
  }

  // ---- the code of the super admin ------------------------------------------
  // { code, token }: the code is typed once, the token is what the device's cookie then holds.
  // Kept in ~/.pinokio/config.json, outside the Pinokio home, whose files the server hands out.
  login() {
    if (!this.saved) {
      const saved = this.kernel.store.get(STORE_KEY)
      this.saved = saved && /^[A-Z0-9]{8,32}$/.test(saved.code) && /^[0-9a-f]{64}$/.test(saved.token) ? saved : this.keep(newCode())
    }
    return this.saved
  }
  keep(login) {
    this.saved = login
    this.kernel.store.set(STORE_KEY, login)
    return login
  }
  // The code stays the same until the owner chooses another. That signs out the devices with the old one.
  setCode(input) {
    const code = typed(input)
    if (code.length < CODE_LENGTH || code.length > 32) throw Object.assign(new Error("Use 8 to 32 letters and digits."), { status: 400 })
    if (this.people.list().some((person) => same(code, person.code))) throw Object.assign(new Error("Somebody on the list has this code. Choose another."), { status: 409 })
    this.keep({ ...newCode(), code })
    this.people.changed(SUPER_ADMIN.id)
  }
  code() {
    return readable(this.login().code)
  }
  // The person whose code this device entered: the super admin, one of the list, or null
  personOf(req) {
    const cookie = new RegExp(`(?:^|;\\s*)${COOKIE}=([0-9a-f]{64})(?:;|$)`).exec(req.headers.cookie || "")
    if (!cookie) return null
    if (same(cookie[1], this.login().token)) return SUPER_ADMIN
    return this.people.list().find((person) => same(cookie[1], person.token)) || null
  }

  // ---- who is asking -------------------------------------------------------
  // For the server's "connection" event: without Home Server, other devices get no answer at all
  accepts(socket) {
    const from = plainAddress(socket.remoteAddress)
    return isLoopback(from) || (!!from && from === plainAddress(socket.localAddress)) || this.homeServerOn()
  }
  addressOf(req) {
    return plainAddress(req.socket.remoteAddress)
  }
  // "" when it is not known
  who(req) {
    const from = this.addressOf(req)
    const host = nameOf(parse(`http://${req.headers.host}`))
    const passedOn = req.headers["x-forwarded-for"]
    if (passedOn !== undefined) {
      // A proxy on this computer (Caddy, tailscaled, cloudflared, Lproxy) adds the visitor at the end
      const visitor = plainAddress(String(passedOn).split(",").pop())
      if (isLoopback(from) && isLoopback(visitor) && isThisComputer(host)) return "this computer"
      // Pinokio's own proxies pass on any Host, so theirs does not show that it came from Tailscale
      const anywhere = this.kernel.anywhere
      if (isLoopback(from) && isTailscale(visitor) && !req.headers["x-pinokio-router"] && anywhere && anywhere.isNodeHost(req.headers.host)) {
        // Others can be in the same network. Tailscale sets this header itself and drops a forged one.
        const owner = anywhere.accountFrom(anywhere.lastStatus)
        const user = String(req.headers["tailscale-user-login"] || "").toLowerCase()
        if (user && owner && user === owner.email.toLowerCase()) return "remote"
      }
    } else if (isLoopback(from)) {
      // another name means a proxy that does not say so, or a website whose name leads here
      if (isThisComputer(host)) return "this computer"
    } else if (from && from === plainAddress(req.socket.localAddress) && host === from && !/^mozilla/i.test(req.headers["user-agent"] || "")) {
      // pterm can use this computer's network address. A browser may not: it does not tell the
      // server there that a link came from another website.
      return "this computer"
    }
    const person = this.personOf(req)
    return person ? (person.role === "admin" ? "signed in" : "person") : ""
  }
  // Who may see and change the code of the super admin: an admin has all other rights, not this one
  isSuperAdmin(req) {
    const who = this.who(req)
    return who === "this computer" || who === "remote" || (who === "signed in" && this.personOf(req) === SUPER_ADMIN)
  }
  // Keeps this device signed in
  remember(req, res, token) {
    res.cookie(COOKIE, token, {
      httpOnly: true,
      sameSite: "strict",
      secure: req.headers["x-forwarded-proto"] === "https",
      maxAge: 180 * 24 * 60 * 60 * 1000,
    })
  }
  // For the log
  nameOf(req) {
    const who = this.who(req)
    if (who === "this computer") return "This computer"
    if (who === "remote") return `Remote: ${req.headers["tailscale-user-login"]}`
    return who ? this.personOf(req).name : `Unknown: ${plainAddress(String(req.headers["x-forwarded-for"] || "").split(",").pop()) || this.addressOf(req)}`
  }
  audit(req, what) {
    this.people.audit(this.nameOf(req), what)
  }
  // Stricter than the guard, which also lets pages of local apps in: for calls that give access
  static ownPagesOnly(req, res, next) {
    res.set("Cache-Control", "no-store")
    if (!isSameOriginRequest(req)) return res.status(403).json({ ok: false, error: "only from Pinokio's own pages" })
    // a form on another site cannot send JSON
    if (req.method === "POST" && !req.is("application/json")) return res.status(400).json({ ok: false, error: "bad request" })
    next()
  }
  isOwnPage(url, host) {
    const name = url && /^https?:$/.test(url.protocol) ? nameOf(url) : ""
    return !!name && (name === host || (isThisComputer(name) && isThisComputer(host)))
  }
  // Why a request, or a websocket, is refused: "" is not refused,
  //   "website"  a page of another website makes the call
  //   "link"     another website sent the visitor to this page
  //   "login"    the device has to enter the access code
  refusal(req) {
    const path = req.url.split("?")[0]
    const host = nameOf(parse(`http://${req.headers.host}`))
    const { origin, referer } = req.headers
    if (origin !== undefined) {
      if (!this.isOwnPage(parse(origin), host) && !(origin === PORTAL && PORTAL_CALLS.has(path))) return "website"
    } else if (req.headers["sec-fetch-site"] === "cross-site" && !this.isOwnPage(parse(referer), host)) {
      if (req.method !== "GET" || req.headers["sec-fetch-mode"] !== "navigate") return "website"
      if (!isHarmless(req.url)) return "link"
    }
    if (path === LOGIN_PATH || this.who(req) || this.isPeerCall(req, path)) return ""
    return "login"
  }
  isPeerCall(req, path) {
    return this.homeServerOn() && PEER_CALLS.has(`${req.method} ${path}`)
      && req.headers.origin === undefined && req.headers["x-forwarded-for"] === undefined
  }

  // ---- express -------------------------------------------------------------
  // Has to be the first thing the app uses
  routes() {
    const router = express.Router()
    router.use((req, res, next) => {
      const reason = this.refusal(req)
      if (!reason) return next()
      res.set("Cache-Control", "no-store")
      // no other website may show these pages in a frame and have the visitor click there
      res.set("Content-Security-Policy", "frame-ancestors 'self' http://localhost:* http://127.0.0.1:* https://pinokio.localhost")
      if (reason === "link") return res.status(403).send(linkPage(localPath(req.originalUrl)))
      if (reason === "login" && req.method === "GET" && /\btext\/html\b/.test(req.headers.accept || "")) {
        return res.status(401).send(loginPage(localPath(req.originalUrl)))
      }
      res.status(reason === "login" ? 401 : 403).json({
        ok: false,
        error: reason === "login" ? "This Pinokio needs its access code. Open it in a browser first." : "Another website may not use Pinokio.",
      })
    })
    // whoever gets here is allowed, so a page on another port may read the answer
    router.use(cors({ origin: true }))
    router.get(LOGIN_PATH, (req, res) => {
      if (this.who(req)) return res.redirect("/")
      res.set("Cache-Control", "no-store").send(loginPage("/"))
    })
    router.post(LOGIN_PATH, express.urlencoded({ extended: false, limit: "4kb" }), (req, res) => {
      res.set("Cache-Control", "no-store")
      const next = localPath(req.body.next)
      const now = Date.now()
      if (now - this.wrong.since > 60000) this.wrong = { count: 0, since: now }
      // shortcut: counted for all devices together, so one can lock the others out; count per device if that happens
      if (this.wrong.count >= WRONG_CODES_A_MINUTE) return res.status(429).send(loginPage(next, "Too many wrong codes. Wait a minute, then try again."))
      const code = typed(req.body.code)
      const found = [{ ...SUPER_ADMIN, ...this.login() }, ...this.people.list()].find((item) => same(code, item.code))
      if (!found) {
        this.wrong.count += 1
        this.audit(req, "entered a wrong code")
        return res.status(401).send(loginPage(next, "This code is not right."))
      }
      this.people.audit(found.name, "signed in")
      this.remember(req, res, found.token)
      res.redirect(303, next)
    })
    router.post(LOGOUT_PATH, (req, res) => {
      res.clearCookie(COOKIE)
      res.redirect(303, LOGIN_PATH)
    })
    // Developers and viewers: nothing behind this answers them but what people.js names
    const files = express.static(path.resolve(__dirname, "../public"), { index: false })
    router.use((req, res, next) => {
      if (this.who(req) !== "person") return next()
      const person = this.personOf(req)
      req.person = person
      if (req.method === "GET" && req.path === "/") return res.redirect("/projects")
      if (this.people.may(person, req.method, req.path)) {
        if (!req.path.startsWith("/shell/")) return next()
        const query = this.people.shellQuery(person, req.path, req.query)
        if (query) {
          req.query = query
          res.locals.lookOnly = person.role === "viewer"
          if (query.input) this.audit(req, `opened a terminal in ${decodeURIComponent(query.path)}`)
          return next()
        }
      }
      files(req, res, () => res.status(403).json({ ok: false, error: "You have no access to this." }))
    })
    return router
  }
}

module.exports = Access
module.exports.readable = readable
