// The Telegram section of the Settings page (server/routes/telegram.js): connect a bot, pair the chat,
// send a test message, disconnect.
(() => {
  const root = document.querySelector("[data-telegram]")
  if (!root) return
  const $ = (name) => root.querySelector(`[data-telegram-${name}]`)
  const form = $("connect")
  let again = null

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
    clearTimeout(again)
    // the chat is paired in Telegram: look until it is
    if (state.connected && !state.paired) again = setTimeout(load, 3000)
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
  root.addEventListener("click", async (event) => {
    const button = event.target.closest("[data-telegram-action]")
    if (!button) return
    const action = button.dataset.telegramAction
    say($("error"), "")
    say($("said"), "")
    if (action === "retry") return PinokioBusy(button, load)
    if (action === "forget" && !(await ask("Disconnect Telegram?", "Pinokio stops sending messages there, and forgets the token.", "Disconnect"))) return
    PinokioBusy(button, () => call(`/telegram/${action}`, {})).then((state) => {
      show(state)
      if (action === "test") say($("said"), "Sent. Look in Telegram.")
    }, failed)
  })
  load()
})()
