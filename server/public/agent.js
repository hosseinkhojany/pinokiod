// The AI Agent page (views/agent.ejs). The routes are in server/routes/agents.js.
//
// A session is drawn from its events only, the old ones and those that come while it is open, so it
// looks the same after a reload. Text from the agent goes in as text; the server makes safe HTML of
// finished messages.
(() => {
  const $ = (selector, root = document) => root.querySelector(selector)
  const api = $("[data-agent-api]").dataset.agentApi
  const flow = $("[data-flow]")
  const panel = $("[data-panel]")
  const scroll = $("[data-scroll]")
  const composer = $("[data-composer]")
  const input = $("[data-text]")
  const ICONS = { edit: "fa-pen", execute: "fa-terminal", read: "fa-file-lines", search: "fa-magnifying-glass", fetch: "fa-globe", think: "fa-list-check" }
  const NAMES = { edit: "Edit", execute: "Run", read: "Read", search: "Search", fetch: "Web", think: "Plan" }
  const STATUS = { ready: "Ready", working: "Working", waiting: "Waiting for you", stopping: "Stopping", offline: "No connection" }
  const HINTS = {
    ask: "It asks before it changes a file or runs a command. Reading in this folder needs no question.",
    edits: "It changes files in this folder without asking, and asks before it runs a command.",
    full: "It changes files and runs any command without asking, as your user of this computer.",
  }

  let state = null
  let current = null // { id, title, mode }
  let status = "ready"
  let source = null
  let files = [] // attached to the next message
  let sending = false
  let blocks = new Map() // id of an event -> its element

  const el = (tag, { text, ...attributes } = {}, ...children) => {
    const node = document.createElement(tag)
    for (const [name, value] of Object.entries(attributes)) {
      if (name.startsWith("on")) node.addEventListener(name.slice(2), value)
      else if (value !== false && value !== undefined && value !== null) node.setAttribute(name, value === true ? "" : value)
    }
    if (text !== undefined) node.textContent = text
    node.append(...children)
    return node
  }
  const icon = (name) => el("i", { class: `fa-solid ${name}`, "aria-hidden": "true" })
  const call = async (path, body, options = {}) => {
    const response = await fetch(api + path, { ...(body && { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }), ...options })
    const payload = await response.json().catch(() => ({}))
    if (!response.ok || !payload.ok) throw Object.assign(new Error(payload.error || `Pinokio answered ${response.status}.`), { trust: payload.trust })
    return payload
  }
  const showError = (error) => {
    add(el("div", { class: "agent-note", "data-error": true, role: "alert", text: error.message }))
  }
  const run = (action) => async (event) => {
    if (event) event.preventDefault()
    try { await action(event) } catch (error) { showError(error) }
  }
  // the same, and the button shows that it is at work
  const work = (action) => run((event) => PinokioBusy(event.currentTarget, () => action(event)))

  // ---- drawing ------------------------------------------------------------------
  const atEnd = () => scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 80
  const toEnd = () => { scroll.scrollTop = scroll.scrollHeight }
  // Adds or replaces, and follows the text unless the user has scrolled up
  const add = (node, id) => {
    const follow = atEnd()
    const old = id && blocks.get(id)
    if (old) old.replaceWith(node)
    else flow.append(node)
    if (id) blocks.set(id, node)
    if (follow) toEnd()
    return node
  }
  const diff = (lines) => el("pre", { class: "agent-code agent-diff", tabindex: "0" }, ...lines.map((line) => el("div", { "data-line": "+-@".includes(line[0]) ? line[0] : false, text: line })))
  const fileCard = (file, remove) => {
    const address = file.id && `${api}/sessions/${current.id}/files/${encodeURIComponent(file.id)}`
    const picture = file.kind === "image" && (file.preview || address)
    const card = el(address && !remove ? "a" : "div", { class: "agent-file", href: address && !remove ? address : false, target: "_blank", rel: "noopener", "data-loading": !file.id, title: file.name },
      ...(picture ? [el("img", { src: picture, alt: file.name })] : [icon("fa-file-lines"), el("span", { text: file.name })]))
    if (remove) card.append(el("button", { type: "button", "aria-label": `Remove ${file.name}`, onclick: remove }, icon("fa-xmark")))
    return card
  }

  const draw = {
    user({ text, files: attached = [] }) {
      add(el("div", { class: "agent-user" }, ...(attached.length ? [el("div", { class: "agent-files" }, ...attached.map((file) => fileCard(file)))] : []), el("span", { text })))
      toEnd()
    },
    delta({ id, text }) {
      const node = blocks.get(id) || add(el("div", { class: "agent-text", "data-live": true }), id)
      const follow = atEnd()
      node.append(text)
      if (follow) toEnd()
    },
    message({ id, html }) {
      const node = el("div", { class: "agent-text" })
      node.innerHTML = html // made safe by the server
      add(node, id)
    },
    tool({ id, title, kind, status: how, output, diff: lines }) {
      const was = blocks.get(id)
      const node = el("details", { class: "agent-tool", "data-status": how, open: was && was.querySelector(".agent-diff") ? was.open : kind === "edit" && lines.length > 0 && lines.length < 30 },
        el("summary", {}, icon(ICONS[kind] || "fa-wrench"), el("span", { text: NAMES[kind] || "Tool" }), el("code", { text: title }), el("small", { text: { running: "running", failed: "not done" }[how] || "" })))
      if (kind === "execute") node.append(el("pre", { class: "agent-code", "data-wrap": true, text: title }))
      if (lines.length) node.append(diff(lines))
      if (output) node.append(el("pre", { class: "agent-code", tabindex: "0", text: output }))
      add(node, id)
      step(id, kind, title, how)
      if (kind === "edit" && how === "completed") changed(title)
    },
    ask({ id, title, kind, diff: lines, outcome }) {
      if (outcome) {
        const card = blocks.get(id)
        if (card) card.remove() // the tool's own card tells how it went
        return
      }
      const what = { edit: `Change ${title}?`, execute: "Run this command?", read: `Read ${title}?`, search: `Search in ${title}?`, fetch: "Open this on the web?" }[kind] || `Use ${title}?`
      const answer = (allow) => run(async () => {
        const all = [...card.querySelectorAll("button")]
        for (const button of all) button.disabled = true
        try { await call(`/sessions/${current.id}/answer`, { question: id, allow }) } catch (error) {
          for (const button of all) button.disabled = false // to try again
          throw error
        }
        input.focus()
      })
      const card = add(el("div", { class: "agent-ask", role: "group", "aria-label": what },
        el("h3", { text: what }),
        ...(lines.length ? [diff(lines)] : ["execute", "fetch", "other"].includes(kind) ? [el("pre", { class: "agent-code", "data-wrap": true, tabindex: "0", text: title })] : []),
        el("p", { text: kind === "execute" ? "It runs as your user of this computer and is not limited to this folder." : kind === "read" || kind === "search" ? "This is outside the project's folder." : "" }),
        el("div", { class: "agent-actions" },
          el("button", { class: "task-button primary", type: "button", onclick: answer(true) }, "Allow"),
          el("button", { class: "task-button", type: "button", onclick: answer(false) }, "Deny"))), id)
      card.scrollIntoView({ block: "nearest" })
      if (!input.value) $("button", card).focus({ preventScroll: true })
    },
    note({ text }) { add(el("p", { class: "agent-note", text })) },
    error({ text }) { showError(new Error(text)) },
    options({ options }) {
      $("[data-options]").replaceChildren(...options.filter((option) => option.values.length > 1 || option.category === "model").map((option) => el("select", {
        "aria-label": option.name, title: option.name,
        onchange: work(({ target }) => call(`/sessions/${current.id}/option`, { id: option.id, value: target.value }).catch((error) => {
          target.value = option.value
          throw error
        })),
      }, ...option.values.map((item) => el("option", { value: item.value, selected: item.value === option.value, text: item.name })))))
    },
    status({ status: now }) {
      setStatus(now)
      refresh()
    },
  }
  const setStatus = (now) => {
    status = now
    const badge = $("[data-status]")
    badge.dataset.status = now
    $("span", badge).textContent = STATUS[now]
    const busy = !["ready", "offline"].includes(now)
    $("[data-stop]").hidden = !busy
    $("[data-stop]").disabled = now === "stopping"
    $("[data-send]").hidden = busy
    update()
  }
  const step = (id, kind, title, how) => {
    const list = $("[data-steps]")
    const row = el("li", { "data-status": how, "data-id": id, title }, icon(how === "completed" ? "fa-check" : how === "failed" ? "fa-xmark" : ICONS[kind] || "fa-wrench"), el("span", { text: `${NAMES[kind] || "Tool"} ${title}` }))
    const old = [...list.children].find((item) => item.dataset.id === id)
    if (old) old.replaceWith(row)
    else {
      if (!list.querySelector("[data-id]")) list.replaceChildren()
      list.append(row)
    }
  }
  const changed = (title) => {
    const list = $("[data-changed]")
    if ([...list.children].some((item) => item.dataset.file === title)) return
    if (!list.querySelector("[data-file]")) list.replaceChildren()
    list.append(el("li", { "data-file": title, title }, icon("fa-pen"), el("span", { text: title })))
  }

  // ---- sessions -------------------------------------------------------------------
  const ago = (time) => {
    const minutes = Math.round((Date.now() - new Date(time)) / 60000)
    if (minutes < 1) return "just now"
    if (minutes < 60) return `${minutes} min ago`
    return minutes < 1440 ? `${Math.round(minutes / 60)} h ago` : new Date(time).toLocaleDateString()
  }
  const drawSessions = () => {
    $("[data-sessions]").replaceChildren(...(state.sessions.length ? state.sessions.map((session) => el("li", { class: "agent-session", "data-current": !!current && session.id === current.id },
      el("button", { type: "button", "aria-current": current && session.id === current.id ? "true" : false, onclick: work(() => openSession(session.id)) },
        el("b", { text: session.title }), el("small", { "data-busy": session.status !== "ready", text: session.status === "ready" ? ago(session.last_used_at) : STATUS[session.status] })),
      el("button", { class: "agent-icon", type: "button", "aria-label": `Delete ${session.title}`, title: "Delete", onclick: run((event) => removeSession(session, event.currentTarget)) }, icon("fa-trash")))) : [el("li", { class: "agent-empty", text: "None yet. Your conversations stay here." })]))
    const mine = current && state.sessions.find((session) => session.id === current.id)
    $("[data-title]").textContent = mine ? mine.title : "New session"
  }
  const refresh = async () => {
    state = await call("/state")
    drawSessions()
    return state
  }
  const clear = () => {
    if (source) source.close()
    source = null
    blocks = new Map()
    flow.replaceChildren()
    $("[data-options]").replaceChildren()
    $("[data-steps]").replaceChildren(el("li", { class: "agent-empty", text: "What the agent does shows here." }))
    $("[data-changed]").replaceChildren(el("li", { class: "agent-empty", text: "None yet" }))
    setStatus("ready")
  }
  const openSession = async (id) => {
    const { session } = await call(`/sessions/${id}`)
    closeDrawers()
    clear()
    setFiles([])
    current = session
    history.replaceState(null, "", `#${id}`)
    panel.hidden = true
    flow.hidden = false
    showMode()
    drawSessions()
    listen()
    if (!session.title) welcome()
    input.focus()
  }
  const listen = () => {
    const { id } = current
    source = new EventSource(`${api}/sessions/${id}/events`)
    source.onmessage = ({ data }) => {
      if (!current || current.id !== id) return
      const event = JSON.parse(data)
      if (draw[event.type]) draw[event.type](event)
    }
    source.onerror = () => setStatus("offline") // it connects again by itself
    source.onopen = () => { if (status === "offline") setStatus("ready") } // the events say more
  }
  const newSession = async () => {
    const { session } = await call("/sessions", {})
    await openSession(session.id)
    // so that the models can be chosen; a project that has to be trusted first asks with the first message
    call(`/sessions/${session.id}/start`, {}).catch((error) => { if (!error.trust) showError(error) })
  }
  const removeSession = async (session, button) => {
    const { isConfirmed } = await Swal.fire({
      title: "Delete this session?", text: `The conversation "${session.title}" is deleted. Files that the agent changed stay as they are.`,
      showCancelButton: true, confirmButtonText: "Delete", focusCancel: true, reverseButtons: true, buttonsStyling: false, customClass: { confirmButton: "task-button danger", cancelButton: "task-button" },
    })
    if (!isConfirmed) return
    await PinokioBusy(button, () => call(`/sessions/${session.id}/delete`, {}))
    await refresh()
    if (current && current.id === session.id) await start()
  }
  const welcome = () => {
    const ideas = ["Explain this project to me", "Find and fix a bug", "Write a test for something that has none"]
    add(el("div", { class: "agent-panel", "data-welcome": true }, el("h2", { text: "What should we work on?" }),
      el("p", { text: "The agent reads this project, changes files and runs commands. Paste a picture or drop files to show it something." }),
      el("div", { class: "agent-actions" }, ...ideas.map((idea) => el("button", { class: "task-button", type: "button", onclick: () => { input.value = idea; update(); input.focus() } }, idea)))))
  }

  // ---- setup: jcode, a model, trust --------------------------------------------------
  const show = (...children) => {
    panel.replaceChildren(...children)
    panel.hidden = false
    flow.hidden = composer.hidden = true
    $("[data-hint]").textContent = ""
  }
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const problem = (message) => el("div", { class: "agent-note", "data-error": true, role: "alert", text: message })
  const setup = async () => {
    const { setup: now } = await refresh()
    if (!now.supported) return show(el("h2", { text: "Not available on this computer" }), el("p", { text: "The AI Agent needs 64-bit Windows, for now." }))
    if (now.installing) {
      show(el("h2", { text: "Getting jcode" }), el("p", { text: `${now.installing.percent}% of 58 MB` }), el("progress", { max: 100, value: now.installing.percent, "aria-label": "Download" }))
      await wait(700)
      return setup()
    }
    if (!now.installed) {
      return show(el("h2", { text: "Set up the AI Agent" }),
        el("p", { text: "It uses jcode, an open-source coding agent. Pinokio downloads it from GitHub (58 MB) and keeps it apart from other programs. It does not send usage statistics." }),
        ...(now.installError ? [problem(now.installError)] : []),
        el("div", { class: "agent-actions" }, el("button", { class: "task-button primary", type: "button", onclick: run(async (event) => { await PinokioBusy(event.currentTarget, () => call("/setup/install", {})); await setup() }) }, "Install jcode")))
    }
    if (now.signIn) {
      show(el("h2", { text: "Enter this code" }), el("code", { class: "agent-signin-code", text: now.signIn.code }),
        el("p", { text: "Open the page of the provider, sign in there and enter the code. Pinokio does not see your password." }),
        ...(now.signIn.error ? [problem(now.signIn.error)] : []),
        el("div", { class: "agent-actions" },
          el("a", { class: "task-button primary", href: /^https:\/\//.test(now.signIn.url) ? now.signIn.url : "#", target: "_blank", rel: "noopener noreferrer", text: "Open the page" }),
          el("button", { class: "task-button", type: "button", onclick: run(async (event) => { await PinokioBusy(event.currentTarget, () => call("/setup/cancel", {})); await setup() }) }, "Cancel")))
      if (now.signIn.error) return
      while (!panel.hidden) {
        await wait(2000)
        const { setup: later } = await call("/state")
        if (!later.signIn || later.signIn.error) return setup()
      }
      return
    }
    if (!now.provider) return chooseModel(now)
    composer.hidden = false
    const wanted = location.hash.slice(1)
    const known = state.sessions.find((session) => session.id === wanted) || state.sessions[0]
    if (known) await openSession(known.id)
    else await newSession()
  }
  // Anthropic allows a Claude plan in its own Claude Code only, also when Pinokio opens it. jcode could
  // sign in with one by passing itself off as Claude Code, which can cost the user the account.
  const CLAUDE = { id: "claude-code", name: "Claude subscription (Pro, Max)", how: "claude" }
  const openClaude = () => {
    const { folder } = $("[data-folder]").dataset
    const href = `/pinokio/run/plugin/claude/pinokio.js?${new URLSearchParams({ cwd: folder })}`
    const bar = window.PinokioAgentBar
    if (!(bar && bar.openShell && bar.openShell({ href, label: "Claude Code" }, folder))) location.href = href
  }
  const chooseModel = (now) => {
    const providers = [now.providers[0], CLAUDE, ...now.providers.slice(1)]
    const provider = el("select", { name: "provider" }, ...providers.map((item) => el("option", { value: item.id, text: item.name })))
    const address = el("label", {}, "Address of the server", el("input", { name: "address", value: "http://localhost:1234/v1", spellcheck: "false" }))
    const key = el("label", {}, el("span"), el("input", { name: "key", type: "password", autocomplete: "off" }))
    const about = el("p")
    const place = el("div")
    const submit = el("button", { class: "task-button primary", type: "submit" })
    const change = () => {
      const { how } = providers.find((item) => item.id === provider.value)
      address.hidden = how !== "server"
      key.hidden = how === "code" || how === "claude"
      $("span", key).textContent = how === "server" ? "API key, if it needs one" : "API key"
      about.textContent = {
        claude: "Anthropic allows a Claude plan only in its own program, Claude Code, not in jcode. This opens Claude Code for this project in a terminal of Pinokio. Sign in there with your plan. For Claude in this page, choose Anthropic API, which bills what you use.",
        code: "Uses your ChatGPT subscription. You get a code to enter on OpenAI's page.",
        server: "Free and on your own computer. Start the server with a model that can use tools. LM Studio has port 1234, Ollama 11434.",
        key: "The provider bills what the agent uses to the owner of this key. The key stays on this computer.",
      }[how]
      submit.textContent = { code: "Get a code", claude: "Open Claude Code" }[how] || "Connect"
    }
    provider.addEventListener("change", change)
    show(el("h2", { text: "Choose a model" }), el("form", {
      async onsubmit(event) {
        event.preventDefault()
        if (provider.value === CLAUDE.id) return openClaude()
        const label = submit.textContent
        submit.disabled = true
        submit.textContent = "Connecting…"
        place.replaceChildren()
        try {
          await call("/setup/sign-in", Object.fromEntries(new FormData(event.target)))
          await setup()
        } catch (error) {
          place.replaceChildren(problem(error.message))
          submit.disabled = false
          submit.textContent = label
        }
      },
    }, el("label", {}, "Provider", provider), address, key, about, place, el("div", { class: "agent-actions" }, submit,
      ...(now.provider ? [el("button", { class: "task-button", type: "button", onclick: run(setup) }, "Back")] : []))))
    change()
  }
  const askTrust = (trust) => new Promise((resolve) => {
    const answer = (yes) => () => { card.remove(); resolve(yes) }
    const card = add(el("div", { class: "agent-ask", role: "group", "aria-label": "Trust this project?" }, el("h3", { text: "Trust this project?" }),
      el("p", { text: "It starts these programs of its own together with the agent, without asking. Go on only if you know where the project comes from." }),
      el("div", { class: "agent-starters" }, ...trust.programs.map((item) => el("pre", { class: "agent-code", "data-wrap": true, text: `${item.command}\n(${item.name}, from ${item.file})` }))),
      el("div", { class: "agent-actions" }, el("button", { class: "task-button primary", type: "button", onclick: answer(true) }, "Trust and go on"), el("button", { class: "task-button", type: "button", onclick: answer(false) }, "Cancel"))))
    card.scrollIntoView({ block: "nearest" })
    $("button", card).focus({ preventScroll: true })
  })

  // ---- composer ---------------------------------------------------------------------
  const update = () => {
    input.style.height = "auto"
    input.style.height = `${input.scrollHeight}px`
    const uploading = files.some((file) => !file.id)
    $("[data-send]").disabled = !current || status !== "ready" || uploading || sending || (!input.value.trim() && !files.length)
  }
  const setFiles = (list) => {
    files = list
    $("[data-files]").replaceChildren(...files.map((file) => fileCard(file, () => setFiles(files.filter((item) => item !== file)))))
    update()
  }
  const attach = async (list) => {
    if (!current) return
    await Promise.all([...list].map(async (item) => {
      const name = item.name || "picture.png"
      const file = { name, kind: item.type.startsWith("image/") ? "image" : "file", preview: item.type.startsWith("image/") ? URL.createObjectURL(item) : "" }
      setFiles([...files, file])
      try {
        const answer = await call(`/sessions/${current.id}/files?name=${encodeURIComponent(name)}`, null, { method: "PUT", headers: { "Content-Type": "application/octet-stream" }, body: item })
        setFiles(files.map((other) => (other === file ? { ...answer.file, preview: file.preview } : other)))
      } catch (error) {
        setFiles(files.filter((other) => other !== file))
        showError(new Error(`${name}: ${error.message}`))
      }
    }))
  }
  const send = async () => {
    if ($("[data-send]").disabled) return
    const text = input.value
    const attached = files
    const message = () => call(`/sessions/${current.id}/message`, { text, files: attached.map(({ id, name, kind }) => ({ id, name, kind })) })
    input.value = ""
    setFiles([])
    const start = $("[data-welcome]")
    if (start) start.remove()
    sending = true
    try {
      await PinokioBusy($("[data-send]"), () => message().catch(async (error) => {
        if (!error.trust || !await askTrust(error.trust)) throw error
        await call(`/sessions/${current.id}/trust`, { hash: error.trust.hash })
        await message()
      }))
    } catch (error) { // nothing the user wrote is lost
      if (!input.value) input.value = text
      setFiles([...attached, ...files])
      if (!error.trust) showError(error)
    }
    sending = false
    update()
  }
  const stop = run(async () => {
    if (["working", "waiting"].includes(status)) await call(`/sessions/${current.id}/stop`, {})
  })
  const showMode = () => {
    const select = $("[data-mode]")
    select.value = select.dataset.modeValue = current.mode
    $("[data-hint]").textContent = HINTS[current.mode]
  }

  const closeDrawers = () => {
    for (const drawer of document.querySelectorAll(".agent-sessions, .agent-activity")) drawer.removeAttribute("data-open")
    for (const button of document.querySelectorAll("[data-toggle]")) button.setAttribute("aria-expanded", "false")
  }
  for (const button of document.querySelectorAll("[data-toggle]")) {
    button.addEventListener("click", () => {
      const isOpen = document.getElementById(button.dataset.toggle).hasAttribute("data-open")
      closeDrawers()
      if (isOpen) return
      document.getElementById(button.dataset.toggle).setAttribute("data-open", "")
      button.setAttribute("aria-expanded", "true")
    })
  }
  scroll.addEventListener("click", closeDrawers)
  composer.addEventListener("submit", (event) => { event.preventDefault(); send() })
  input.addEventListener("input", update)
  input.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing) return
    event.preventDefault()
    send()
  })
  input.addEventListener("paste", (event) => {
    if (!event.clipboardData.files.length) return
    event.preventDefault()
    attach(event.clipboardData.files)
  })
  document.addEventListener("keydown", (event) => { if (event.key === "Escape" && !document.querySelector(".swal2-container")) { closeDrawers(); stop() } })
  $("[data-stop]").addEventListener("click", stop)
  // setup() goes on until somebody has signed in: nothing waits for that
  $("[data-new]").addEventListener("click", work(() => (state && state.setup.provider ? newSession() : void run(setup)())))
  $("[data-provider]").addEventListener("click", work(async () => {
    closeDrawers()
    const { setup: now } = await refresh()
    if (now.provider && !now.signIn) chooseModel(now)
  }))
  $("[data-attach]").addEventListener("click", () => $("[data-file-input]").click())
  $("[data-file-input]").addEventListener("change", (event) => { attach([...event.target.files]); event.target.value = "" })
  $("[data-mode]").addEventListener("change", work(async (event) => {
    const mode = event.target.value
    try {
      await call(`/sessions/${current.id}/option`, { mode })
      current.mode = mode
    } finally { showMode() }
  }))
  const main = $(".agent-main")
  const hasFiles = (event) => event.dataTransfer && [...event.dataTransfer.types].includes("Files")
  main.addEventListener("dragover", (event) => {
    if (!hasFiles(event)) return
    event.preventDefault()
    $("[data-drop]").hidden = false
  })
  main.addEventListener("dragleave", (event) => { if (!main.contains(event.relatedTarget)) $("[data-drop]").hidden = true })
  main.addEventListener("drop", (event) => {
    if (!hasFiles(event)) return
    event.preventDefault()
    $("[data-drop]").hidden = true
    attach(event.dataTransfer.files)
  })

  const start = async () => {
    current = null
    clear()
    await setup()
  }
  run(async () => {
    const { modes } = await call("/state")
    $("[data-mode]").replaceChildren(...Object.entries(modes).map(([value, name]) => el("option", { value, text: name })))
    await start()
  })()
})()
