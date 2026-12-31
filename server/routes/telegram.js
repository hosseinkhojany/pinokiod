// Telegram (server/lib/telegram.js, telegram_sessions.js): the section of the Settings page that connects a bot.
//
//   GET  /telegram/state              { ok, connected, bot, paired, chat, code, people, error }
//   POST /telegram/connect  { token } checked with Telegram and saved; then a code to pair the chat
//   POST /telegram/pair               a new code
//   POST /telegram/test               a message to the paired chat
//   POST /telegram/invite   { id }    a code for a person of the People list, for a chat of their own
//   POST /telegram/remove   { id }    that code or chat is not heard any more
//   POST /telegram/forget             the token and all chats are deleted
//
// Whoever pairs the owner's chat can answer the AI Agent and type into terminals from there. The others can
// do there what their role allows (telegram_sessions.js). Developers and viewers can't get here:
// People.may() (server/lib/people.js) does not name these.
const express = require("express")
const Agents = require("../lib/agents")
const Telegram = require("../lib/telegram")
const telegramSessions = require("../lib/telegram_sessions")
const telegramAdmin = require("../lib/telegram_admin")
const { ownPagesOnly } = require("../lib/access")
const Projects = require("../lib/projects")
const { fail } = Projects

module.exports = function registerTelegramRoutes(app, { kernel, people, agents = new Agents({ kernel }), terminals, audit = () => {}, bot = new Telegram({ kernel, people }), projects = new Projects({ kernel }) }) {
  const router = express.Router()
  const json = (fn) => async (req, res) => {
    try {
      res.json({ ok: true, ...(await fn(req)) })
    } catch (error) {
      res.status(error.status || 500).json({ ok: false, error: error.message })
    }
  }
  router.use(ownPagesOnly, (req, res, next) => (req.person ? res.status(403).json({ ok: false, error: "You have no access to this." }) : next()))

  router.get("/state", json(() => bot.state()))
  router.post("/connect", json(async (req) => {
    await bot.connect(req.body && req.body.token)
    audit(req, `connected Pinokio to the Telegram bot @${bot.state().bot}`)
    return bot.state()
  }))
  router.post("/pair", json(() => {
    bot.pair()
    return bot.state()
  }))
  router.post("/test", json(async () => {
    if (!bot.ready()) throw fail(409, "Open the bot in Telegram and press Start first.")
    await bot.send("✅ Pinokio can send you messages here.")
    return bot.state()
  }))
  const idOf = (req) => (req.body && typeof req.body.id === "string" ? req.body.id : "")
  router.post("/invite", json((req) => {
    bot.invite(idOf(req))
    audit(req, `invited ${bot.people.get(idOf(req)).name} to Telegram`)
    return bot.state()
  }))
  router.post("/remove", json((req) => {
    bot.remove(idOf(req))
    audit(req, `removed the Telegram of ${bot.people.get(idOf(req)).name}`)
    return bot.state()
  }))
  router.post("/forget", json((req) => {
    bot.forget()
    audit(req, "disconnected Pinokio from Telegram")
    return bot.state()
  }))
  app.use("/telegram", router)

  const features = telegramSessions(bot, { kernel, agents, terminals })
  telegramAdmin(bot, { kernel, projects })
  bot.start()
  // what stops it, for when the server starts again in this process
  return () => {
    features.stop()
    bot.stop()
  }
}
