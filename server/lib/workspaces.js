// Workspaces: places to work on a project next to its own folder. A workspace is a folder with its
// own branch, made with "git worktree", and what runs in it. The history is shared with the project.
//
// The folder of the project itself can be used the same way, without a workspace: get() gives it for
// the id of the project. It is in no list here, and is never deleted.
//
// Only { id, project_id, path, branch, command, created_at } is kept, in ~/.pinokio/config.json.
// Whether it runs is read from Pinokio's list of shells each time, so it is right after a crash or
// a restart too.
//
// It runs on the host, as Pinokio itself: a workspace keeps work apart, it does not lock anyone out.
const crypto = require("crypto")
const fs = require("fs")
const os = require("os")
const path = require("path")
const { execFile } = require("child_process")
const { fail, text } = require("./projects")

const STORE_KEY = "workspaces"
const SHOWN_CHANGES = 10
// A repository can bring hooks and a file watcher of its own: making a workspace runs none of them
const NO_REPOSITORY_COMMANDS = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"]

class Workspaces {
  constructor({ kernel, projects, home = os.homedir() }) {
    this.kernel = kernel
    this.projects = projects
    // Outside the Pinokio home, whose files the server hands out
    this.root = path.join(home, "pinokio-workspaces")
  }

  list() {
    const saved = this.kernel.store.get(STORE_KEY)
    return Array.isArray(saved) ? saved : []
  }
  of(projectId) {
    return this.list().filter((item) => item.project_id === projectId)
  }
  get(projectId, id) {
    if (id === projectId) {
      const project = this.projects.get(projectId)
      return { id, project_id: id, path: project.path, branch: "", command: project.command || "" }
    }
    const workspace = this.of(projectId).find((item) => item.id === id)
    if (!workspace) throw fail(404, "Workspace not found.")
    return workspace
  }
  save(workspace) {
    if (workspace.id === workspace.project_id) return this.projects.setCommand(workspace.id, workspace.command)
    this.kernel.store.set(STORE_KEY, [...this.list().filter((item) => item.id !== workspace.id), workspace])
  }

  async git(folder, ...args) {
    return new Promise((resolve, reject) => {
      const all = ["-C", folder, ...NO_REPOSITORY_COMMANDS, "-c", "core.longpaths=true", ...args]
      // not in the folder: Windows would run a git.exe lying there
      // LC_ALL: some answers are recognized by their English text
      const options = { cwd: this.kernel.homedir, env: { ...this.projects.gitEnv(), LC_ALL: "C" }, windowsHide: true, maxBuffer: 64 * 1024 * 1024 }
      execFile("git", all, options, (error, stdout, stderr) => {
        if (!error) return resolve(stdout)
        reject(fail(400, error.code === "ENOENT" ? "Git was not found. Install it from the Tools page." : this.projects.reason(stderr)))
      })
    })
  }

  // ---- create and delete -----------------------------------------------------
  // For a branch that exists, here or at a remote, or for a new one that starts where the project is now
  async create(projectId, input) {
    const project = this.projects.get(projectId)
    const branch = text(input)
    if (!branch) throw fail(400, "Enter a branch.")
    await this.git(project.path, "rev-parse", "--verify", "HEAD").catch((error) => {
      throw /needed a single revision/i.test(error.message) ? fail(400, "Make a first commit in this project, then create a workspace.") : error
    })
    await this.git(project.path, "check-ref-format", "--branch", branch).catch(() => { throw fail(400, "This is not a valid branch name.") })
    const refs = (await this.git(project.path, "for-each-ref", "--format=%(refname)", `refs/heads/${branch}`, `refs/remotes/*/${branch}`)).split("\n")
    // the patterns also find branches below this one, such as feature/x for feature
    const known = refs.some((ref) => ref === `refs/heads/${branch}` || (ref.startsWith("refs/remotes/") && ref.endsWith(`/${branch}`)))

    const folder = await this.makeFolder(project.name, branch)
    try {
      await this.git(project.path, "worktree", "add", ...(known ? [folder, branch] : ["-b", branch, folder]))
    } catch (error) {
      await fs.promises.rm(folder, { recursive: true, force: true }).catch(() => {})
      const place = /already (?:used by worktree|checked out) at '(.+)'/.exec(error.message)
      throw place ? fail(409, `The branch ${branch} is open already, in ${path.normalize(place[1])}. A branch can be open in one folder at a time. Enter a new name to start a branch from here.`) : error
    }
    const workspace = { id: crypto.randomUUID(), project_id: project.id, path: folder, branch, command: "", created_at: new Date().toISOString() }
    this.save(workspace)
    return workspace
  }
  async makeFolder(projectName, branch) {
    const parent = path.join(this.root, projectName)
    await fs.promises.mkdir(parent, { recursive: true })
    const name = branch.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^\.+|\.+$/g, "") || "workspace"
    for (let i = 1; ; i += 1) {
      const folder = path.join(parent, i === 1 ? name : `${name}-${i}`)
      try {
        await fs.promises.mkdir(folder)
        return folder
      } catch (error) {
        if (error.code !== "EEXIST" || i === 100) throw fail(500, `Could not create ${folder}: ${error.message}`)
      }
    }
  }

  // What would be lost with the folder, or [] for nothing. Files that Git ignores are not in it.
  async changes(workspace) {
    if (!(await exists(workspace.path))) return []
    try {
      const lines = (await this.git(workspace.path, "status", "--porcelain", "--untracked-files=normal")).split("\n").filter(Boolean)
      const more = lines.length - SHOWN_CHANGES
      return [
        ...((await branchOf(workspace.path)) ? [] : ["No branch is checked out here, so commits can be lost."]),
        ...lines.slice(0, SHOWN_CHANGES).map((line) => `${line.startsWith("??") ? "new" : line.slice(0, 2).includes("D") ? "deleted" : "changed"}: ${line.slice(3)}`),
        ...(more > 0 ? [`and ${more} more`] : []),
      ]
    } catch (error) {
      return [`Git can't tell what has changed: ${error.message}`]
    }
  }

  // Deletes the folder. The branch and its commits stay in the project.
  async delete(projectId, id, { force = false } = {}) {
    const workspace = this.get(projectId, id)
    // <root>/<project>/<workspace> is all this may delete, whatever the saved list says
    const place = path.relative(this.root, path.resolve(workspace.path))
    if (path.isAbsolute(place) || place.startsWith("..") || place.split(path.sep).length !== 2) {
      throw fail(400, `This folder is not in ${this.root}.`)
    }
    this.projects.gitEnv() // not before Pinokio knows its tools: git is needed at the end
    const changes = force ? [] : await this.changes(workspace)
    if (changes.length) throw Object.assign(fail(409, "This workspace has changes that are not committed."), { changes })
    this.stop(projectId, id)
    // Not "git worktree remove": on Windows it stops halfway at a file that is still held for a moment
    await fs.promises.rm(workspace.path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch((error) => {
      throw fail(500, `The folder could not be deleted: ${error.message}. Close the programs that use it, then try again.`)
    })
    // Makes the project forget it, or its branch stays in use. The project itself can be gone.
    const project = this.projects.list().find((item) => item.id === projectId)
    if (project && await exists(project.path)) {
      await this.git(project.path, "worktree", "remove", "--force", workspace.path).catch((error) => {
        if (!/is not a working tree/i.test(error.message)) throw error
      })
    }
    this.kernel.store.set(STORE_KEY, this.list().filter((item) => item.id !== id))
  }

  // ---- run -------------------------------------------------------------------
  // The shell of the start command. A page at /shell/<this> shows it.
  shellId(workspace) {
    return `shell/workspace-${workspace.id}?session=${workspace.id}`
  }
  shells(workspace) {
    return this.kernel.shell.shells.filter((shell) => !shell.done && shell.path && this.kernel.shell.isPathWithin(workspace.path, shell.path))
  }
  async inspect(workspace) {
    const missing = !(await exists(workspace.path))
    const shells = this.shells(workspace)
    const running = shells.some((shell) => shell.id === this.shellId(workspace))
    return {
      ...workspace,
      branch: (await branchOf(workspace.path)) || (missing ? workspace.branch : ""),
      missing,
      running,
      // the folder of the project itself
      main: workspace.id === workspace.project_id,
      // opened by hand, agents included
      terminals: shells.length - (running ? 1 : 0),
      shell: `/${this.shellId(workspace)}&${new URLSearchParams({ path: workspace.path, message: workspace.command })}`,
    }
  }
  async start(projectId, id, input) {
    const workspace = { ...this.get(projectId, id), command: text(input) }
    if (!workspace.command || /[\r\n\0]/.test(workspace.command)) throw fail(400, "Enter the command that starts the project, in one line.")
    if (!(await exists(workspace.path))) throw fail(404, `Folder not found: ${workspace.path}`)
    const shell = this.shellId(workspace)
    const find = () => this.shells(workspace).find((item) => item.id === shell)
    if (find()) throw fail(409, "It runs already.")
    this.save(workspace)
    // the call a shell page makes, so that such a page can show it
    this.kernel.api.process({ id: shell, method: "kernel.bin.exec", mode: "run", path: workspace.path, message: workspace.command })
      .catch((error) => console.error("[workspaces] start failed:", error))
    // Until its process is there: Pinokio lists a shell a moment before that, and a shell page that
    // opens in between starts the command a second time
    let seen = false
    for (let i = 0; i < 200; i += 1) {
      const item = find()
      if (item ? item.ptyProcess : seen) break
      seen = seen || !!item
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    return this.inspect(workspace)
  }
  // Everything that runs in the workspace, terminals too. In the folder of the project only the
  // start command: the owner and others can be at work there.
  stop(projectId, id) {
    const workspace = this.get(projectId, id)
    const own = this.shellId(workspace)
    for (const shell of this.shells(workspace)) {
      if (id !== projectId || shell.id === own) this.kernel.shell.kill({ id: shell.id })
    }
  }
}

const exists = (folder) => fs.promises.access(folder).then(() => true, () => false)
const read = (file) => fs.promises.readFile(file, "utf8").catch(() => "")

// The branch, read without git. In a worktree .git is a file that says where the rest is.
async function branchOf(folder) {
  const place = /^gitdir: (.+)/.exec(await read(path.join(folder, ".git")))
  const head = await read(path.join(place ? path.resolve(folder, place[1].trim()) : path.join(folder, ".git"), "HEAD"))
  const branch = /^ref: refs\/heads\/(.+)/.exec(head)
  return branch ? branch[1].trim() : ""
}

module.exports = Workspaces
