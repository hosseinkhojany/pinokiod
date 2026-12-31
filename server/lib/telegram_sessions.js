// What the Telegram bot (telegram.js) tells about sessions, and what the owner can do there.
//
//   AI Agent (agents.js)     a question with Allow and Deny; "finished" with the agent's last words; errors
//   Terminals (kernel.shell) "waits" when the output stops after a person typed and it worked a while:
//                            the screen, with keys to press; "ended" when such a terminal is gone
//   /sessions                what runs, each with Watch: that one session is streamed until /unwatch
//   A reply                  to a message of a session goes to it: a message to the agent, or typed
//                            into the terminal with Enter. "2: text" does the same for session [2].
//                            Pictures and files go with it: attached for the agent; for a terminal saved
//                            in .pinokio-temp of its folder, with their paths typed after the text
//   /new                     a project, then Claude, Codex, Gemini, a terminal or the AI Agent in its folder
//
// Terminals are looked at every 2 seconds; nothing is added where their output passes.
const path = require("path")
const escape = require("escape-html")
const TerminalApi = require("../../kernel/api/terminal")

const TICK = 2000
const QUIET = 3000 // no new output for this long: it waits (a page calls a terminal idle after 3 s too)
const WORK = 2000 // the output after the last key ran this long: not only the echo of typing, as tab-idle-notifier.js
const STREAM = 3000
const SCREEN_LINES = 25
const SCREEN_CHARS = 3500 // a message has at most 4096
const KEYS = { 1: "1", 2: "2", 3: "3", enter: "\r", esc: "\x1b" }
const KEY_NAMES = { 1: "1", 2: "2", 3: "3", enter: "Enter", esc: "Esc" }

const cut = (value, limit) => (value.length > limit ? `${value.slice(0, limit - 1)}…` : value)
// The text of the html the agent's message was made into (agents.js)
const plain = (html) => String(html || "")
  .replace(/<br\s*\/?>|<\/(p|li|h\d|pre|blockquote|tr)>/gi, "\n").replace(/<[^>]+>/g, "")
  .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&")
  .replace(/\n{3,}/g, "\n\n").trim()

// What a terminal is called: what it was started with, else its program (as shell-sessions.js), and its folder
function terminalTitle(shell) {
  const line = typeof shell.source_message === "string" ? shell.source_message.trim().split("\n")[0] : ""
  const program = String(shell.shell || "").replace(/\\/g, "/").split("/").pop().replace(/\.exe$/i, "")
  return [cut(line || program || "Terminal", 80), shell.path ? path.basename(shell.path) : ""].filter(Boolean).join(" · ")
}
// The last lines of what the terminal shows now
function screen(shell) {
  const vt = shell.vt
  if (!vt || !vt.buffer) return ""
  const buffer = vt.buffer.active
  const lines = []
  for (let y = buffer.baseY; y < buffer.baseY + vt.rows; y += 1) {
    const line = buffer.getLine(y)
    lines.push(line ? line.translateToString(true) : "")
  }
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop()
  const text = lines.slice(-SCREEN_LINES).join("\n")
  return text.length > SCREEN_CHARS ? text.slice(-SCREEN_CHARS) : text
}

// One look at the terminals. `seen` keeps what was there before, by id. Gives back what to tell:
// { type: "waits" | "ended", shell }. Only terminals a person typed in count: scripts run many.
function step(seen, shells, now) {
  const told = []
  const here = new Set()
  for (const shell of shells) {
    if (!shell || shell.done) continue
    here.add(shell.id)
    const output = shell.monitor || ""
    const typed = shell.lastUserInputAt || 0
    const was = seen.get(shell.id)
    if (!was) {
      seen.set(shell.id, { shell, output, changed: now, toldFor: typed }) // what came before is not news
      continue
    }
    was.shell = shell
    if (output !== was.output) {
      was.output = output
      was.changed = now
    } else if (typed && was.toldFor !== typed && was.changed - typed >= WORK && now - was.changed >= QUIET) {
      was.toldFor = typed
      told.push({ type: "waits", shell })
    }
  }
  for (const [id, was] of seen) {
    if (here.has(id)) continue
    seen.delete(id)
    if (was.shell.lastUserInputAt) told.push({ type: "ended", shell: was.shell })
  }
  return told
}

function telegramSessions(bot, { kernel, agents, terminals, audit = () => {}, every = setInterval }) {
  const shells = () => (kernel.shell && Array.isArray(kernel.shell.shells) ? kernel.shell.shells : [])
  // Each session the bot names gets a number, from 1 up, never given again: "2: text" goes to [2].
  // Buttons use it too: their data has room for 64 bytes, and ids of terminals hold folders.
  // shortcut: in memory, so the numbers start at 1 again when Pinokio restarts; keep them in a file if that matters
  const numbers = new Map() // number -> { kind: "terminal" | "agent", id }
  const numberOf = (kind, id) => {
    for (const [number, target] of numbers) if (target.kind === kind && target.id === id) return number
    numbers.set(numbers.size + 1, { kind, id })
    return numbers.size
  }
  bot.numbered((number) => numbers.get(number))
  const shellOf = (ref) => {
    const target = numbers.get(Number(ref))
    const shell = target && target.kind === "terminal" && kernel.shell && kernel.shell.get(target.id)
    if (!shell || shell.done) throw new Error("This terminal has ended.")
    return shell
  }
  const terminalName = (shell) => `[${numberOf("terminal", shell.id)}] ${terminalTitle(shell)}`
  const press = (shell, key) => {
    shell.setUserActive(true) // as keys from a page (socket.js)
    kernel.shell.emit({ id: shell.id, emit: key })
  }
  const type = (shell, text) => {
    shell.setUserActive(true)
    kernel.shell.emit({ id: shell.id, emit: text, paste: true })
    // Enter apart from the pasted text, a moment later, as a person would press it
    setTimeout(() => press(shell, "\r"), 150)
  }
  // Saves files where a page saves what is dropped on a terminal. Gives back their paths, quoted for its shell
  const save = async (shell, files) => {
    const api = new TerminalApi()
    const { files: saved } = await api.upload({ params: {
      id: shell.id,
      emit: false,
      files: files.map(({ name }, index) => ({ key: `file${index}`, name })),
      buffers: Object.fromEntries(files.map(({ data }, index) => [`file${index}`, data])),
    } }, null, kernel)
    return api.buildAttachmentPayload(saved, { shellInstance: shell })
  }
  const keyRow = (shell) => [Object.keys(KEYS).map((key) => ({ text: KEY_NAMES[key], callback_data: `tk:${numberOf("terminal", shell.id)}:${key}` }))]
  const shown = (shell) => `<pre>${escape(screen(shell)) || "(nothing on the screen)"}</pre>`

  // shortcut: one watched session at a time; keep a set of them if several are wanted
  let watched = null
  const unwatch = { text: "Stop watching", callback_data: "uw:" }
  // The stream message loses its buttons and says so: a toast alone leaves it looking live
  const stopWatching = async () => {
    const was = watched
    watched = null
    if (!was || !was.message) return
    const head = `⏹ Stopped watching <b>${escape(was.title)}</b>`
    await bot.edit(was.message, was.kind === "terminal" ? `${head}\n${was.text}` : `${head}.`).catch(() => {})
  }

  // ---- AI Agent ---------------------------------------------------------------------------------
  const sessionOf = (id) => agents.saved().find((item) => item.id === id)
  const agentTitle = (id) => {
    const session = sessionOf(id) || {}
    const project = (kernel.store.get("projects") || []).find((item) => item.id === session.project_id)
    return [cut(session.title || "AI Agent", 80), project && project.name].filter(Boolean).join(" · ")
  }
  const agentName = (id) => `[${numberOf("agent", id)}] ${agentTitle(id)}`
  const statuses = new Map() // the last status of each session
  const lastWords = new Map()
  const asked = new Map() // question id -> { session, sent: the promise of the message id }
  const streamed = new Set() // tools of the watched session that were sent
  let on = true
  const told = new Set(["ask", "status", "message", "tool", "error"]) // not the many pieces of a message while it is written
  agents.watchers.add((live, event) => {
    if (!on || !told.has(event.type) || !bot.ready()) return
    const target = { kind: "agent", id: live.id }
    if (event.type === "ask" && !event.outcome) {
      const sent = bot.send(`❓ <b>${escape(agentName(live.id))}</b> asks to ${event.kind === "edit" ? "change" : "run"}:\n<pre>${escape(cut(event.title, SCREEN_CHARS))}</pre>`, {
        target,
        buttons: [[{ text: "Allow", callback_data: `aa:${event.id}:1` }, { text: "Deny", callback_data: `aa:${event.id}:0` }]],
      }).catch(() => null)
      asked.set(event.id, { session: live.id, sent })
    } else if (event.type === "ask") {
      const question = asked.get(event.id)
      if (!question) return
      asked.delete(event.id)
      question.sent.then((id) => bot.edit(id, `${{ allowed: "✅ Allowed", denied: "⛔ Denied" }[event.outcome] || "Cancelled"}: <b>${escape(agentName(live.id))}</b>\n<pre>${escape(cut(event.title, SCREEN_CHARS))}</pre>`)).catch(() => {})
    } else if (event.type === "status") {
      const was = statuses.get(live.id)
      statuses.set(live.id, event.status)
      if (event.status === "ready" && ["working", "waiting"].includes(was)) {
        const words = lastWords.get(live.id)
        bot.send(`✅ <b>${escape(agentName(live.id))}</b> finished.${words ? `\n\n${escape(cut(words, SCREEN_CHARS))}` : ""}`, { target }).catch(() => {})
      }
    } else if (event.type === "message") {
      lastWords.set(live.id, plain(event.html))
      if (watched && watched.kind === "agent" && watched.id === live.id) bot.send(escape(cut(plain(event.html), SCREEN_CHARS)), { target }).catch(() => {})
    } else if (event.type === "tool" && ["completed", "failed"].includes(event.status) && watched && watched.kind === "agent" && watched.id === live.id && !streamed.has(event.id)) {
      streamed.add(event.id)
      bot.send(`▸ <code>${escape(cut(event.title, 300))}</code> — ${event.status}`, { target }).catch(() => {})
    } else if (event.type === "error") {
      bot.send(`⚠️ <b>${escape(agentName(live.id))}</b>: ${escape(cut(event.text || "", SCREEN_CHARS))}`, { target }).catch(() => {})
    }
  })
  bot.button("aa", (rest) => {
    const [question, yes] = rest.split(":")
    const found = asked.get(question)
    if (!found) return "This question is no longer open."
    agents.answer({ id: found.session }, question, yes === "1")
    audit(`${yes === "1" ? "allowed" : "refused"} the AI Agent something in ${agentTitle(found.session)}, on Telegram`)
    return yes === "1" ? "Allowed" : "Denied"
  })
  bot.reply("agent", async (target, text, message, files) => {
    const session = sessionOf(target.id)
    if (!session) throw new Error("This session is gone.")
    const attached = []
    for (const { name, data } of files) attached.push(await agents.attach(session, name, data))
    await agents.prompt(session, text, attached)
    audit(`asked the AI Agent in ${agentTitle(target.id)}, on Telegram`)
  })

  // ---- terminals ------------------------------------------------------------------------------
  const seen = new Map()
  bot.button("tk", (rest) => {
    const [ref, key] = rest.split(":")
    if (!KEYS[key]) return ""
    press(shellOf(ref), KEYS[key])
    return `Pressed ${KEY_NAMES[key]}`
  })
  bot.reply("terminal", async (target, text, message, files) => {
    const shell = kernel.shell && kernel.shell.get(target.id)
    if (!shell || shell.done) throw new Error("This terminal has ended.")
    if (!files.length) return type(shell, text)
    // the text first: cmd would open or run a path at the start of the line
    type(shell, `${text || "See the attached files."} ${await save(shell, files)}`)
  })
  const look = async (now = Date.now()) => {
    if (!bot.ready()) return
    for (const { type: what, shell } of step(seen, shells(), now)) {
      if (what === "waits") await bot.send(`⏸ <b>${escape(terminalName(shell))}</b> waits.\n${shown(shell)}`, { target: { kind: "terminal", id: shell.id }, buttons: keyRow(shell) }).catch(() => {})
      else await bot.send(`⏹ <b>${escape(terminalName(shell))}</b> ended.`).catch(() => {})
    }
    if (watched && watched.kind === "terminal" && now - watched.at >= STREAM) {
      watched.at = now
      const shell = kernel.shell.get(watched.id)
      if (!shell || shell.done) return stopWatching()
      const text = shown(shell)
      if (text !== watched.text && watched.message) {
        watched.text = text
        await bot.edit(watched.message, `👁 <b>${escape(terminalName(shell))}</b>\n${text}`, { buttons: [...keyRow(shell), [unwatch]] }).catch(() => {})
      }
    }
  }
  const timer = every(() => { look().catch(() => {}) }, TICK)
  if (timer && timer.unref) timer.unref()

  // ---- streaming ------------------------------------------------------------------------------
  bot.command("sessions", "what runs now, to watch one", () => {
    const terminals = shells().filter((shell) => !shell.done)
    const open = [...agents.live.values()].filter((live) => (sessionOf(live.id) || {}).title)
    if (!terminals.length && !open.length) return bot.send("Nothing runs in Pinokio now.")
    const rows = [
      ...terminals.map((shell) => [{ text: `👁 ${cut(terminalName(shell), 60)}`, callback_data: `w:t:${numberOf("terminal", shell.id)}` }]),
      ...open.map((live) => [{ text: `👁 ${cut(agentName(live.id), 60)} (${live.status})`, callback_data: `w:a:${live.id}` }]),
    ]
    return bot.send("Choose a session to watch:", { buttons: rows })
  })
  bot.command("unwatch", "stop watching a session", async () => {
    const was = watched
    await stopWatching()
    return bot.send(was ? "Stopped watching." : "No session is watched.")
  })
  bot.button("uw", async () => {
    await stopWatching()
    return "Stopped watching"
  })
  const watchTerminal = async (shell) => {
    await stopWatching()
    const text = shown(shell)
    const mine = (watched = { kind: "terminal", id: shell.id, title: terminalName(shell), at: Date.now(), text, message: null })
    mine.message = await bot.send(`👁 <b>${escape(mine.title)}</b>\n${text}`, { target: { kind: "terminal", id: shell.id }, buttons: [...keyRow(shell), [unwatch]] })
  }
  const watchAgent = async (id, what = "Its messages and tools come here.") => {
    await stopWatching()
    const mine = (watched = { kind: "agent", id, title: agentName(id), message: null })
    streamed.clear()
    const number = numberOf("agent", id)
    mine.message = await bot.send(`👁 Watching <b>${escape(mine.title)}</b>. ${what} Write <code>${number}: text</code> to write to it, or reply to this message.`, { target: { kind: "agent", id }, buttons: [[unwatch]] })
  }
  bot.button("w", async (rest) => {
    const [kind, id] = [rest.slice(0, 1), rest.slice(2)]
    if (kind === "t") {
      await watchTerminal(shellOf(id))
      return "Watching"
    }
    if (!agents.live.has(id) || !sessionOf(id)) return "This session is gone."
    await watchAgent(id)
    return "Watching"
  })

  // ---- new sessions ---------------------------------------------------------------------------
  // /new: a project, then what to start in its folder: a coding agent or a plain terminal (as the
  // terminal starters of Pinokio, through terminals.start), or an AI Agent session. Then it is watched.
  const projects = () => kernel.store.get("projects") || []
  const kinds = () => [...(terminals ? [...terminals.providers(), { key: "term", label: "Terminal" }] : []), { key: "agent", label: "AI Agent" }]
  const started = async (message, kind, project) => {
    const id = await terminals.start({ project, provider: kind.key === "term" ? "" : kind.key })
    audit(`started ${kind.label} in ${project.name}, on Telegram`)
    let shell = null
    for (let tries = 0; tries < 60 && !shell; tries += 1) {
      shell = kernel.shell.get(id)
      if (!shell) await new Promise((resolve) => setTimeout(resolve, 500))
    }
    const where = `${escape(kind.label)} in <b>${escape(project.name)}</b>`
    if (!shell) return bot.edit(message, `⚠️ ${where} did not start. Look in Pinokio.`)
    const number = numberOf("terminal", shell.id)
    await bot.edit(message, `▶ ${where} started as <b>[${number}]</b>. Write <code>${number}: text</code> to type to it, or reply to its screen below.`)
    await watchTerminal(shell)
  }
  bot.command("new", "start a session in a project", () => {
    const list = projects()
    if (!list.length) return bot.send("There are no projects yet. Add one on the Projects page of Pinokio.")
    return bot.send("Start a session in which project?", { buttons: list.slice(0, 50).map((project) => [{ text: cut(project.name, 60), callback_data: `n:p:${project.id}` }]) })
  })
  bot.button("n", async (rest, pressed) => {
    const [what, ...more] = rest.split(":")
    const key = what === "s" ? more.shift() : ""
    const project = projects().find((item) => item.id === more.join(":"))
    if (!project) return "This project is not in Pinokio any more."
    const message = pressed.message.message_id
    if (what === "p") {
      const buttons = kinds().map((kind) => ({ text: kind.label, callback_data: `n:s:${kind.key}:${project.id}` }))
      await bot.edit(message, `Start what in <b>${escape(project.name)}</b>?`, { buttons: [buttons.slice(0, 3), buttons.slice(3)].filter((row) => row.length) })
      return ""
    }
    const kind = kinds().find((item) => item.key === key)
    if (!kind) return "This is not offered any more."
    if (kind.key === "agent") {
      const session = agents.create({ id: project.id, project_id: project.id, path: project.path })
      audit(`started the AI Agent in ${project.name}, on Telegram`)
      await bot.edit(message, `▶ New AI Agent session in <b>${escape(project.name)}</b>.`)
      await watchAgent(session.id, "It waits for its first request.")
      return "Started"
    }
    await bot.edit(message, `⏳ Starting ${escape(kind.label)} in <b>${escape(project.name)}</b>…`)
    // in the background: a terminal takes a while to start, and the bot must go on hearing
    started(message, kind, project).catch((error) => bot.send(`⚠️ ${escape(error.message)}`).catch(() => {}))
    return "Starting"
  })

  return {
    look,
    stop: () => {
      on = false
      clearInterval(timer)
    },
  }
}

module.exports = telegramSessions
module.exports.step = step
module.exports.plain = plain
module.exports.terminalTitle = terminalTitle
