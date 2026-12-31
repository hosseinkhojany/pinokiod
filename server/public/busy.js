// What a button shows while the backend works for it: a turning icon, and it cannot be pressed again.
//
//   await PinokioBusy(button, () => call(...))                    free again when that has ended, well or not
//   await PinokioBusy(button, () => call(...), { leaves: true })  another page opens when it went well:
//                                                                 busy until that page is there
//
// An error goes on to the caller, who shows it. Anything else than a button, such as a list to choose
// from, is only switched off.
(() => {
  window.PinokioBusy = async (button, action, { leaves = false } = {}) => {
    if (button.getAttribute("aria-busy") === "true") return
    const focused = document.activeElement === button
    let icon = button.querySelector("i")
    const own = icon && icon.className
    if (!icon && button.tagName === "BUTTON") {
      icon = document.createElement("i")
      icon.setAttribute("aria-hidden", "true")
      button.prepend(icon)
    }
    if (icon) icon.className = "fa-solid fa-circle-notch fa-spin"
    button.setAttribute("aria-busy", "true")
    button.disabled = true
    const free = () => {
      if (own) icon.className = own
      else if (icon) icon.remove()
      button.removeAttribute("aria-busy")
      button.disabled = false
      // a button that is switched off loses the keyboard
      if (focused && document.activeElement === document.body) button.focus()
    }
    try {
      const answer = await action()
      // Back in the browser can bring this page back as it was left
      if (leaves) window.addEventListener("pageshow", free, { once: true })
      else free()
      return answer
    } catch (error) {
      free()
      throw error
    }
  }
})()
