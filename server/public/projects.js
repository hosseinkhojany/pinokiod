// The Projects pages (views/projects.ejs, views/project.ejs): the Open / Clone dialog on the list,
// and the buttons of one project. The routes are in server/routes/projects.js.
(() => {
  const $ = (selector, root = document) => root.querySelector(selector)
  const errorBox = $("[data-project-error]")

  const showError = (message) => {
    errorBox.textContent = message || ""
    errorBox.hidden = !message
  }
  const call = async (url, body) => {
    const response = await fetch(url, body && {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
    const payload = await response.json().catch(() => ({}))
    if (!response.ok || !payload.ok) throw new Error(payload.error || `Pinokio answered ${response.status}.`)
    return payload
  }

  // ---- the dialog -----------------------------------------------------------
  const dialog = $("[data-project-dialog]")
  if (dialog) {
    const forms = { open: $("[data-project-form=open]"), clone: $("[data-project-form=clone]") }
    const modes = [...dialog.querySelectorAll("[data-project-mode]")]
    const browsers = [...dialog.querySelectorAll("[data-project-browse]")]
    const cancel = $("[data-project-cancel]")
    const progress = $("[data-project-progress]")
    const field = (name) => dialog.querySelector(`[name=${name}]`)
    let job = null
    let opener = null

    const setMode = (mode) => {
      for (const button of modes) {
        const on = button.dataset.projectMode === mode
        button.classList.toggle("active", on)
        button.setAttribute("aria-pressed", String(on))
        forms[button.dataset.projectMode].classList.toggle("task-hidden", !on)
      }
      showError("")
      field(mode === "open" ? "path" : "url").focus()
    }
    const openDialog = () => {
      opener = document.activeElement
      dialog.hidden = false
      setMode("open")
    }
    // stays open while a clone runs, so its progress and Cancel are never out of reach
    const closeDialog = () => {
      if (job) return
      dialog.hidden = true
      if (opener && opener.focus) opener.focus()
    }
    const setBusy = (busy) => {
      for (const node of dialog.querySelectorAll("input, button")) node.disabled = busy && node !== cancel
      if (!busy) progress.textContent = ""
    }

    $("[data-project-add]").addEventListener("click", openDialog)
    $("[data-project-close]").addEventListener("click", closeDialog)
    $(".task-tool-sheet-backdrop", dialog).addEventListener("click", closeDialog)
    dialog.addEventListener("keydown", (event) => { if (event.key === "Escape") closeDialog() })
    modes.forEach((button) => button.addEventListener("click", () => setMode(button.dataset.projectMode)))

    forms.open.addEventListener("submit", async (event) => {
      event.preventDefault()
      showError("")
      setBusy(true)
      try {
        const { project } = await call("/projects/open", { path: field("path").value })
        location.href = `/projects/${project.id}`
      } catch (error) {
        setBusy(false)
        showError(error.message)
      }
    })

    // the name follows the URL until the user types one
    let named = false
    field("name").addEventListener("input", () => { named = field("name").value !== "" })
    field("url").addEventListener("input", () => {
      if (named) return
      const last = field("url").value.trim().replace(/[\\/]+$/, "").split(/[\\/:]/).pop()
      field("name").value = last.replace(/\.git$/i, "").replace(/[^A-Za-z0-9._-]+/g, "-")
    })

    forms.clone.addEventListener("submit", async (event) => {
      event.preventDefault()
      showError("")
      setBusy(true)
      progress.textContent = "Starting…"
      try {
        job = (await call("/projects/clone", { url: field("url").value, parent: field("parent").value, name: field("name").value })).job
        cancel.classList.remove("task-hidden")
        let state
        do {
          await new Promise((resolve) => setTimeout(resolve, 500))
          state = await call(`/projects/clone/${job}`)
          progress.textContent = state.progress || "Connecting…"
        } while (state.status === "running")
        if (state.status !== "done") throw new Error(state.error)
        location.href = `/projects/${state.project.id}`
      } catch (error) {
        setBusy(false)
        showError(error.message)
      }
      job = null
      cancel.classList.add("task-hidden")
      cancel.disabled = false
    })
    cancel.addEventListener("click", () => {
      cancel.disabled = true
      call(`/projects/clone/${job}/cancel`, {}).catch((error) => {
        cancel.disabled = false
        showError(error.message)
      })
    })

    // The system's folder picker opens on the computer Pinokio runs on, so it is offered only there
    if (/^(localhost|127\.0\.0\.1|\[::1\])$|\.localhost$/.test(location.hostname)) {
      browsers.forEach((button) => {
        button.classList.remove("task-hidden")
        button.addEventListener("click", async () => {
          showError("")
          button.disabled = true
          const picker = new Socket()
          try {
            const folder = await new Promise((resolve, reject) => {
              picker.run({ method: "kernel.bin.filepicker", params: { title: "Choose a folder", type: "folder" } }, (packet) => {
                if (packet.type === "result") resolve(packet.data && packet.data.paths && packet.data.paths[0])
                else if (packet.type === "error") reject(new Error())
              }).then(() => resolve(null), reject)
            })
            if (folder) field(button.dataset.projectBrowse).value = folder
          } catch (_) {
            showError("The folder picker could not be opened. Type the path instead.")
          }
          picker.close()
          button.disabled = false
        })
      })
    }

    if (dialog.dataset.open) openDialog()
    return
  }

  // ---- one project ----------------------------------------------------------
  const { projectId: id, projectName: name, projectPath: folder } = $("[data-project-id]").dataset

  $("[data-project-remove]").addEventListener("click", async () => {
    const { isConfirmed } = await Swal.fire({
      title: "Remove from list?",
      text: `${name} leaves this list. Its folder and files stay where they are.`,
      showCancelButton: true,
      confirmButtonText: "Remove",
      focusCancel: true,
      reverseButtons: true,
      buttonsStyling: false,
      customClass: { confirmButton: "task-button danger", cancelButton: "task-button" },
    })
    if (!isConfirmed) return
    call(`/projects/${id}/remove`, {}).then(() => { location.href = "/projects" }, (error) => showError(error.message))
  })

  const tools = $("[data-project-tools]")
  if (!tools) return
  $("[data-project-reveal]").addEventListener("click", () => {
    showError("")
    call(`/projects/${id}/reveal`, {}).catch((error) => showError(error.message))
  })
  // One button for each desktop plugin (VS Code, Cursor, ...), opened the way the bar at the top opens it
  fetch("/api/plugin/menu").then((response) => response.json()).then(({ menu }) => {
    for (const plugin of menu.filter((item) => item.category === "ide" && item.href)) {
      const button = document.createElement("button")
      button.type = "button"
      button.className = "task-button"
      button.textContent = plugin.title
      button.addEventListener("click", () => {
        const url = new URL(plugin.href, location.origin)
        url.searchParams.set("cwd", folder)
        const href = url.pathname + url.search
        const bar = window.PinokioAgentBar
        if (!(bar && bar.openShell && bar.openShell({ href, label: plugin.title }, folder))) location.href = href
      })
      tools.appendChild(button)
    }
  }).catch(() => showError("The list of editors could not be read."))
})()
