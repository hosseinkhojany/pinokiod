// The Projects pages (views/projects.ejs, views/project.ejs): the Open / Clone dialog on the list,
// and the buttons of one project. The routes are in server/routes/projects.js.
(() => {
  const $ = (selector, root = document) => root.querySelector(selector)
  const errorBox = $("[data-project-error]")

  const showError = (message) => {
    errorBox.textContent = message || ""
    errorBox.hidden = !message
    // it can be far from the button
    if (message && errorBox.scrollIntoView) errorBox.scrollIntoView({ block: "nearest" })
  }
  const call = async (url, body) => {
    const response = await fetch(url, body && {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
    const payload = await response.json().catch(() => ({}))
    if (!response.ok || !payload.ok) throw Object.assign(new Error(payload.error || `Pinokio answered ${response.status}.`), { changes: payload.changes })
    return payload
  }

  // ---- the dialog -----------------------------------------------------------
  const dialog = $("[data-project-dialog]")
  if (dialog) {
    const forms = { open: $("[data-project-form=open]"), clone: $("[data-project-form=clone]") }
    const modes = [...dialog.querySelectorAll("[data-project-mode]")]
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
      folders.show(field("path").value)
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
        await PinokioBusy($("[type=submit]", forms.open), async () => {
          const { project } = await call("/projects/open", { path: field("path").value })
          location.href = `/projects/${project.id}`
        }, { leaves: true })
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
        await PinokioBusy($("[type=submit]", forms.clone), async () => {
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
        }, { leaves: true })
      } catch (error) {
        setBusy(false)
        showError(error.message)
      }
      job = null
      cancel.classList.add("task-hidden")
    })
    cancel.addEventListener("click", () => {
      PinokioBusy(cancel, () => call(`/projects/clone/${job}/cancel`, {})).catch((error) => showError(error.message))
    })

    // The folders and files of the computer Pinokio runs on. A click on a folder goes into it and
    // makes it the one in the field; files are there to recognize the folder by.
    const folderList = (name) => {
      const box = $(`[data-project-folders=${name}]`)
      let latest = 0
      const row = (item, icon) => {
        const node = document.createElement(item.folder ? "button" : "div")
        node.className = "project-folders-item"
        const image = document.createElement("i")
        image.className = `fa-solid ${icon || (item.folder ? "fa-folder" : "fa-file")}`
        image.setAttribute("aria-hidden", "true")
        node.append(image, item.name)
        if (item.folder) {
          node.type = "button"
          node.addEventListener("click", () => show(item.path, true))
        }
        return node
      }
      const note = (text) => {
        const node = document.createElement("div")
        node.className = "project-folders-item"
        node.textContent = text
        return node
      }
      // in place of the list
      const state = (text, loading) => {
        const node = document.createElement("div")
        node.className = "project-folders-path"
        node.setAttribute("role", "status")
        if (loading) {
          const image = document.createElement("i")
          image.className = "fa-solid fa-circle-notch fa-spin"
          image.setAttribute("aria-hidden", "true")
          node.append(image, " ")
        }
        node.append(text)
        return node
      }
      const show = async (folder, picked) => {
        const turn = latest += 1
        showError("")
        box.setAttribute("aria-busy", "true")
        if (!box.querySelector("button")) box.replaceChildren(state("Loading…", true))
        try {
          const { path, parent, items, more } = await call(`/projects/folders?path=${encodeURIComponent(folder)}`)
          if (turn !== latest) return
          if (picked) field(name).value = path
          const hadFocus = box.contains(document.activeElement)
          const here = document.createElement("div")
          here.className = "project-folders-path"
          here.textContent = path
          const list = document.createElement("div")
          list.className = "project-folders-items"
          if (parent) list.append(row({ name: "Up one folder", path: parent, folder: true }, "fa-arrow-up"))
          list.append(...items.map((item) => row(item)))
          if (more) list.append(note(`${more} more are not shown. Type the path to get to them.`))
          if (!items.length) list.append(note("This folder is empty."))
          box.replaceChildren(here, list)
          if (hadFocus) (list.querySelector("button") || field(name)).focus()
        } catch (error) {
          if (turn !== latest) return
          if (!box.querySelector("button")) box.replaceChildren(state("This folder could not be read."))
          showError(error.message)
        }
        box.removeAttribute("aria-busy")
      }
      field(name).addEventListener("change", () => { if (!box.hidden && field(name).value.trim()) show(field(name).value) })
      return { box, show }
    }
    const folders = folderList("path")
    const parents = folderList("parent")
    const browse = $("[data-project-browse]")
    browse.addEventListener("click", () => {
      parents.box.hidden = !parents.box.hidden
      browse.setAttribute("aria-expanded", String(!parents.box.hidden))
      // the suggested folder is only made by the first clone
      if (!parents.box.hidden) parents.show(field("parent").value === field("parent").defaultValue ? "" : field("parent").value)
    })

    if (dialog.dataset.open) openDialog()
    return
  }

  // ---- one project, or one workspace of it ------------------------------------
  const { projectApi: api, projectName: name, projectPath: folder } = $("[data-project-api]").dataset
  const on = (selector, type, action) => {
    const node = $(selector)
    if (node) node.addEventListener(type, action)
  }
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

  on("[data-project-remove]", "click", async (event) => {
    const button = event.currentTarget
    if (!await ask("Remove from list?", `${name} leaves this list. Its folder and files stay where they are.`, "Remove")) return
    showError("")
    PinokioBusy(button, async () => {
      await call(`${api}/remove`, {})
      location.href = "/projects"
    }, { leaves: true }).catch((error) => showError(error.message))
  })
  on("[data-workspace-delete]", "click", async (event) => {
    const button = event.currentTarget
    if (!await ask("Delete this workspace?", `This stops everything in it and deletes ${folder} with all files, also those that Git ignores, such as .env. The branch and its commits stay in the project.`, "Delete")) return
    showError("")
    PinokioBusy(button, async () => {
      await call(`${api}/delete`, {}).catch(async (error) => {
        if (!error.changes) throw error
        if (await ask("Delete work that is not committed?", error.changes.join("\n"), "Delete anyway")) return call(`${api}/delete`, { force: true })
        throw new Error("")
      })
      location.href = api.replace(/\/workspaces\/.*/, "")
    }, { leaves: true }).catch((error) => showError(error.message))
  })
  on("iframe.project-files", "load", () => { $("[data-project-files-loading]").hidden = true })

  // The terminals of this folder and earlier sessions in it (shell-sessions.js). A pick opens in the
  // docked window, or on a phone on its own page.
  const sessions = $("[data-project-sessions]")
  if (sessions && window.PinokioShellSessions) {
    const pick = (item) => {
      const bar = window.PinokioAgentBar
      if (!(bar && bar.openShell && bar.openShell(item, folder))) location.href = item.href
    }
    const list = window.PinokioShellSessions.list(sessions, { folder, first: 5, pick })
    list.read()
    // a terminal was opened or has ended
    window.addEventListener("pinokio:sessions-changed", () => list.readRunning())
  }

  const tools = $("[data-project-tools]")
  if (!tools) return
  on("[data-project-reveal]", "click", (event) => {
    const done = $("[data-project-done]")
    showError("")
    done.hidden = true
    PinokioBusy(event.currentTarget, async () => {
      await call(`${api}/reveal`, {})
      // nothing is to be seen here when this browser is on another computer
      done.textContent = "The folder is open on the computer that runs Pinokio."
      done.hidden = false
    }).catch((error) => showError(error.message))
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
  }).catch(() => showError("The list of editors could not be read.")).then(() => $("[data-project-editors]").remove())
})()
