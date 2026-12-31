// The My Apps list of a developer or viewer (views/projects.ejs): what runs, a way to open it, and for
// a developer to start and stop it. The routes are in server/routes/projects.js.
(() => {
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const make = (tag, className, text) => Object.assign(document.createElement(tag), { className, textContent: text })

  for (const row of document.querySelectorAll("[data-app]")) {
    const [badge, note, errorBox, actions] = ["state", "note", "error", "actions"].map((name) => row.querySelector(`[data-app-${name}]`))
    const mayRun = row.hasAttribute("data-app-run")
    let app = JSON.parse(row.dataset.app)
    let turn = 0
    let drawn = false

    const call = async (action, body) => {
      const response = await fetch(`/projects/apps/${encodeURIComponent(app.id)}/${action}`, body && {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      })
      const payload = await response.json().catch(() => ({}))
      if (!response.ok || !payload.ok) throw new Error(payload.error || `Pinokio answered ${response.status}.`)
      return payload
    }
    const showError = (message) => {
      errorBox.textContent = message
      errorBox.hidden = !message
    }
    const button = (label, action, className = "task-button") => {
      const node = make("button", className, label)
      node.type = "button"
      node.addEventListener("click", async () => {
        showError("")
        turn += 1 // an answer that is on its way is older than this click
        try {
          await PinokioBusy(node, action)
        } catch (error) {
          showError(error.message)
        }
        // the keyboard goes on to what is there instead of this button
        const first = actions.querySelector("a, button")
        if (!node.isConnected && document.activeElement === document.body && first) first.focus()
      })
      return node
    }
    const show = (next, said) => {
      // nothing is drawn again when nothing changed: a button can have the keyboard
      const same = drawn && !said && ["missing", "running", "ready", "url"].every((key) => next[key] === app[key])
      const ended = app.running && !next.running
      app = next
      if (same) return
      drawn = true
      badge.textContent = app.missing ? "Not found" : app.running ? "Running" : "Stopped"
      badge.className = `task-badge task-badge-${app.missing ? "warning" : app.running ? "accent" : "neutral"}`
      note.textContent = said || (app.missing ? "It was renamed or deleted. Ask the owner of this Pinokio."
        : app.running && !app.ready ? "Open shows here as soon as the app has a page."
          : app.running && !app.url ? "Its page can't be reached from your device yet."
            : ended ? "It has ended." : "")
      actions.replaceChildren()
      if (app.missing) return
      if (app.url) actions.append(Object.assign(make("a", "task-link-button primary", "Open"), { href: app.url, target: "_blank", rel: "noopener" }))
      if (mayRun) actions.append(app.running ? button("Stop", stop) : button("Start", () => start()))
    }
    const stop = async () => show((await call("stop", {})).app, "Stopped.")
    const start = async (href) => {
      const answer = await call("start", { href })
      if (answer.menu) {
        if (!answer.menu.length) throw new Error("This app has nothing to start.")
        note.textContent = "Choose what to start:"
        actions.replaceChildren(...answer.menu.map((item) => button(item.text || item.href, () => start(item.href))))
        return
      }
      let next = answer.app
      // an app can be a link to a website, with nothing to run
      if (!next.running && answer.url) return location.assign(answer.url)
      for (let i = 0; !next.running && i < 10; i += 1) {
        await wait(500)
        next = (await call("status")).app
      }
      show(next, next.running ? "" : "It ended right away. If it should run, ask the owner of this Pinokio to look at its log.")
    }
    const read = async () => {
      const now = turn
      // not while a button works, or while a choice is open
      const free = () => now === turn && !actions.querySelector("[aria-busy=true]")
      if (!document.hidden && free()) {
        try {
          const next = (await call("status")).app
          if (free()) show(next)
        } catch (_) {
          // the next turn asks again; a click tells what is wrong
        }
      }
      setTimeout(read, app.running && !app.url ? 2000 : 10000)
    }
    show(app)
    setTimeout(read, 2000)
  }
})()
