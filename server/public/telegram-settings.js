// The Telegram section of the Settings page (server/routes/telegram.js): connect a bot, pair the chat,
// send a test message, invite others from the People page, disconnect.
(() => {
  const root = document.querySelector("[data-telegram]")
  if (!root) return
  const $ = (name) => root.querySelector(`[data-telegram-${name}]`)
  const form = $("connect")
  const add = $("add")
  let again = null
  let listed = ""

  const call = async (url, body) => {
    let response
    let answer
    try {
      response = await fetch(url, body === undefined ? { cache: "no-store" } : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
      answer = await response.json()
    } catch (_) {
      throw new Error("Pinokio did not answer.")
    }
    if (!response.ok || !answer.ok) throw new Error(answer.error || "That did not work.")
    return answer
  }
  const say = (where, text) => {
    where.textContent = text || ""
    where.hidden = !text
  }
  const make = (tag, className, text = "") => Object.assign(document.createElement(tag), { className, textContent: text })
  const button = (action, text, person, className = "btn") => {
    const made = make("button", className, text)
    made.type = "button"
    made.dataset.telegramAction = action
    made.dataset.telegramPerson = person.id
    made.dataset.telegramName = person.name
    return made
  }
  // The others: those with a chat or a link in the list, the rest to choose from
  const showPeople = ({ bot, people }) => {
    const now = JSON.stringify([bot, people])
    if (now === listed) return // looked at every few seconds: what is chosen or marked there stays
    listed = now
    const here = people.filter((person) => person.paired || person.invited)
    const rest = people.filter((person) => !here.includes(person))
    $("people").replaceChildren(...here.map((person) => {
      const item = make("div", "task-list-item")
      const copy = make("div", "task-list-copy")
      const title = make("div", "task-list-title-row")
      title.append(make("div", "task-list-title", person.name), make("span", "task-badge task-badge-accent", person.role[0].toUpperCase() + person.role.slice(1)))
      copy.append(title)
      const actions = make("div", "settings-inline-actions")
      if (person.paired) copy.append(make("p", "task-list-meta", `Connected as ${person.chat}`))
      else if (person.code) {
        copy.append(make("p", "task-list-meta", `Send this link to ${person.name}. It works once, within 24 hours.`))
        const link = make("input", "")
        link.type = "text"
        link.readOnly = true
        link.value = `https://t.me/${encodeURIComponent(bot)}?start=${encodeURIComponent(person.code)}`
        link.setAttribute("aria-label", `Link for ${person.name}`)
        const row = make("div", "settings-inline-actions telegram-connect")
        row.append(link, button("copy", "Copy link", person))
        copy.append(row)
      } else copy.append(make("p", "task-list-meta", "The link has run out. Make a new one."))
      if (!person.paired) actions.append(button("invite", "New link", person))
      actions.append(button("remove", "Remove", person, "red btn"))
      item.append(copy, actions)
      return item
    }))
    $("people").hidden = !here.length
    $("nobody").hidden = here.length > 0
    add.elements.id.replaceChildren(...rest.map((person) => new Option(person.name, person.id)))
    add.hidden = !rest.length
    $("unknown").hidden = people.length > 0
  }
  const copyLink = async (button) => {
    const link = button.parentElement.querySelector("input")
    link.select()
    try {
      await navigator.clipboard.writeText(link.value)
    } catch (_) {
      // over http:// a browser gives no clipboard, but copies what is marked
      if (!document.execCommand("copy")) return say($("error"), "The browser did not copy it. The link is marked: copy it by hand.")
    }
    button.textContent = "Copied"
    setTimeout(() => { button.textContent = "Copy link" }, 2000)
  }
  const show = (state) => {
    const bot = `@${state.bot}`
    $("loading").hidden = true
    $("retry").hidden = true
    form.hidden = state.connected
    $("hint").hidden = state.connected
    $("pair").hidden = !state.connected || state.paired
    $("paired").hidden = !state.paired
    $("steps").textContent = state.code
      ? `Open ${bot} in Telegram and press Start, or send it: /start ${state.code}`
      : "The code has run out. Make a new one, then open the bot."
    const open = $("open")
    open.hidden = !state.code
    open.href = `https://t.me/${encodeURIComponent(state.bot)}?start=${encodeURIComponent(state.code)}`
    $("where").textContent = `Messages go to ${state.chat || "your chat"} through ${bot}. Reply there to a message of a session to write to it; /sessions lists what runs.`
    say($("problem"), state.error)
    showPeople(state)
    clearTimeout(again)
    // a chat is paired in Telegram: look until it is
    if (state.connected && (!state.paired || state.people.some((person) => person.code))) again = setTimeout(load, 3000)
  }
  const failed = (error) => {
    $("loading").hidden = true
    say($("error"), error.message)
  }
  const load = () => call("/telegram/state").then(show, (error) => {
    failed(error)
    $("retry").hidden = false
  })
  const ask = async (title, text, confirmButtonText) => (await Swal.fire({
    title,
    text,
    showCancelButton: true,
    confirmButtonText,
    focusCancel: true,
    reverseButtons: true,
    buttonsStyling: false,
    customClass: { confirmButton: "task-button danger", cancelButton: "task-button" },
  })).isConfirmed

  form.addEventListener("submit", (event) => {
    event.preventDefault()
    say($("error"), "")
    PinokioBusy(form.querySelector("button"), () => call("/telegram/connect", { token: form.elements.token.value }))
      .then((state) => {
        form.reset()
        show(state)
      }, failed) // the token stays in the field
  })
  add.addEventListener("submit", (event) => {
    event.preventDefault()
    say($("error"), "")
    say($("said"), "")
    PinokioBusy(add.querySelector("button"), () => call("/telegram/invite", { id: add.elements.id.value })).then(show, failed)
  })
  root.addEventListener("click", async (event) => {
    const button = event.target.closest("[data-telegram-action]")
    if (!button) return
    const action = button.dataset.telegramAction
    say($("error"), "")
    say($("said"), "")
    if (action === "retry") return PinokioBusy(button, load)
    if (action === "copy") return copyLink(button)
    const { telegramPerson: id, telegramName: name } = button.dataset
    if (action === "remove" && !(await ask(`Remove ${name} from Telegram?`, `The bot no longer answers ${name}. The rights on the People page stay.`, "Remove"))) return
    if (action === "forget" && !(await ask("Disconnect Telegram?", "The bot stops for everybody, and Pinokio forgets its token and all chats.", "Disconnect"))) return
    PinokioBusy(button, () => call(`/telegram/${action}`, id ? { id } : {})).then((state) => {
      show(state)
      if (action === "test") say($("said"), "Sent. Look in Telegram.")
    }, failed)
  })
  load()
})()
