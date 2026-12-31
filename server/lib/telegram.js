// Telegram: one bot that talks with the owner's chat, and with nobody else.
//
// It knows nothing about sessions. A feature adds what it needs (telegram_sessions.js):
//   command(name, description, fn)   fn(words, message) for "/name words"
//   button(prefix, fn)               fn(rest, press) for a button with callback data "prefix:rest";
//                                    what it gives back is shown to the owner for a moment
//   reply(kind, fn)                  fn(target, text, message, files) for a reply to a message that was sent
//                                    with { target: { kind, ... } }; files: [{ name, data }], the pictures
//                                    and documents that came with it. Without a caption the text is empty
//   numbered(fn)                     fn(number) gives the target of "<number>: text", which then goes
//                                    to its reply handler as a reply would
//   send(html, options), edit(id, html, options)
//
// In ~/.pinokio/config.json, key "telegram": { token, bot, bot_id, chat_id, chat_name }. That file is
// outside the Pinokio home, which the server hands out over HTTP. The token never goes to a page or a log.
//
// Pairing: the Settings page shows a code. "/start <code>" in a private chat makes that chat the owner's.
// The code is in memory, used once, and good for 10 minutes. Every other chat is not answered.
const crypto = require("crypto")
const escape = require("escape-html")
const { fail } = require("./projects")

const API = "https://api.telegram.org"
const CODE_LIFE = 10 * 60_000
const KEPT = 1000 // messages whose replies are remembered
const ALBUM = 1500 // the messages of an album come within this time
const TOKEN = /^\d{5,}:[\w-]{30,}$/

const same = (a, b) => {
  const [x, y] = [Buffer.from(String(a)), Buffer.from(String(b))]
  return x.length === y.length && crypto.timingSafeEqual(x, y)
}
// The document of a message, or its photo in the widest of the sizes Telegram made
const fileOf = ({ document, photo }) => document || (photo && photo.reduce((best, size) => (size.width > best.width ? size : best)))
const nameOf = (chat) => [chat.first_name, chat.last_name].filter(Boolean).join(" ") || (chat.username ? `@${chat.username}` : "you")

class Telegram {
  constructor({ kernel, fetch = (...args) => globalThis.fetch(...args), wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }) {
    this.kernel = kernel
    this.fetch = fetch
    this.wait = wait
    this.commands = new Map()
    this.buttons = new Map()
    this.replies = new Map()
    // shortcut: in memory, so after a restart a reply to an older message finds nothing; keep it in a file if that matters
    this.targets = new Map()
    this.albums = new Map() // media_group_id -> its messages so far
    this.queue = Promise.resolve()
    this.offset = 0
    this.code = null
    this.error = ""
    this.run = 0 // the poll loop that may go on; a higher number stops the others
  }

  // ---- what features add ---------------------------------------------------------------
  command(name, description, fn) { this.commands.set(name, { description, fn }) }
  button(prefix, fn) { this.buttons.set(prefix, fn) }
  reply(kind, fn) { this.replies.set(kind, fn) }
  numbered(fn) { this.number = fn }

  // ---- settings ---------------------------------------------------------------------------
  config() { return this.kernel.store.get("telegram") || {} }
  ready() { const { token, chat_id: chat } = this.config(); return Boolean(token && chat) }
  state() {
    const { token, bot, chat_id: chat, chat_name: name } = this.config()
    const code = this.code && Date.now() < this.code.until ? this.code.value : ""
    return { connected: Boolean(token), bot: bot || "", paired: Boolean(chat), chat: name || "", code, error: token ? this.error : "" }
  }
  async connect(token) {
    const clean = String(token || "").trim()
    if (!TOKEN.test(clean)) throw fail(400, "This is not a bot token. BotFather gives one that looks like 123456789:AAH…")
    const me = await this.api("getMe", {}, clean)
    const old = this.config()
    // the same bot keeps its chat; another bot is paired anew
    const chat = old.bot_id === me.id ? { chat_id: old.chat_id, chat_name: old.chat_name } : {}
    this.kernel.store.set("telegram", { token: clean, bot: me.username, bot_id: me.id, ...chat })
    this.offset = 0
    this.error = ""
    if (!chat.chat_id) this.pair()
    this.start()
  }
  pair() {
    if (!this.config().token) throw fail(409, "Connect a bot first.")
    this.code = { value: crypto.randomBytes(4).toString("hex"), until: Date.now() + CODE_LIFE }
    return this.code.value
  }
  forget() {
    this.stop()
    this.kernel.store.delete("telegram")
    this.code = null
    this.error = ""
    this.targets.clear()
  }

  // ---- Telegram ---------------------------------------------------------------------------
  async api(method, body = {}, token = this.config().token) {
    if (!token) throw fail(409, "Telegram is not connected.")
    for (let tries = 0; ; tries += 1) {
      let answer
      try {
        const response = await this.fetch(`${API}/bot${token}/${method}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
        answer = await response.json()
      } catch (error) {
        throw fail(502, "Telegram can't be reached. Is this computer online?") // the error could name the address, with the token
      }
      if (answer.ok) return answer.result
      const later = answer.parameters && answer.parameters.retry_after
      if (answer.error_code === 429 && later && tries === 0) {
        await this.wait(later * 1000)
        continue
      }
      const unknown = [401, 404].includes(answer.error_code)
      throw Object.assign(fail(unknown ? 400 : 502, unknown ? "Telegram does not know this token. Copy it from BotFather again." : `Telegram: ${answer.description || "no answer"}`), { code: answer.error_code })
    }
  }
  // Telegram gives a bot files of up to 20 MB; getFile says so for a larger one
  async download({ file_id: id, file_name: name }) {
    const { file_path: place } = await this.api("getFile", { file_id: id })
    try {
      const response = await this.fetch(`${API}/file/bot${this.config().token}/${place}`)
      if (!response.ok) throw new Error(`status ${response.status}`)
      return { name: name || place.split("/").pop(), data: Buffer.from(await response.arrayBuffer()) }
    } catch (error) {
      throw fail(502, "The file can't be fetched from Telegram. Send it again.") // the error could name the address, with the token
    }
  }
  // One after the other: Telegram allows about one message a second in a chat
  queued(fn) {
    const run = this.queue.then(fn)
    this.queue = run.catch(() => {})
    return run
  }
  keys(buttons) { return { inline_keyboard: buttons || [] } }
  // Gives back the id of the message, or null when no chat is paired
  send(html, { buttons, replyTo, target, chat = this.config().chat_id } = {}) {
    if (!chat) return Promise.resolve(null)
    return this.queued(async () => {
      const sent = await this.api("sendMessage", {
        chat_id: chat,
        text: html,
        parse_mode: "HTML",
        link_preview_options: { is_disabled: true },
        ...(buttons ? { reply_markup: this.keys(buttons) } : {}),
        ...(replyTo ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}),
      })
      if (target) this.remember(sent.message_id, target)
      return sent.message_id
    })
  }
  edit(id, html, { buttons } = {}) {
    const chat = this.config().chat_id
    if (!chat || !id) return Promise.resolve()
    return this.queued(() => this.api("editMessageText", { chat_id: chat, message_id: id, text: html, parse_mode: "HTML", link_preview_options: { is_disabled: true }, reply_markup: this.keys(buttons) }))
      .catch((error) => { if (!/not modified/.test(error.message)) throw error })
  }
  remember(id, target) {
    this.targets.set(id, target)
    if (this.targets.size > KEPT) this.targets.delete(this.targets.keys().next().value)
  }

  // ---- what comes in --------------------------------------------------------------------------
  start() {
    const run = (this.run += 1)
    if (!this.config().token) return
    const commands = [...this.commands].map(([command, { description }]) => ({ command, description }))
    this.api("setMyCommands", { commands }).catch(() => {})
    ;(async () => {
      while (run === this.run) {
        try {
          const updates = await this.api("getUpdates", { offset: this.offset, timeout: 50, allowed_updates: ["message", "callback_query"] })
          if (run !== this.run) return
          this.error = ""
          for (const update of updates) {
            this.offset = update.update_id + 1
            await this.handle(update).catch((error) => console.log("[telegram]", error.message))
          }
        } catch (error) {
          if (run !== this.run) return
          this.error = error.code === 409 ? "Another program reads the messages of this bot. Stop it, or make a bot of its own for Pinokio." : error.message
          await this.wait([401, 404, 409].includes(error.code) ? 30_000 : 5_000)
        }
      }
    })()
  }
  stop() { this.run += 1 }

  async handle(update) {
    const press = update.callback_query
    const message = update.message || (press && press.message)
    const chat = message && message.chat
    if (!chat) return
    const owner = this.config().chat_id
    const text = !press && typeof message.text === "string" ? message.text.trim() : ""
    const [word = "", ...words] = text.split(/\s+/)
    const command = word.startsWith("/") ? word.slice(1).split("@")[0].toLowerCase() : ""
    if (command === "start" && words[0] && chat.id !== owner) return this.pairWith(chat, words[0])
    if (chat.id !== owner) return // the owner's chat only

    if (press) {
      const [prefix, ...rest] = String(press.data || "").split(":")
      const fn = this.buttons.get(prefix)
      let said = ""
      try { said = fn ? await fn(rest.join(":"), press) : "This button does nothing any more." } catch (error) { said = error.message }
      return this.api("answerCallbackQuery", { callback_query_id: press.id, text: said ? String(said).slice(0, 200) : undefined }).catch(() => {})
    }
    if (command && this.commands.has(command)) return this.commands.get(command).fn(words.join(" "), message)
    if (!fileOf(message)) return this.hear(message, text)
    return message.media_group_id ? this.gather(message) : this.hearFiles([message])
  }
  // An album comes as one message for each file, with the caption on one of them
  gather(message) {
    const id = message.media_group_id
    const album = this.albums.get(id)
    if (album) return album.push(message)
    const messages = [message]
    this.albums.set(id, messages)
    // not waited for: the rest of the album comes through handle() too
    this.wait(ALBUM).then(() => {
      this.albums.delete(id)
      return this.hearFiles(messages)
    }).catch((error) => console.log("[telegram]", error.message))
  }
  hearFiles(messages) {
    const caption = messages.map((message) => message.caption).find(Boolean) || ""
    return this.hear(messages.find((message) => message.reply_to_message) || messages[0], caption.trim(), messages.map(fileOf))
  }
  hear(message, text, files = []) {
    const original = message.reply_to_message
    if (original && (text || files.length)) return this.deliver(this.targets.get(original.message_id), text, message, files)
    const numbered = this.number && text.match(/^\[?(\d{1,6})\]?\s*:\s*([\s\S]*)$/)
    if (numbered && (numbered[2] || files.length)) {
      const target = this.number(Number(numbered[1]))
      if (!target) return this.send(`There is no session ${numbered[1]}. /sessions shows what runs.`, { replyTo: message.message_id })
      return this.deliver(target, numbered[2], message, files)
    }
    if (files.length) return this.send("Which session is this for? Send it as a reply to a message of the session, or with its number as the caption: <code>1: text</code>. /sessions shows what runs.", { replyTo: message.message_id })
    return this.send(this.help())
  }
  async deliver(target, text, message, files) {
    const fn = target && this.replies.get(target.kind)
    if (!fn) return this.send("That message belongs to nothing that is still open in Pinokio.", { replyTo: message.message_id })
    try {
      const got = []
      for (const file of files) got.push(await this.download(file))
      await fn(target, text, message, got)
    } catch (error) {
      return this.send(`Not sent: ${escape(error.message)}`, { replyTo: message.message_id })
    }
    // a 👍 on the owner's message says it went in
    this.api("setMessageReaction", { chat_id: message.chat.id, message_id: message.message_id, reaction: [{ type: "emoji", emoji: "👍" }] }).catch(() => {})
  }
  pairWith(chat, code) {
    const open = this.code && Date.now() < this.code.until
    if (chat.type !== "private" || !open || !same(code, this.code.value)) {
      return this.send("This code is not valid. Make a new one in Settings of Pinokio.", { chat: chat.id })
    }
    this.code = null
    this.kernel.store.set("telegram", { ...this.config(), chat_id: chat.id, chat_name: nameOf(chat) })
    return this.send(`Pinokio is connected. It tells you here when a session is done or asks something.\n\n${this.help()}`)
  }
  help() {
    const lines = [...this.commands].map(([name, { description }]) => `/${name} ${escape(description)}`)
    return [...lines, "", "Each session has a number, as [1]. Write <code>1: text</code> to send text to session 1, or reply to a message of a session. A picture or a file goes the same way, with the text as its caption."].join("\n")
  }
}

module.exports = Telegram
