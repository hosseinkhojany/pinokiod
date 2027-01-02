// What the Telegram bot (telegram.js) tells about sessions, and what its users can do there.
//
// The owner hears of all sessions. The others hear of those they started, wrote to or watch. An admin of the
// People list can do what the owner can. Developers and viewers can do what people.js lets them do on the
// pages: see and use the terminals of their projects, and no AI Agent. That is asked each time, not kept.
// The owner also sees who of the others used the session last, if that was on Telegram: 👤 and the name.
//
//   AI Agent (agents.js)     a question with Allow and Deny; "finished" with the agent's last words; errors
//   Terminals (kernel.shell) "waits" when the output stops after a person typed and it worked a while:
//                            the screen, with keys to press and End session; "ended" when such a
//                            terminal is gone. When Claude Code is done, its answer comes instead of the screen,
//                            to read in the message and as a file
//   /sessions                what runs, each with Resume: that session is active in the chat until /unwatch
//                            or until another one is. It is streamed, and what the user writes goes to it
//   /end_idle                the terminals that did nothing for 30 seconds (an empty prompt, or a coding agent
//                            that waits), listed; End ends them after a second press
//   /previous_sessions       what ran before, by project or app, each with Resume: as the list on the page of a
//                            project (shell-sessions.js). For the owner and admins, as there. Resume sends the
//                            chat so far as a file
//   A reply                  to a message of a session goes to it: a message to the agent, or typed
//                            into the terminal with Enter. "2: text" does the same for session [2].
//                            Pictures and files go with it: attached for the agent; for a terminal saved
//                            in .pinokio-temp of its folder, with their paths typed after the text
//   /new                     a project, then Claude, Codex, Gemini, a terminal or the AI Agent in its folder
//   /make_app                a project, then a coding agent that makes an app of it, as the button on the page of
//                            the project. For the owner and admins, as there
//
// Terminals are looked at every 2 seconds; nothing is added where their output passes.
const crypto = require("crypto")
const path = require("path")
const escape = require("escape-html")
const TerminalApi = require("../../kernel/api/terminal")
const richText = require("./telegram_rich")

const TICK = 2000
const QUIET = 3000 // no new output for this long: it waits (a page calls a terminal idle after 3 s too)
const WORK = 2000 // the output after the last key ran this long: not only the echo of typing, as tab-idle-notifier.js
const STREAM = 3000
const IDLE = 30_000 // /end_idle: a session that did nothing for this long is idle. Not the /idle_time of the automatic stop
const SCREEN_LINES = 25
const SCREEN_CHARS = 3500 // a message has at most 4096
const PAGE = 8 // previous sessions in one message
const QUESTION = 300 // characters of the question above an answer; a caption has room for 1024
const KEYS = { 1: "1", 2: "2", 3: "3", 4: "4", up: "\x1b[A", down: "\x1b[B", enter: "\r", esc: "\x1b" }
const KEY_NAMES = { 1: "1", 2: "2", 3: "3", 4: "4", up: "↑", down: "↓", enter: "Enter", esc: "Esc" }
const KEY_ROWS = [["1", "2", "3", "4"], ["up", "down", "enter", "esc"]]

const cut = (value, limit) => (value.length > limit ? `${value.slice(0, limit - 1)}…` : value)
// The text of the html the agent's message was made into (agents.js)
const plain = (html) => String(html || "")
  .replace(/<br\s*\/?>|<\/(p|li|h\d|pre|blockquote|tr)>/gi, "\n").replace(/<[^>]+>/g, "")
  .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&")
  .replace(/\n{3,}/g, "\n\n").trim()

const ago = (time) => {
  const minutes = Math.max(0, Math.round((Date.now() - time) / 60_000))
  if (minutes < 60) return minutes ? `${minutes}m ago` : "just now"
  const hours = Math.round(minutes / 60)
  return hours < 24 ? `${hours}h ago` : `${Math.round(hours / 24)}d ago`
}

// What a terminal is called: the name of the session in it, if that is known, else what it was started with,
// else its program (as shell-sessions.js), and its folder
function terminalTitle(shell, name = "") {
  const line = name || (typeof shell.source_message === "string" ? shell.source_message.trim().split("\n")[0] : "")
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
// { type: "waits" | "ended", shell }. Only terminals a person typed in count: scripts run many. And those that
// began with a request, which have `since`: there each time that it works and then waits is told.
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
    const asked = Math.max(typed, was.since || 0)
    if (output !== was.output) {
      if (was.since && now - was.changed >= QUIET) was.since = now
      was.output = output
      was.changed = now
    } else if (asked && was.toldFor !== asked && was.changed - asked >= WORK && now - was.changed >= QUIET) {
      was.toldFor = asked
      told.push({ type: "waits", shell })
    }
  }
  for (const [id, was] of seen) {
    if (here.has(id)) continue
    seen.delete(id)
    if (was.shell.lastUserInputAt || was.since) told.push({ type: "ended", shell: was.shell })
  }
  return told
}

function telegramSessions(bot, { kernel, agents, terminals, every = setInterval }) {
  const { people } = bot
  const audit = ({ person }, what) => people.audit(person ? person.name : "Telegram", `${what}, on Telegram`)
  const full = ({ person }) => !person || person.role === "admin"
  // Whether a user may see a session or, with write, type into it: what a page of that person could ask
  const may = (user, { kind, id }, write = false) => full(user)
    || (kind === "terminal" && Boolean(people.socketRequest(user.person, write ? { id, key: "" } : { id, method: "kernel.bin.exec", mode: "listen" })))
  const shells = () => (kernel.shell && Array.isArray(kernel.shell.shells) ? kernel.shell.shells : [])
  // Each session the bot names gets a number, from 1 up, never given again: "2: text" goes to [2].
  // Buttons use it too: their data has room for 64 bytes, and ids of terminals hold folders.
  // shortcut: in memory, so the numbers start at 1 again when Pinokio restarts; keep them in a file if that matters
  const numbers = new Map() // number -> { kind: "terminal" | "agent", id, used: the chats that started it or wrote to it }
  const numberOf = (kind, id) => {
    for (const [number, target] of numbers) if (target.kind === kind && target.id === id) return number
    numbers.set(numbers.size + 1, { kind, id, used: new Set() })
    return numbers.size
  }
  const lastUsers = new Map() // id of a session -> { person, at }: who used it last on Telegram
  const use = (user, kind, id) => {
    numbers.get(numberOf(kind, id)).used.add(user.chat)
    lastUsers.set(id, { person: user.person, at: Date.now() })
    if (kind === "terminal") people.typed(user.person, kernel.shell.get(id)) // before the keys that follow
  }
  // For the owner: which other person used a session last. typed: when a terminal got its last key. A later one came
  // from a page, which does not say whose it was; Enter follows a text from here after 150 ms
  const whoUsed = (user, id, typed = 0) => {
    const { person, at } = lastUsers.get(id) || {}
    return !user.person && person && typed - at < 1000 ? ` 👤 ${escape(person.name)}` : ""
  }
  bot.numbered((number, user) => {
    const target = numbers.get(number)
    return target && may(user, target) ? target : undefined
  })
  const terminalOf = (user, id, write) => {
    if (!may(user, { kind: "terminal", id }, write)) throw new Error(write && may(user, { kind: "terminal", id }) ? "You can only look at this session." : "You have no access to this session.")
    const shell = kernel.shell && kernel.shell.get(id)
    if (!shell || shell.done) throw new Error("This terminal has ended.")
    return shell
  }
  const shellOf = (user, ref, write) => terminalOf(user, (numbers.get(Number(ref)) || {}).id, write)
  const names = new Map() // id of a terminal -> the name of the coding agent's session in it
  const uris = new Map() // id of a terminal -> the uri of that session, "claude:<id>"
  const states = new Map() // id of a terminal -> "done" when its coding agent asks nothing, "asks" when a dialog is open in it
  const answered = new Map() // id of a terminal -> the last answer of its session that was sent as a file
  const titleOf = (shell) => terminalTitle(shell, names.get(shell.id))
  const terminalName = (shell) => `[${numberOf("terminal", shell.id)}] ${titleOf(shell)}`
  // The sessions of coding agents that run in terminals: uri -> id of the terminal. Learns their names too
  const running = async () => {
    const found = new Map()
    const inside = terminals ? await terminals.agents().catch(() => new Map()) : new Map()
    for (const shell of shells()) {
      if (shell.done) continue
      const agent = inside.get(shell.id)
      // "Claude" stands for a session without a name (shell_agent_sessions.js)
      if (agent && (agent.name !== "Claude" || !names.has(shell.id))) names.set(shell.id, agent.name)
      if (agent) uris.set(shell.id, agent.uri)
      states.set(shell.id, agent && agent.idle ? (agent.done ? "done" : "asks") : "")
      const [, provider, session] = /^shell\/terminals-([a-z]+)-([^?]+)/.exec(shell.id) || []
      if (agent || session) found.set(agent ? agent.uri : `${provider}:${session}`, shell.id)
    }
    return found
  }
  const press = (shell, key) => {
    shell.setUserActive(true) // as keys from a page (socket.js)
    kernel.shell.emit({ id: shell.id, emit: key })
  }
  const type = (shell, text, enter = true) => {
    shell.setUserActive(true)
    kernel.shell.emit({ id: shell.id, emit: text, paste: true })
    // Enter apart from the pasted text, a moment later, as a person would press it
    if (enter) setTimeout(() => press(shell, "\r"), 150)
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
  const isActive = (chat, { kind, id }) => {
    const item = watched.get(chat)
    return Boolean(item && item.kind === kind && item.id === id)
  }
  const RESUME = "▶ Resume"
  // none for those who can only look
  const keyRows = (user, shell) => (may(user, { kind: "terminal", id: shell.id }, true) ? [
    ...KEY_ROWS.map((row) => row.map((key) => ({ text: KEY_NAMES[key], callback_data: `tk:${numberOf("terminal", shell.id)}:${key}` }))),
    [
      ...(isActive(user.chat, { kind: "terminal", id: shell.id }) ? [] : [{ text: RESUME, callback_data: `w:t:${numberOf("terminal", shell.id)}` }]),
      { text: "⏹ End session", callback_data: `te:${numberOf("terminal", shell.id)}` },
    ],
  ] : [])
  const shown = (shell) => `<pre>${escape(screen(shell)) || "(nothing on the screen)"}</pre>`

  // An open dialog. A quote and not the black box of the live screen, so that the two are not mixed up
  const question = (shell, who) => {
    const text = screen(shell).split("\n").filter((line) => !/^\s*[\u2500-\u257f.·-]{5,}\s*$/.test(line)).join("\n").replace(/\n{3,}/g, "\n\n").trim()
    return `❓ <b>Your answer is needed</b>\n${escape(terminalName(shell))}${who}\n<blockquote>${escape(text) || "(nothing on the screen)"}</blockquote>\nPress a number, or ↓ ↑ and then Enter. This message does not change.`
  }

  // The session that is active in a chat: it is streamed there, and gets what is written without a number
  const watched = new Map() // chat -> { kind, id, title, message, ... }
  bot.active((user) => {
    const item = watched.get(user.chat)
    return item && may(user, item) ? item : undefined
  })
  const ACTIVE = "is active: what you write here goes to it."
  const streamHead = (user, shell) => `👁 <b>${escape(terminalName(shell))}</b>${may(user, { kind: "terminal", id: shell.id }, true) ? ` ${ACTIVE}` : ""}`
  const unwatch = { text: "Stop watching", callback_data: "uw:" }
  // The stream message loses its buttons and says so: a toast alone leaves it looking live
  const stopWatching = async (chat) => {
    const was = watched.get(chat)
    watched.delete(chat)
    if (!was || !was.message) return
    const head = `⏹ Stopped watching <b>${escape(was.title)}</b>`
    await bot.edit(was.message, was.kind === "terminal" ? `${head}\n${was.text}` : `${head}.`, { chat }).catch(() => {})
  }
  // The users who watch a session, and those who hear of it
  const watchersOf = (kind, id) => bot.users().filter((user) => isActive(user.chat, { kind, id }) && may(user, { kind, id }))
  const hearersOf = (kind, id) => {
    const { used } = numbers.get(numberOf(kind, id))
    const watching = new Set(watchersOf(kind, id).map((user) => user.chat))
    return bot.users().filter((user) => !user.person || watching.has(user.chat) || (used.has(user.chat) && may(user, { kind, id })))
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
  const asked = new Map() // question id -> { session, sent: [{ chat, message: the promise of its id }] }
  let on = true
  const told = new Set(["ask", "status", "message", "tool", "error"]) // not the many pieces of a message while it is written
  agents.watchers.add((live, event) => {
    if (event.type === "user") lastUsers.delete(live.id) // a new message, maybe from a page; one from here is noted after it
    if (!on || !told.has(event.type) || !bot.ready()) return
    const target = { kind: "agent", id: live.id }
    const nameFor = (user) => `<b>${escape(agentName(live.id))}</b>${whoUsed(user, live.id)}`
    const tell = (users, html) => {
      for (const user of users) tellOne(user.chat, html(user))
    }
    const tellOne = (chat, html) => {
      bot.send(html, { chat, target, buttons: isActive(chat, target) ? undefined : [[{ text: RESUME, callback_data: `w:a:${live.id}` }]] }).catch(() => {})
    }
    if (event.type === "ask" && !event.outcome) {
      const sent = hearersOf("agent", live.id).map((user) => ({ chat: user.chat, message: bot.send(`❓ ${nameFor(user)} asks to ${event.kind === "edit" ? "change" : "run"}:\n<pre>${escape(cut(event.title, SCREEN_CHARS))}</pre>`, {
        chat: user.chat,
        target,
        buttons: [[{ text: "Allow", callback_data: `aa:${event.id}:1` }, { text: "Deny", callback_data: `aa:${event.id}:0` }]],
      }).catch(() => null) }))
      asked.set(event.id, { session: live.id, sent })
    } else if (event.type === "ask") {
      const question = asked.get(event.id)
      if (!question) return
      asked.delete(event.id)
      const html = `${{ allowed: "✅ Allowed", denied: "⛔ Denied" }[event.outcome] || "Cancelled"}: <b>${escape(agentName(live.id))}</b>\n<pre>${escape(cut(event.title, SCREEN_CHARS))}</pre>`
      for (const { chat, message } of question.sent) message.then((id) => bot.edit(id, html, { chat })).catch(() => {})
    } else if (event.type === "status") {
      const was = statuses.get(live.id)
      statuses.set(live.id, event.status)
      if (event.status === "ready" && ["working", "waiting"].includes(was)) {
        const words = lastWords.get(live.id)
        tell(hearersOf("agent", live.id), (user) => `✅ ${nameFor(user)} finished.${words ? `\n\n${escape(cut(words, SCREEN_CHARS))}` : ""}`)
      }
    } else if (event.type === "message") {
      lastWords.set(live.id, plain(event.html))
      tell(watchersOf("agent", live.id), () => escape(cut(plain(event.html), SCREEN_CHARS)))
    } else if (event.type === "tool" && ["completed", "failed"].includes(event.status)) {
      // a tool can end twice (agents.js)
      const users = watchersOf("agent", live.id).filter(({ chat }) => !watched.get(chat).tools.has(event.id))
      for (const { chat } of users) watched.get(chat).tools.add(event.id)
      tell(users, () => `▸ <code>${escape(cut(event.title, 300))}</code> — ${event.status}`)
    } else if (event.type === "error") {
      tell(hearersOf("agent", live.id), (user) => `⚠️ ${nameFor(user)}: ${escape(cut(event.text || "", SCREEN_CHARS))}`)
    }
  })
  bot.button("aa", (rest, user) => {
    const [question, yes] = rest.split(":")
    const found = asked.get(question)
    if (!found) return "This question is no longer open."
    if (!may(user, { kind: "agent" })) return "You have no access to this session."
    agents.answer({ id: found.session }, question, yes === "1")
    use(user, "agent", found.session)
    audit(user, `${yes === "1" ? "allowed" : "refused"} the AI Agent something in ${agentTitle(found.session)}`)
    return yes === "1" ? "Allowed" : "Denied"
  })
  bot.reply("agent", async (target, text, user, files) => {
    if (!may(user, target)) throw new Error("You have no access to this session.")
    const session = sessionOf(target.id)
    if (!session) throw new Error("This session is gone.")
    const attached = []
    for (const { name, data } of files) attached.push(await agents.attach(session, name, data))
    await agents.prompt(session, text, attached)
    use(user, "agent", target.id) // after the "user" event; a message that was refused does not count
    audit(user, `asked the AI Agent in ${agentTitle(target.id)}`)
  })

  // ---- terminals ------------------------------------------------------------------------------
  const seen = new Map()
  bot.button("tk", (rest, user) => {
    const [ref, key] = rest.split(":")
    if (!KEYS[key]) return ""
    const shell = shellOf(user, ref, true)
    use(user, "terminal", shell.id)
    press(shell, KEYS[key])
    return `Pressed ${KEY_NAMES[key]}`
  })
  // Ends the terminal with all that runs in it. Asks first: the button is close to the keys
  bot.button("te", async (rest, user, pressed) => {
    const { chat } = user
    const [ref, yes] = rest.split(":")
    const shell = shellOf(user, ref, true)
    const name = `<b>${escape(terminalName(shell))}</b>`
    if (!yes) {
      await bot.send(`End ${name}? All that runs in it stops.`, { chat, buttons: [[{ text: "End session", callback_data: `te:${ref}:1` }, { text: "Cancel", callback_data: `te:${ref}:0` }]] })
      return ""
    }
    const message = pressed.message.message_id
    if (yes !== "1") {
      await bot.edit(message, `${name} goes on.`, { chat })
      return ""
    }
    use(user, "terminal", shell.id)
    shell.setUserActive(true) // look() tells of the end of terminals a person used
    kernel.shell.kill({ id: shell.id })
    audit(user, `ended the terminal ${titleOf(shell)}`)
    await bot.edit(message, `Ending ${name}…`, { chat })
    return "Ending"
  })
  // The terminals that did nothing for 30 seconds: Claude Code that waits for a person for so long (as it says
  // itself), or a terminal with only an empty prompt or another coding agent and no output for so long
  // (idle_terminals.js). A session that answered 10 seconds ago is not idle. A server or a build is not idle, also
  // when it is quiet. Only those that the user may end, as End session
  const idle = async (user) => {
    const now = Date.now()
    const limit = IDLE
    const mine = shells().filter((shell) => !shell.done && may(user, { kind: "terminal", id: shell.id }, true))
    if (!mine.length || !terminals) return []
    const [empty, inside] = await Promise.all([terminals.idle(mine, limit).catch(() => []), terminals.agents().catch(() => new Map())])
    return mine.filter((shell) => {
      const agent = inside.get(shell.id)
      return agent ? agent.idle && now - agent.since >= limit : empty.includes(shell)
    })
  }
  // /end_idle shows which sessions it would end; the button ends those, if they are still idle. The list is kept
  // here and not in the button: its data has room for 64 bytes
  const pending = new Map() // chat -> ids of the terminals that were shown
  bot.command("end_idle", "end all sessions that wait and do nothing", async (words, user) => {
    const { chat } = user
    const list = await idle(user)
    pending.delete(chat)
    if (!list.length) return bot.send("No session is idle now.", { chat })
    pending.set(chat, list.map((shell) => shell.id))
    const names = list.map((shell) => `• ${escape(cut(terminalName(shell), 100))}`).join("\n")
    return bot.send(`End these ${list.length} idle sessions? All that runs in them stops.\n${names}`, { chat, buttons: [[{ text: `End ${list.length}`, callback_data: "ei:1" }, { text: "Cancel", callback_data: "ei:0" }]] })
  })
  bot.button("ei", async (yes, user, pressed) => {
    const { chat } = user
    const message = pressed.message.message_id
    const ids = pending.get(chat)
    pending.delete(chat)
    if (yes !== "1") {
      await bot.edit(message, "These sessions go on.", { chat })
      return ""
    }
    if (!ids) {
      await bot.edit(message, "This list is old. Send /end_idle again.", { chat })
      return ""
    }
    const still = (await idle(user)).filter((shell) => ids.includes(shell.id))
    for (const shell of still) kernel.shell.kill({ id: shell.id })
    if (still.length) audit(user, `ended ${still.length} idle terminals`)
    await bot.edit(message, `Ended ${still.length} of ${ids.length} idle sessions.${still.length < ids.length ? " The others work again or have ended." : ""}`, { chat })
    return "Ending"
  })
  bot.reply("terminal", async (target, text, user, files) => {
    const shell = terminalOf(user, target.id, true)
    const paths = files.length ? await save(shell, files) : "" // can take a while
    use(user, "terminal", shell.id)
    // Only "@name": a coding agent shows the files it finds above its input. Without Enter, so that one can be chosen
    // with the keys; the next message goes behind it
    if (!files.length && /^@\S*$/.test(text)) {
      type(shell, text, false)
      if (!isActive(user.chat, target)) await watchTerminal(user, shell) // to see them
      return
    }
    if (!files.length) return type(shell, text)
    // the text first: cmd would open or run a path at the start of the line
    type(shell, `${text || "See the attached files."} ${paths}`)
  })
  // The whole last answer of a coding agent, if it has not been sent yet: the screen shows only its last lines
  const answerOf = async (shell) => {
    const answer = uris.has(shell.id) && terminals && terminals.answer ? await terminals.answer(uris.get(shell.id)).catch(() => null) : null
    if (!answer || answered.get(shell.id) === answer.id) return null
    answered.set(shell.id, answer.id)
    return answer
  }
  // The answer to read in the message, as much as it can hold, and all of it as a file. When Telegram does not take that,
  // the file with the start of the answer. Gives back the id of the message, or null
  const sendAnswer = (shell, answer, rich, who, chat) => {
    const options = { chat, target: { kind: "terminal", id: shell.id } }
    const title = `📝 <b>${escape(cut(terminalName(shell), 200))}</b>${who}`
    const quote = answer.question ? `<blockquote>${escape(cut(answer.question.replace(/\s+/g, " "), QUESTION))}</blockquote>` : ""
    const more = rich.whole ? "" : "<p><i>The answer is longer than a message can be. All of it is in the file.</i></p>"
    return bot.rich(`<p>${title}</p>${quote}${rich.html}${more}<hr/>`, "answer.md", answer.text, options).catch((error) => {
      console.log("[telegram] the answer goes as a file only:", error.message)
      const head = `${title}\n${quote}`
      return bot.document("answer.md", answer.text, `${head}\n${escape(cut(answer.text, 1000 - plain(head).length))}`, options)
    }).catch(() => null)
  }
  const look = async (now = Date.now()) => {
    if (!bot.ready()) return
    const news = step(seen, shells(), now)
    if (news.length) await running() // for the names, and who is done
    for (const { type: what, shell } of news) {
      const answer = what === "waits" ? await answerOf(shell) : null
      const rich = answer && richText(answer.text)
      for (const user of hearersOf("terminal", shell.id)) {
        const who = whoUsed(user, shell.id, shell.lastUserInputAt)
        // before the screen, so that the keys stay at the end of the chat
        const told = answer && await sendAnswer(shell, answer, rich, who, user.chat)
        if (told && states.get(shell.id) === "done") continue // the answer says it all; a question needs the screen and its keys
        if (what === "waits") await bot.send(states.get(shell.id) === "asks" ? question(shell, who) : `⏸ <b>${escape(terminalName(shell))}</b>${who} waits.\n${shown(shell)}`, { chat: user.chat, target: { kind: "terminal", id: shell.id }, buttons: keyRows(user, shell) }).catch(() => {})
        else await bot.send(`⏹ <b>${escape(terminalName(shell))}</b>${who} ended.`, { chat: user.chat }).catch(() => {})
      }
    }
    for (const [chat, mine] of [...watched]) {
      if (mine.kind !== "terminal" || now - mine.at < STREAM) continue
      mine.at = now
      const user = bot.user(chat)
      const shell = kernel.shell.get(mine.id)
      // ended, or no longer for this user
      if (!shell || shell.done || !user || !may(user, mine)) {
        await stopWatching(chat)
        continue
      }
      const text = shown(shell)
      if (text !== mine.text && mine.message) {
        mine.text = text
        await bot.edit(mine.message, `${streamHead(user, shell)}\n${text}`, { chat, buttons: [...keyRows(user, shell), [unwatch]] }).catch(() => {})
      }
    }
  }
  const timer = every(() => { look().catch(() => {}) }, TICK)
  if (timer && timer.unref) timer.unref()

  // ---- streaming ------------------------------------------------------------------------------
  bot.command("sessions", "what runs now, to resume one here", async (words, user) => {
    const { chat } = user
    await running() // for the names
    const terminals = shells().filter((shell) => !shell.done && may(user, { kind: "terminal", id: shell.id }))
    const open = [...agents.live.values()].filter((live) => (sessionOf(live.id) || {}).title && may(user, { kind: "agent", id: live.id }))
    if (!terminals.length && !open.length) return bot.send(full(user) ? "Nothing runs in Pinokio now." : "Nothing runs in your projects now.", { chat })
    const rows = [
      ...terminals.map((shell) => [{ text: `▶ ${cut(terminalName(shell), 60)}`, callback_data: `w:t:${numberOf("terminal", shell.id)}` }]),
      ...open.map((live) => [{ text: `▶ ${cut(agentName(live.id), 60)} (${live.status})`, callback_data: `w:a:${live.id}` }]),
    ]
    return bot.send("Which session do you want to resume here? You see it live, and what you write goes to it.", { chat, buttons: rows })
  })
  bot.command("unwatch", "leave the active session; it goes on", async (words, { chat }) => {
    const was = watched.has(chat)
    await stopWatching(chat)
    return bot.send(was ? "Stopped watching." : "No session is watched.", { chat })
  })
  bot.button("uw", async (rest, { chat }) => {
    await stopWatching(chat)
    return "Stopped watching"
  })
  const watchTerminal = async (user, shell) => {
    const { chat } = user
    await stopWatching(chat)
    const text = shown(shell)
    const mine = { kind: "terminal", id: shell.id, title: terminalName(shell), at: Date.now(), text, message: null }
    watched.set(chat, mine)
    mine.message = await bot.send(`${streamHead(user, shell)}\n${text}`, { chat, target: { kind: "terminal", id: shell.id }, buttons: [...keyRows(user, shell), [unwatch]] })
  }
  const watchAgent = async ({ chat }, id, what = "Its messages and tools come here.") => {
    await stopWatching(chat)
    const mine = { kind: "agent", id, title: agentName(id), message: null, tools: new Set() } // tools: those that were told
    watched.set(chat, mine)
    mine.message = await bot.send(`👁 <b>${escape(mine.title)}</b> ${ACTIVE} ${what}`, { chat, target: { kind: "agent", id }, buttons: [[unwatch]] })
  }
  bot.button("w", async (rest, user) => {
    const [kind, id] = [rest.slice(0, 1), rest.slice(2)]
    if (kind === "t") {
      await watchTerminal(user, shellOf(user, id))
      return "Active"
    }
    if (!may(user, { kind: "agent", id })) return "You have no access to this session."
    if (!agents.live.has(id) || !sessionOf(id)) return "This session is gone."
    await watchAgent(user, id)
    return "Active"
  })

  // ---- new sessions ---------------------------------------------------------------------------
  // /new: a project, then what to start in its folder: a coding agent or a plain terminal (as the
  // terminal starters of Pinokio, through terminals.start), or an AI Agent session. Then it is active.
  const projects = (user) => (kernel.store.get("projects") || []).filter((project) => full(user) || (user.person.role === "developer" && people.has(user.person, project.id)))
  const kinds = (user) => [...(terminals ? [...terminals.providers(), { key: "term", label: "Terminal" }] : []), ...(full(user) ? [{ key: "agent", label: "AI Agent" }] : [])]
  // Waits for a terminal that was started, and makes it active. what: what it is, in html
  const opened = async (user, message, what, id) => {
    const { chat } = user
    let shell = null
    for (let tries = 0; tries < 60 && !shell; tries += 1) {
      shell = kernel.shell.get(id)
      if (!shell) await new Promise((resolve) => setTimeout(resolve, 500))
    }
    if (!shell) return bot.edit(message, `⚠️ ${what} did not start. Look in Pinokio.`, { chat })
    use(user, "terminal", shell.id)
    await bot.edit(message, `▶ ${what} started as <b>[${numberOf("terminal", shell.id)}]</b>.`, { chat })
    await watchTerminal(user, shell)
  }
  // in the background: a terminal takes a while to start, and the bot must go on hearing
  const open = (user, message, what, start) => start()
    .then((id) => opened(user, message, what, id))
    .catch((error) => bot.send(`⚠️ ${escape(error.message)}`, { chat: user.chat }).catch(() => {}))
  const NO_PROJECTS = "There are no projects yet. Add one on the Projects page of Pinokio."
  const projectRows = (list, prefix) => list.slice(0, 50).map((project) => [{ text: cut(project.name, 60), callback_data: `${prefix}:${project.id}` }])
  bot.command("new", "start a session in a project", (words, user) => {
    const { chat } = user
    const list = projects(user)
    if (!list.length) return bot.send(full(user) ? NO_PROJECTS : "There is no project where you can start a session. The owner of this Pinokio decides that on its People page.", { chat })
    return bot.send("Start a session in which project?", { chat, buttons: projectRows(list, "n:p") })
  })
  bot.button("n", async (rest, user, pressed) => {
    const { chat } = user
    const [what, ...more] = rest.split(":")
    const key = what === "s" ? more.shift() : ""
    const project = projects(user).find((item) => item.id === more.join(":"))
    if (!project) return "This project is not in Pinokio any more."
    const message = pressed.message.message_id
    if (what === "p") {
      const buttons = kinds(user).map((kind) => ({ text: kind.label, callback_data: `n:s:${kind.key}:${project.id}` }))
      await bot.edit(message, `Start what in <b>${escape(project.name)}</b>?`, { chat, buttons: [buttons.slice(0, 3), buttons.slice(3)].filter((row) => row.length) })
      return ""
    }
    const kind = kinds(user).find((item) => item.key === key)
    if (!kind) return "This is not offered any more."
    if (kind.key === "agent") {
      const session = agents.create({ id: project.id, project_id: project.id, path: project.path })
      audit(user, `started the AI Agent in ${project.name}`)
      use(user, "agent", session.id)
      await bot.edit(message, `▶ New AI Agent session in <b>${escape(project.name)}</b>.`, { chat })
      await watchAgent(user, session.id, "It waits for its first request.")
      return "Started"
    }
    await bot.edit(message, `⏳ Starting ${escape(kind.label)} in <b>${escape(project.name)}</b>…`, { chat })
    audit(user, `started ${kind.label} in ${project.name}`)
    open(user, message, `${escape(kind.label)} in <b>${escape(project.name)}</b>`, async () => terminals.start({ project, provider: kind.key === "term" ? "" : kind.key }))
    return "Starting"
  })

  // ---- apps -------------------------------------------------------------------------------------
  // /make_app: a project, then the coding agent that writes its launcher in a folder of My Apps. It starts with
  // its request, so the chat hears when it asks or is done before anybody typed.
  const NO_APPS = "Only the owner and the admins of this Pinokio can make an app."
  const makeApp = async (user, message, project, kind, name) => {
    const what = `${escape(kind.label)} for the app of <b>${escape(project.name)}</b>`
    try {
      const id = await terminals.makeApp({ project, provider: kind.key, name })
      audit(user, `started ${kind.label} to make an app of ${project.name}`)
      await opened(user, message, what, id)
      const shell = kernel.shell.get(id)
      if (shell) seen.set(id, { shell, output: shell.monitor || "", changed: Date.now(), toldFor: 0, since: Date.now() })
    } catch (error) {
      // the name is taken, or none can be made from the name of the project
      const again = [400, 409].includes(error.status)
      if (again) bot.remember(user.chat, message, { kind: "app-name", project: project.id, provider: kind.key })
      await bot.edit(message, `⚠️ ${escape(cut(error.message, 500))}${again ? " Reply to this message with another name for the app." : ""}`, { chat: user.chat }).catch(() => {})
    }
  }
  const making = (project, kind) => `⏳ Starting ${escape(kind.label)} to make an app of <b>${escape(project.name)}</b>…`
  const coders = () => (terminals ? terminals.providers() : [])
  bot.command("make_app", "make an app of a project: a coding agent writes its launcher", (words, user) => {
    const { chat } = user
    if (!full(user)) return bot.send(NO_APPS, { chat })
    const list = projects(user)
    return list.length ? bot.send("Make an app of which project?", { chat, buttons: projectRows(list, "m:p") }) : bot.send(NO_PROJECTS, { chat })
  })
  bot.button("m", async (rest, user, pressed) => {
    if (!full(user)) return NO_APPS
    const { chat } = user
    const [key, id] = rest.split(":")
    const project = projects(user).find((item) => item.id === id)
    if (!project) return "This project is not in Pinokio any more."
    const message = pressed.message.message_id
    if (key === "p") {
      await bot.edit(message, `Which coding agent makes the app of <b>${escape(project.name)}</b>? It writes a launcher in a folder of My Apps. The project stays where it is.`, { chat, buttons: [coders().map((kind) => ({ text: kind.label, callback_data: `m:${kind.key}:${id}` }))] })
      return ""
    }
    const kind = coders().find((item) => item.key === key)
    if (!kind) return "This is not offered any more."
    await bot.edit(message, making(project, kind), { chat })
    makeApp(user, message, project, kind) // not waited for, as open()
    return "Starting"
  })
  bot.reply("app-name", async (target, text, user) => {
    if (!full(user)) throw new Error(NO_APPS)
    const project = projects(user).find((item) => item.id === target.project)
    const kind = coders().find((item) => item.key === target.provider)
    if (!project || !kind) throw new Error("This project is not in Pinokio any more.")
    makeApp(user, await bot.send(making(project, kind), { chat: user.chat }), project, kind, text)
  })

  // ---- previous sessions ------------------------------------------------------------------------
  // The apps of My Apps as something to choose, next to the projects. An app has no id but the name of its folder,
  // which can be too long for a button
  const apps = () => people.appNames().map((folder) => ({ id: `app-${crypto.createHash("sha1").update(folder).digest("hex").slice(0, 12)}`, name: `${folder} (app)`, folder }))
  // The sessions of coding agents in the folders of projects, their workspaces and apps that do not run now, the
  // newest first, each with the id of its project or app
  const previous = async () => {
    const runs = await running()
    const places = people.places()
    const installed = apps()
    const appOf = (cwd) => {
      const [name] = path.relative(kernel.path("api"), cwd).split(path.sep)
      return (installed.find((app) => app.folder === name) || {}).id
    }
    const projectOf = new Map() // folder -> the id of its project or app
    return (await terminals.previous()).flatMap((item) => {
      if (!item.resume_capable || runs.has(item.uri) || item.uri.length > 60) return [] // a button has room for 64 bytes
      if (!projectOf.has(item.cwd)) {
        const folder = people.folder(null, item.cwd)
        projectOf.set(item.cwd, folder ? places.find((place) => place.path === folder).project_id : appOf(item.cwd))
      }
      return projectOf.get(item.cwd) ? [{ ...item, project: projectOf.get(item.cwd) }] : []
    })
  }
  const NOT_YOURS = "Only the owner and the admins of this Pinokio see previous sessions."
  bot.command("previous_sessions", "earlier sessions, to resume one", async (words, user) => {
    const { chat } = user
    if (!full(user)) return bot.send(NOT_YOURS, { chat })
    bot.api("sendChatAction", { chat_id: chat, action: "typing" }).catch(() => {}) // the first look takes a while
    const items = terminals ? await previous() : []
    const rows = [...projects(user), ...apps()].map((project) => [project, items.filter((item) => item.project === project.id).length]).filter(([, count]) => count)
    if (!rows.length) return bot.send("There are no previous sessions in the projects and apps.", { chat })
    return bot.send("Previous sessions of which project or app?", { chat, buttons: rows.slice(0, 50).map(([project, count]) => [{ text: `${cut(project.name, 50)} (${count})`, callback_data: `pl:${project.id}:0` }]) })
  })
  bot.button("pl", async (rest, user, pressed) => {
    if (!full(user)) return NOT_YOURS
    const [id, from] = rest.split(":")
    const project = [...projects(user), ...apps()].find((item) => item.id === id)
    if (!project) return "This project or app is not in Pinokio any more."
    const items = (await previous()).filter((item) => item.project === id)
    const start = Number(from) || 0
    const page = items.slice(start, start + PAGE)
    if (!page.length) return "There are no more previous sessions."
    // the last thing that was asked in it, when that is not its name: many can have the same name
    const last = ({ name, summary }) => (summary && !summary.startsWith(name.replace(/…$/, "")) ? `\n${escape(cut(summary.replace(/\s+/g, " "), 120))}` : "")
    const text = page.map((item) => `<b>${escape(cut(item.name, 120))}</b>\n${escape(item.provider_label)} · ${ago(item.timestamp)}${last(item)}`)
    const turn = [
      start > 0 && { text: "◂ Newer", callback_data: `pl:${id}:${Math.max(0, start - PAGE)}` },
      items.length > start + PAGE && { text: "Older ▸", callback_data: `pl:${id}:${start + PAGE}` },
    ].filter(Boolean)
    await bot.edit(pressed.message.message_id, `Previous sessions in <b>${escape(project.name)}</b>, ${start + 1} to ${start + page.length} of ${items.length}:\n\n${text.join("\n\n")}`, {
      chat: user.chat,
      buttons: [...page.map((item) => [{ text: `${RESUME}: ${cut(item.name, 50)}`, callback_data: `pr:${item.uri}` }]), ...(turn.length ? [turn] : [])],
    })
    return ""
  })
  const resuming = new Set() // uris: a second press does not start it twice
  bot.button("pr", async (uri, user) => {
    if (!full(user)) return NOT_YOURS
    if (resuming.has(uri)) return "It is starting."
    const runs = (await running()).get(uri)
    if (runs) {
      await watchTerminal(user, terminalOf(user, runs))
      return "It runs already. Active"
    }
    const item = (await previous()).find((one) => one.uri === uri)
    if (!item) return "This session is not there any more."
    resuming.add(uri)
    const what = `<b>${escape(cut(item.name, 120))}</b>`
    const message = await bot.send(`⏳ Resuming ${what}…`, { chat: user.chat }).catch(() => null)
    audit(user, `resumed "${cut(item.name, 80)}" in ${item.workspace_name}`)
    open(user, message, what, async () => {
      const chat = await terminals.chat(uri).catch(() => "")
      const id = await terminals.resume(item)
      names.set(id, item.name)
      // not waited for, but it is in the queue before the screen, so that the keys stay at the end of the chat
      if (chat) bot.document("chat.md", `# ${item.name.replace(/\s+/g, " ")}\n\n${chat}\n`, `💬 The chat of ${what} so far`, { chat: user.chat, target: { kind: "terminal", id } }).catch(() => {})
      return id
    }).finally(() => resuming.delete(uri))
    return "Resuming"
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
