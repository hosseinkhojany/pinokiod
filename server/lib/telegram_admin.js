// What only the owner of Pinokio can do from Telegram, besides sessions (telegram_sessions.js): what the
// pages People, Projects and Login do. Admins of the People list do not get it here.
//
//   /people        the list; each person has buttons for the role, the projects and apps they may use, their
//                  access code, a link that connects their Telegram, and Remove; for a developer also the rule for
//                  Claude Code (rules.js). "Add person" asks for a name
//   /clone url     clones a Git repository into ~/pinokio-projects and adds it as a project, with its progress
//   /open folder   adds a folder of this computer as a project; without a folder, buttons walk through the folders
//   /login         GitHub and Hugging Face: shows the code to type on their page and tells when it is done
//   /idle_time N   the minutes without output after which an idle terminal stops by itself (idle_terminals.js)
//
// The token of a login stays where the pages keep it. It never goes into a message.
const escape = require("escape-html")
const Access = require("./access")
const { ROLES } = require("./people")
const { idleMinutes } = require("./idle_terminals")

const POLL = 3000
const LOGIN_LIFE = 15 * 60_000
const CLONE_POLL = 2000
const LIST = 40 // buttons in a list; Telegram takes 100 in a message
const FOLDERS = 10 // folders of /open in one message
const NOT_OWNER = "Only the owner of this Pinokio can do this."

const RULE = 2000 // characters of a rule on the screen of a person: a message has room for 4096
const cut = (value, limit) => (value.length > limit ? `${value.slice(0, limit - 1)}…` : value)

function telegramAdmin(bot, { kernel, projects }) {
  const { people } = bot
  const audit = (what) => people.audit("Telegram", `${what}, on Telegram`)
  const only = ({ person }) => { if (person) throw new Error(NOT_OWNER) }
  const command = (name, text, fn) => bot.command(name, text, (words, user) => { only(user); return fn(words, user) })
  const button = (prefix, fn) => bot.button(prefix, (rest, user, pressed) => { only(user); return fn(rest, user, pressed) })
  // A new message for a command; for a button the message it was pressed on changes
  const show = ({ chat }, pressed, html, buttons) => (pressed ? bot.edit(pressed.message.message_id, html, { chat, buttons }) : bot.send(html, { chat, buttons }))
  const ask = (user, pressed, html, yes, no) => show(user, pressed, html, [[{ text: "Yes", callback_data: yes }, { text: "Cancel", callback_data: no }]])
  // Work that takes a while goes on after the update is answered: the bot must go on hearing
  const running = new Set()
  const background = ({ chat }, work) => {
    const run = work().catch((error) => bot.send(`⚠️ ${escape(error.message)}`, { chat }).catch(() => {})).finally(() => running.delete(run))
    running.add(run)
  }
  const start = (project) => [{ text: "▶ Start a session here", callback_data: `n:p:${project.id}` }] // the /new menu of telegram_sessions.js

  // ---- people ----------------------------------------------------------------------------------
  const peopleScreen = (user, pressed) => {
    const list = people.list()
    const text = list.length ? list.map((person) => `${escape(person.name)} · ${person.role}`).join("\n") : "Nobody is on the list yet."
    return show(user, pressed, `<b>People</b>\n${text}`, [
      ...list.slice(0, LIST).map((person) => [{ text: cut(`${person.name} · ${person.role}`, 60), callback_data: `ap:s:${person.id}` }]),
      [{ text: "➕ Add person", callback_data: "ap:n" }],
    ])
  }
  const personScreen = (user, pressed, person) => {
    const { id } = person
    const here = bot.state().people.find((item) => item.id === id) || {}
    const given = [...projects.list().filter((project) => person.projects.includes(project.id)).map((project) => project.name), ...(person.apps || []).map((app) => `the app ${app}`)]
    const rights = person.role === "admin" ? "everything" : given.join(", ") || "nothing"
    const developer = person.role === "developer"
    const rule = developer ? `\nRule for Claude Code: ${person.rule ? `<blockquote>${escape(cut(person.rule, RULE))}</blockquote>` : "none"}` : ""
    const telegram = here.paired ? `connected (${here.chat})` : here.invited ? "invited, not connected yet" : "not invited"
    return show(user, pressed, `<b>${escape(person.name)}</b> · ${person.role}\nMay use: ${escape(rights)}\nAccess code: <code>${Access.readable(person.code)}</code>\nTelegram: ${escape(telegram)}${rule}`, [
      ROLES.map((role) => ({ text: role === person.role ? `✓ ${role}` : role, callback_data: `ap:r:${id}:${role}` })),
      ...(person.role === "admin" ? [] : [[{ text: "Projects", callback_data: `ap:p:${id}` }, { text: "Apps", callback_data: `ap:a:${id}` }]]),
      ...(developer ? [[{ text: person.rule ? "Change rule" : "Add rule", callback_data: `ap:u:${id}` }, ...(person.rule ? [{ text: "Remove rule", callback_data: `ap:u:${id}:0` }] : [])]] : []),
      [{ text: "Telegram link", callback_data: `ap:t:${id}` }, { text: "New code", callback_data: `ap:c:${id}` }],
      [{ text: "Remove", callback_data: `ap:x:${id}` }, { text: "◂ People", callback_data: "ap:l" }],
    ])
  }
  // The things a person may be given: { label, on, data } for a button each
  const pick = (user, pressed, person, title, items) => show(user, pressed, `${title} of <b>${escape(person.name)}</b>: press to give or take away.`, [
    ...items.slice(0, LIST).map(({ label, on, data }) => [{ text: cut(`${on ? "✅" : "▫️"} ${label}`, 60), callback_data: data }]),
    [{ text: `◂ ${cut(person.name, 40)}`, callback_data: `ap:s:${person.id}` }],
  ])
  const projectItems = (person) => projects.list().map((project) => ({ label: project.name, on: person.projects.includes(project.id), data: `ap:pt:${person.id}:${project.id.slice(0, 8)}` }))
  const apps = () => people.appNames().sort()
  // shortcut: an app is named by its place in the list, as its folder name can be long; a new app while the menu is open shifts it, press again after the menu shows the change
  const appItems = (person) => apps().map((app, index) => ({ label: app, on: (person.apps || []).includes(app), data: `ap:at:${person.id}:${index}` }))
  const toggle = (list, item) => (list.includes(item) ? list.filter((one) => one !== item) : [...list, item])

  command("people", "who may use Pinokio: add, change, remove", (words, user) => peopleScreen(user))
  button("ap", async (rest, user, pressed) => {
    const [verb, id, arg] = rest.split(":")
    if (verb === "l") {
      await peopleScreen(user, pressed)
      return ""
    }
    if (verb === "n") {
      await bot.send("Reply to this message with the name of the new person. They start as a viewer who has no projects.", { chat: user.chat, target: { kind: "person-new" } })
      return ""
    }
    if (verb === "cc") {
      projects.cancel(id)
      return "Cancelling"
    }
    const person = people.get(id)
    const change = (input) => people.update(id, { name: person.name, role: person.role, projects: person.projects, apps: person.apps || [], ...input })
    if (verb === "s") await personScreen(user, pressed, person)
    else if (verb === "r") {
      const now = change({ role: arg })
      audit(`made ${now.name} ${now.role}`)
      await personScreen(user, pressed, now)
    } else if (verb === "p") await pick(user, pressed, person, "Projects", projectItems(person))
    else if (verb === "a") await pick(user, pressed, person, "Apps", appItems(person))
    else if (verb === "pt" || verb === "at") {
      const key = verb === "pt" ? "projects" : "apps"
      const thing = verb === "pt" ? (projects.list().find((project) => project.id.startsWith(arg)) || {}).id : apps()[Number(arg)]
      if (!thing) return "This is not in Pinokio any more."
      const now = change({ [key]: toggle(person[key] || [], thing) })
      audit(`changed what ${now.name} may use`)
      await pick(user, pressed, now, verb === "pt" ? "Projects" : "Apps", verb === "pt" ? projectItems(now) : appItems(now))
    } else if (verb === "u" && arg === "0") {
      const now = change({ rule: "" })
      audit(`removed the rule of ${now.name}`)
      await personScreen(user, pressed, now)
      return "Rule removed"
    } else if (verb === "u") {
      await bot.send(`Reply to this message with the rule for <b>${escape(person.name)}</b>. For example: Change only .md files in the folder docs. Send a rule that is too long for one message as a .txt or .md file.\n\nClaude Code gets it with each message of this person. It asks Claude Code to keep to it, but does not lock files. Codex and Gemini do not get it.`, { chat: user.chat, target: { kind: "person-rule", id } })
    } else if (verb === "c") {
      const now = people.renew(id)
      audit(`gave ${now.name} a new code`)
      await personScreen(user, pressed, now)
      return `New code. ${now.name} is signed out.`
    } else if (verb === "t") {
      const paired = (bot.state().people.find((item) => item.id === id) || {}).paired
      if (paired && arg !== "1") {
        await ask(user, pressed, `The Telegram of <b>${escape(person.name)}</b> is connected. A new link ends that, and connects the chat that opens it. Make the link?`, `ap:t:${id}:1`, `ap:s:${id}`)
        return ""
      }
      bot.invite(id)
      const code = bot.state().people.find((item) => item.id === id).code
      audit(`made a Telegram link for ${person.name}`)
      await bot.send(`Send this link to <b>${escape(person.name)}</b>. It works once, within 24 hours, and connects their own Telegram:\nhttps://t.me/${bot.config().bot}?start=${code}`, { chat: user.chat })
      return "Link made"
    } else if (verb === "x") {
      if (arg !== "1") {
        await ask(user, pressed, `Remove <b>${escape(person.name)}</b>? They are signed out of Pinokio and Telegram.`, `ap:x:${id}:1`, `ap:s:${id}`)
        return ""
      }
      people.remove(id)
      audit(`removed ${person.name}`)
      await peopleScreen(user, pressed)
      return "Removed"
    }
    return ""
  })
  bot.reply("person-new", async (target, text, user) => {
    only(user)
    const person = people.add({ name: text, role: "viewer", projects: [], apps: [] })
    audit(`added ${person.name} as viewer`)
    await personScreen(user, null, person)
  })

  bot.reply("person-rule", async (target, text, user, files) => {
    only(user)
    const rule = [text, ...files.map(({ data }) => data.toString("utf8"))].filter(Boolean).join("\n\n")
    if (!rule.trim() || rule.includes("\0")) throw new Error("Write the rule as text, or send it as a .txt or .md file.") // a picture has zeros in it
    const { name, role, projects: given, apps: open = [] } = people.get(target.id)
    const person = people.update(target.id, { name, role, projects: given, apps: open, rule })
    audit(`changed the rule of ${person.name}`)
    await personScreen(user, null, person)
  })

  // ---- projects --------------------------------------------------------------------------------
  const cloning = async ({ chat }, message, job, name) => {
    const cancel = [[{ text: "Cancel", callback_data: `ap:cc:${job}` }]]
    for (let last; ;) {
      await bot.wait(CLONE_POLL)
      const { status, progress, error, project } = projects.job(job)
      if (status === "running") {
        if (progress !== last) {
          last = progress
          await bot.edit(message, `⏳ Cloning <b>${escape(name)}</b>\n<code>${escape(progress)}</code>`, { chat, buttons: cancel }).catch(() => {})
        }
        continue
      }
      if (status !== "done") return bot.edit(message, `⚠️ ${escape(error || "The clone failed.")}`, { chat })
      audit(`cloned ${project.name}`)
      return bot.edit(message, `✅ <b>${escape(project.name)}</b> is a project now.`, { chat, buttons: [start(project)] })
    }
  }
  command("clone", "clone a Git repository as a project: /clone URL [name]", async (words, user) => {
    const [url = "", given = ""] = words.trim().split(/\s+/)
    if (!url) return bot.send("Which repository? <code>/clone https://github.com/owner/repo</code>", { chat: user.chat })
    const name = given || url.replace(/[/\\]+$/, "").split(/[/:\\]/).pop().replace(/\.git$/i, "")
    const job = await projects.clone({ url, parent: projects.defaultParent, name })
    const message = await bot.send(`⏳ Cloning <b>${escape(name)}</b>…`, { chat: user.chat, buttons: [[{ text: "Cancel", callback_data: `ap:cc:${job}` }]] })
    background(user, () => cloning(user, message, job, name))
  })
  command("idle_time", "show or set after how many minutes an idle terminal stops: /idle_time 30, 0 is off", (words, user) => {
    const text = words.trim()
    if (text) {
      const minutes = Number(text)
      if (!Number.isInteger(minutes) || minutes < 0 || minutes > 10080) return bot.send("Send whole minutes from 0 to 10080: <code>/idle_time 30</code>. 0 turns it off.", { chat: user.chat })
      kernel.store.set("idle_minutes", minutes)
      audit(`set idle terminals to stop after ${minutes} minutes`)
    }
    const minutes = idleMinutes(kernel)
    return bot.send(minutes ? `A terminal with only an empty prompt or a coding agent stops after ${minutes} minutes without output.` : "Idle terminals do not stop by themselves.", { chat: user.chat })
  })
  const openProject = async (user, pressed, folder) => {
    const project = await projects.open(folder)
    audit(`opened project ${project.name}`)
    return show(user, pressed, `✅ <b>${escape(project.name)}</b> is a project now.`, [start(project)])
  }
  // The folder that /open shows. It is kept here, as a path can be longer than the 64 bytes of a button. Each
  // list has its own number, also after a restart, so a button of an older list never opens another folder
  let shown = { step: Date.now() }
  const browse = async (user, pressed, folder, from = 0) => {
    const { path: here, parent, items } = await projects.browse(folder)
    const folders = items.filter((item) => item.folder)
    const step = shown.step + 1
    const key = (text, what) => ({ text, callback_data: `of:${step}:${what}` })
    const turn = [
      from > 0 && key("◂ Previous", `p:${from - FOLDERS}`),
      folders.length > from + FOLDERS && key("Next ▸", `p:${from + FOLDERS}`),
    ].filter(Boolean)
    const count = folders.length > FOLDERS ? `\nFolders ${from + 1} to ${Math.min(from + FOLDERS, folders.length)} of ${folders.length}` : folders.length ? "" : "\nThere are no folders in it."
    await show(user, pressed, `📂 <code>${escape(here)}</code>${count}\n\nChoose a folder, or send its path: <code>/open PATH</code>`, [
      ...(parent ? [[key("✅ Open this folder", "o")]] : []), // not a whole disk
      ...folders.slice(from, from + FOLDERS).map(({ name }, index) => [key(`📁 ${cut(name, 60)}`, `f:${from + index}`)]),
      ...(turn.length ? [turn] : []),
      ...(parent ? [[key("⬆ Up", "u")]] : []),
    ])
    shown = { step, here, parent, folders }
  }
  command("open", "add a folder of this computer as a project: choose it, or /open FOLDER", (words, user) => {
    const folder = words.trim().replace(/^(["'])(.*)\1$/, "$2")
    return folder ? openProject(user, null, folder) : browse(user)
  })
  button("of", async (rest, user, pressed) => {
    const [step, what, arg] = rest.split(":")
    const { here, parent, folders } = shown
    if (Number(step) !== shown.step || !here) return "This list is old. Use the newest one, or send /open again."
    if (what === "o") await openProject(user, pressed, here)
    else if (what === "u") await browse(user, pressed, parent)
    else if (what === "p") await browse(user, pressed, here, Number(arg))
    else await browse(user, pressed, folders[Number(arg)].path)
    return ""
  })

  // ---- logins ----------------------------------------------------------------------------------
  // Each service: status() gives "" when nobody is logged in, else what to say; begin() gives { url, code };
  // poll() gives { ok, text } when the login ended, else nothing
  const github = () => kernel.githubAuth
  const hugging = () => kernel.connect.clients.huggingface
  const SERVICES = {
    gh: {
      name: "GitHub",
      status: async () => {
        const { connected, login } = await github().connection()
        return connected ? `logged in${login ? ` as ${login}` : ""}` : ""
      },
      begin: async () => {
        const { verification_uri: url, user_code: code } = await github().startLogin()
        return { url, code }
      },
      poll: async () => {
        const session = github().serializeSession(github().session)
        if (!session) return { ok: false, text: "The login was cancelled." }
        if (session.status === "error") return { ok: false, text: session.error }
        if (session.status === "connected") {
          const saved = await github().read()
          return { ok: true, text: `logged in${saved && saved.login ? ` as ${saved.login}` : ""}` }
        }
      },
      cancel: () => github().cancelLogin(),
      logout: () => github().logout(),
    },
    hf: {
      name: "Hugging Face",
      status: async () => ((await kernel.connect.connected("huggingface", { timeout: 5000 })) ? "logged in" : ""),
      begin: async () => {
        const answer = await kernel.connect.login("huggingface", {})
        const { verification_uri_complete: url, user_code: code } = (answer && answer.login) || {}
        if (!answer || answer.status === "error" || !url || !code) throw new Error((answer && answer.error) || "Hugging Face did not give a code.")
        return { url, code }
      },
      poll: async () => {
        const session = hugging().loginSession
        if (session && session.status === "error") return { ok: false, text: session.error }
        const keys = await kernel.connect.keys("huggingface")
        if (keys && keys.access_token) return { ok: true, text: "logged in" }
        if (!session) return { ok: false, text: "The login was cancelled." }
      },
      cancel: () => kernel.connect.cancelLogin("huggingface"),
      logout: () => kernel.connect.logout("huggingface", {}),
    },
  }
  const waiting = new Set() // the services that have a login open
  const loginScreen = async (user, pressed) => {
    const rows = await Promise.all(Object.entries(SERVICES).map(async ([key, service]) => [key, service, await service.status().catch(() => "")]))
    return show(user, pressed, `<b>Logins</b>\n${rows.map(([, service, state]) => `${service.name}: ${state ? `✅ ${escape(state)}` : "not logged in"}`).join("\n")}`,
      rows.map(([key, service, state]) => [{ text: `${state ? "Log out of" : "Log in to"} ${service.name}`, callback_data: `lg:${state ? "o" : "i"}:${key}` }]))
  }
  command("login", "log in to GitHub or Hugging Face", (words, user) => loginScreen(user))
  button("lg", async (rest, user, pressed) => {
    const { chat } = user
    const [verb, key, arg] = rest.split(":")
    const service = SERVICES[key]
    if (!service) return "This is not offered any more."
    if (verb === "c") {
      await service.cancel()
      return "Cancelled"
    }
    if (verb === "o") {
      if (arg !== "1") {
        await ask(user, pressed, `Log out of ${service.name}? Git and the apps of Pinokio can no longer use it until you log in again.`, `lg:o:${key}:1`, `lg:l:${key}`)
        return ""
      }
      await service.logout()
      audit(`logged out of ${service.name}`)
      await loginScreen(user, pressed)
      return "Logged out"
    }
    if (verb === "l") {
      await loginScreen(user, pressed)
      return ""
    }
    if (waiting.has(key)) return `A ${service.name} login is open already. Use its code, or cancel it.`
    const { url, code } = await service.begin()
    waiting.add(key)
    const message = await bot.send(`🔑 <b>${service.name}</b>: open the link, sign in, and enter this code:\n<code>${escape(code)}</code>\nI say here when it is done.`, {
      chat,
      buttons: [[{ text: `Open ${service.name}`, url }], [{ text: "Cancel", callback_data: `lg:c:${key}` }]],
    })
    background(user, async () => {
      try {
        let end
        for (const until = Date.now() + LOGIN_LIFE; !end && Date.now() < until;) {
          await bot.wait(POLL)
          end = await service.poll()
        }
        if (!end) {
          await service.cancel()
          end = { ok: false, text: "The code expired before it was used." }
        }
        if (end.ok) audit(`logged in to ${service.name}`)
        await bot.edit(message, end.ok ? `✅ ${service.name}: ${escape(end.text)}.` : `⚠️ ${service.name}: ${escape(end.text)}`, { chat })
      } finally {
        waiting.delete(key)
      }
    })
    return "Code sent"
  })

  return { idle: () => Promise.all([...running]) }
}

module.exports = telegramAdmin
