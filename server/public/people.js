// The People page (views/people.ejs). The routes are in server/routes/people.js.
(() => {
  const errorBox = document.querySelector("[data-people-error]")
  const call = async (button, path, body = {}) => {
    errorBox.hidden = true
    try {
      await PinokioBusy(button, async () => {
        const response = await fetch(`/people${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
        const payload = await response.json().catch(() => ({}))
        if (!response.ok || !payload.ok) throw new Error(payload.error || `Pinokio answered ${response.status}.`)
        location.href = "/people"
      }, { leaves: true })
    } catch (error) {
      errorBox.textContent = error.message
      errorBox.hidden = false
      errorBox.scrollIntoView({ block: "center" })
    }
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

  const own = document.querySelector("[data-super-admin]")
  if (own) own.addEventListener("submit", async (event) => {
    event.preventDefault()
    if (await ask("Change the code of the super admin?", "Your other devices that use the old code are signed out.", "Change code")) call(own.querySelector("[type=submit]"), "/super-admin/code", { code: own.querySelector("[name=code]").value })
  })

  for (const form of document.querySelectorAll("[data-person]")) {
    const { person: id, personName: name } = form.dataset
    const role = form.querySelector("[name=role]")
    role.addEventListener("change", () => { for (const list of form.querySelectorAll("[data-person-projects]")) list.hidden = role.value === "admin"; form.querySelector("[data-person-rule]").hidden = role.value !== "developer" })
    form.addEventListener("submit", (event) => {
      event.preventDefault()
      call(form.querySelector("[type=submit]"), id ? `/${id}` : "", {
        name: form.querySelector("[name=name]").value,
        role: role.value,
        projects: [...form.querySelectorAll("[name=projects]:checked")].map((box) => box.value),
        apps: [...form.querySelectorAll("[name=apps]:checked")].map((box) => box.value),
        rule: form.querySelector("[name=rule]").value,
      })
    })
    if (!id) continue
    const code = form.querySelector("[data-person-code]")
    code.addEventListener("click", async () => {
      if (await ask(`New code for ${name}?`, `The old code stops working, and ${name} is signed out on every device.`, "New code")) call(code, `/${id}/new-code`)
    })
    const remove = form.querySelector("[data-person-remove]")
    remove.addEventListener("click", async () => {
      if (await ask(`Remove ${name}?`, `${name} is signed out at once. Projects and workspaces stay. Commands that ${name} started keep running until you stop them.`, "Remove")) call(remove, `/${id}/remove`)
    })
  }
})()
