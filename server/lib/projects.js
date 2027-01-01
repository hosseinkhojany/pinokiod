// Projects: ordinary source folders on this computer that the user opened or cloned.
// A project is not a Pinokio app: it can be anywhere on the disk and needs no launcher.
//
// Only { id, path, name, added_at } is kept, in ~/.pinokio/config.json. The rest is read from the
// folder when a page is shown.
//
// Nothing here runs or writes anything in a project's folder. That includes the git program: a
// repository's own .git/config can name a command that "git status" would run (core.fsmonitor).
const crypto = require("crypto")
const fs = require("fs")
const os = require("os")
const path = require("path")
const { spawn } = require("child_process")
const { once } = require("events")
const git = require("isomorphic-git")
const kill = require("kill-sync")

const STORE_KEY = "projects"
const LOG_LIMIT = 4000
const ENTRY_LIMIT = 1000
const byName = new Intl.Collator(undefined, { numeric: true }).compare
const MANIFESTS = [
  ["package.json", "Node.js"],
  ["pyproject.toml", "Python"],
  ["requirements.txt", "Python"],
  ["go.mod", "Go"],
  ["Cargo.toml", "Rust"],
  ["pom.xml", "Java"],
  ["build.gradle", "Gradle"],
  ["build.gradle.kts", "Gradle"],
  ["pubspec.yaml", "Dart"],
  ["composer.json", "PHP"],
  ["Gemfile", "Ruby"],
  [/\.(sln|csproj)$/i, ".NET"],
  ["Dockerfile", "Docker"],
]

const fail = (status, message) => Object.assign(new Error(message), { status })
const text = (value) => (typeof value === "string" ? value.trim() : "")
const sameKey = (folder) => (process.platform === "win32" ? folder.toLowerCase() : folder)
const isNetworkPath = (folder) => process.platform === "win32" && /^[\\/]{2}/.test(folder)

// A remote URL without its login part, which can hold a token
const withoutLogin = (remote) => remote.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/]*@/i, "$1")

function parseCloneUrl(input) {
  const url = text(input)
  // user@host:path, but not "transport::address", which can name a command to run
  if (/^[A-Za-z0-9_][\w.-]*@[A-Za-z0-9][\w.-]*:(?!:)[^\s\0]+$/.test(url)) return url
  let parsed = null
  if (/^(https?|ssh):\/\/[^\s\0]+$/i.test(url)) {
    try { parsed = new URL(url) } catch (_) {}
  }
  if (!parsed || !/^[A-Za-z0-9[]/.test(parsed.hostname)) {
    throw fail(400, "Enter a Git URL, such as https://github.com/owner/repo or git@github.com:owner/repo.git")
  }
  // it would show in the process list and be kept in the clone's .git/config
  if (parsed.password || (parsed.protocol !== "ssh:" && parsed.username)) {
    throw fail(400, "Remove the login part (everything before the @) from the URL. For private GitHub repositories, log in to GitHub from the Login page.")
  }
  return url
}

// The other disks of a Windows computer. A network drive that is away can take long to say so.
async function drives() {
  const letters = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"].map((letter) => `${letter}:\\`)
  const found = await Promise.all(letters.map((drive) => Promise.race([
    fs.promises.access(drive).then(() => true, () => false),
    new Promise((resolve) => setTimeout(resolve, 1000, false)),
  ])))
  return letters.filter((_, index) => found[index])
}

async function resolveFolder(input) {
  const folder = text(input)
  if (!folder || folder.includes("\0") || !path.isAbsolute(folder)) throw fail(400, "Enter the full path of a folder.")
  // checked before the folder is touched: looking at \\server\share sends the user's login to that server
  if (isNetworkPath(folder)) throw fail(400, "Network folders are not supported.")
  let real
  try {
    real = await fs.promises.realpath(folder)
    const dir = await fs.promises.opendir(real)
    await dir.close()
  } catch (error) {
    if (error.code === "ENOENT") throw fail(404, `Folder not found: ${folder}`)
    if (error.code === "ENOTDIR") throw fail(400, `This is not a folder: ${folder}`)
    throw fail(400, `This folder can't be read: ${folder}`)
  }
  if (isNetworkPath(real)) throw fail(400, "Network folders are not supported.")
  return real
}

// What a coding agent is asked to make a launcher for the project: an app of My Apps that starts the
// code where it is. And the name of its folder, "" when none can be made from the name of the project.
function makeAppRequest({ name, path: folder }) {
  const prompt = `Make a Pinokio app launcher for the project that is already on this computer, in this folder:
${folder}

Read its README and its manifests first. If it has Pinokio scripts of its own, follow them.

Where things go:
- Write the launcher files in the current folder only. Clone or copy nothing, and make no "app" folder: each shell.run gets the absolute path of the project as its "path".
- Do not edit, move, delete or commit files of the project. Only its own install and build may add files there, such as node_modules. A Python environment goes into the current folder, by its absolute path.

The scripts:
- start.js starts the server on a free port and on 127.0.0.1, and sets the local variable "url" to the address of its page. Without "url", other devices cannot open the app.
- The page is also opened under other host names, through Remote or a public link. So start the production build when there is one: development servers such as Vite refuse unknown host names. If there is only a development server, allow other hosts with an option or an environment variable.
- start.js has requires: [{ name: "cloudflared" }], for the public link. Leave PINOKIO_SHARE_CLOUDFLARE off: I turn it on myself.
- update.js installs the dependencies again and does not run git pull.
- reset.js deletes only what install.js made, never source files, data or .env.

Ask me when a secret, a database or another service is missing. At the end, test install, start, the page and stop.`
  return { name: name.replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 80).replace(/^[-.]+|[-.]+$/g, ""), prompt }
}
// The address that opens the Create app dialog, filled in with it. The user picks the agent there. The
// dialog proposes a name itself when there is none.
const makeAppUrl = (project) => `?${new URLSearchParams({ universal: "1", type: "create_app", ...makeAppRequest(project) })}`

class Projects {
  constructor({ kernel, home = os.homedir() }) {
    this.kernel = kernel
    // Outside the Pinokio home, whose files the server hands out (/files, /asset)
    this.home = home
    this.defaultParent = path.join(home, "pinokio-projects")
    // Clones since Pinokio started: id -> { status, log, error, project, cancelled, pid }
    this.jobs = new Map()
  }

  list() {
    const saved = this.kernel.store.get(STORE_KEY)
    return Array.isArray(saved) ? saved : []
  }

  get(id) {
    const project = this.list().find((item) => item.id === id)
    if (!project) throw fail(404, "Project not found.")
    return project
  }

  add(folder) {
    const projects = this.list()
    const known = projects.find((item) => sameKey(item.path) === sameKey(folder))
    if (known) return known
    const project = {
      id: crypto.randomUUID(),
      path: folder,
      name: path.basename(folder),
      added_at: new Date().toISOString(),
    }
    this.kernel.store.set(STORE_KEY, [...projects, project])
    return project
  }

  // What starts the project in its own folder (server/lib/workspaces.js)
  setCommand(id, command) {
    this.get(id)
    this.kernel.store.set(STORE_KEY, this.list().map((item) => (item.id === id ? { ...item, command } : item)))
  }

  // Takes the project off the list. Its folder is left alone.
  remove(id) {
    this.get(id)
    this.kernel.store.set(STORE_KEY, this.list().filter((item) => item.id !== id))
  }

  // What is in a folder, for the dialog in which the user picks one; the user's own folder at first.
  // Only names are read. Hidden ones (.git, $Recycle.Bin) are left out.
  async browse(input) {
    const folder = await resolveFolder(text(input) || this.home)
    const { root } = path.parse(folder)
    const entries = await fs.promises.readdir(folder, { withFileTypes: true })
    const items = await Promise.all(entries.filter((entry) => !/^[.$]/.test(entry.name)).map(async (entry) => {
      const target = path.join(folder, entry.name)
      // Windows: a link is not followed, it can lead to another computer; nearly all of them are folders
      const isFolder = entry.isDirectory() || (entry.isSymbolicLink()
        && (process.platform === "win32" || await fs.promises.stat(target).then((stat) => stat.isDirectory(), () => false)))
      return { name: entry.name, path: target, folder: isFolder }
    }))
    items.sort((a, b) => b.folder - a.folder || byName(a.name, b.name))
    const disks = folder === root && process.platform === "win32" ? (await drives()).filter((drive) => drive !== root) : []
    return {
      path: folder,
      parent: folder === root ? "" : path.dirname(folder),
      items: [...disks.map((drive) => ({ name: drive, path: drive, folder: true })), ...items.slice(0, ENTRY_LIMIT)],
      more: Math.max(0, items.length - ENTRY_LIMIT),
    }
  }

  async open(input) {
    const folder = await resolveFolder(input)
    if (path.parse(folder).root === folder) throw fail(400, "Choose a folder, not a whole disk.")
    return this.add(folder)
  }

  // What the pages show of a project, read from its folder by looking at names and .git only
  async describe(project) {
    const names = await fs.promises.readdir(project.path).catch(() => null)
    if (!names) return { ...project, missing: true }
    const has = (match) => (typeof match === "string" ? names.includes(match) : names.some((name) => match.test(name)))
    const repo = { fs, dir: project.path }
    const isGit = names.includes(".git")
    const branch = isGit ? await git.currentBranch(repo).catch(() => null) : null
    const remote = isGit ? await git.getConfig({ ...repo, path: "remote.origin.url" }).catch(() => null) : null
    return {
      ...project,
      missing: false,
      git: isGit,
      branch: branch || "",
      remote: remote ? withoutLogin(String(remote)) : "",
      kinds: [...new Set(MANIFESTS.filter(([match]) => has(match)).map(([, kind]) => kind))],
      launcher: has("pinokio.js"),
      branches: isGit ? await this.branches(repo) : [],
    }
  }

  // To choose from: the branches here, and those of the remote
  async branches(repo) {
    const names = await Promise.all([git.listBranches(repo), git.listBranches({ ...repo, remote: "origin" })].map((list) => list.catch(() => [])))
    return [...new Set(names.flat())].filter((name) => name !== "HEAD")
  }

  // Shows the folder in the system's file manager. No shell: a folder's name can hold shell commands.
  async reveal({ path: folder }) {
    await resolveFolder(folder)
    const child = process.platform === "win32"
      ? spawn("explorer.exe", [`"${folder}"`], { windowsVerbatimArguments: true, stdio: "ignore" })
      : spawn(process.platform === "darwin" ? "open" : "xdg-open", [folder], { stdio: "ignore", detached: true })
    await once(child, "spawn").catch(() => { throw fail(500, "The file manager could not be opened.") })
    child.unref()
  }

  gitEnv() {
    const env = this.kernel.git.credentialEnv()
    if (!Object.keys(env).some((key) => key.toUpperCase() === "PATH")) {
      throw fail(503, "Pinokio is still starting. Try again in a moment.")
    }
    // ssh would wait for an answer nobody can give: an unknown host or a passphrase
    if (!env.GIT_SSH_COMMAND) env.GIT_SSH_COMMAND = "ssh -o BatchMode=yes"
    return env
  }

  // Starts a clone and answers at once with its id; job(id) tells how it goes.
  async clone({ url, parent, name } = {}) {
    const remote = parseCloneUrl(url)
    const folderName = text(name)
    if (!/^[A-Za-z0-9._-]{1,80}$/.test(folderName) || /^\.+$/.test(folderName)) {
      throw fail(400, "Use only letters, numbers, ., _ or - for the project name.")
    }
    const env = this.gitEnv()
    if (text(parent) === this.defaultParent) await fs.promises.mkdir(this.defaultParent, { recursive: true })
    const root = await resolveFolder(parent)
    const target = path.join(root, folderName)
    // Made here, and only if it is not there yet, so a failed clone removes nothing but its own folder
    try {
      await fs.promises.mkdir(target)
    } catch (error) {
      if (error.code === "EEXIST") throw fail(409, `${target} already exists. Choose another name, or open that folder instead.`)
      throw fail(400, `Could not create ${target}: ${error.message}`)
    }

    const id = crypto.randomUUID()
    const job = { status: "running", log: "", error: "", project: null, cancelled: false, pid: 0 }
    this.jobs.set(id, job)
    const child = spawn("git", ["-c", "protocol.ext.allow=never", "clone", "--progress", "--", remote, target], {
      // not the destination: Windows would run a git.exe lying there
      cwd: this.kernel.homedir,
      env,
      windowsHide: true,
      stdio: ["ignore", "ignore", "pipe"],
    })
    job.pid = child.pid
    child.stderr.setEncoding("utf8")
    child.stderr.on("data", (chunk) => { job.log = (job.log + chunk).slice(-LOG_LIMIT) })
    const ended = new Promise((resolve) => {
      child.once("error", (error) => resolve(error.code === "ENOENT" ? "Git was not found. Install it from the Tools page." : error.message))
      child.once("close", (code) => resolve(code === 0 ? "" : this.reason(job.log)))
    })
    ended.then((error) => this.finish(job, target, error)).catch((error) => {
      job.error = error.message
      job.status = "failed"
    })
    return id
  }

  async finish(job, target, error) {
    if (!error && !job.cancelled) {
      job.project = this.add(await fs.promises.realpath(target))
      job.status = "done"
      return
    }
    let left = ""
    // retried: Windows can hold files of a stopped process for a moment
    await fs.promises.rm(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {
      left = ` Delete the unfinished folder yourself: ${target}`
    })
    job.error = (job.cancelled ? "Clone cancelled." : error) + left
    job.status = job.cancelled ? "cancelled" : "failed"
  }

  // The lines in which git says what went wrong
  reason(log) {
    const lines = log.split(/[\r\n]+/).map((line) => line.trim()).filter(Boolean)
    if (lines.some((line) => /could not read Username|Authentication failed/i.test(line))) {
      return "This repository does not exist or needs a login. For private GitHub repositories, log in to GitHub from the Login page first."
    }
    const told = lines.filter((line) => /^(fatal|error|ssh)\b|permission denied|host key/i.test(line))
    return (told.length ? told : lines.slice(-1)).slice(-4).join("\n") || "Git could not clone the repository."
  }

  job(id) {
    const job = this.jobs.get(id)
    if (!job) throw fail(404, "This clone is not known. Pinokio may have restarted.")
    const line = job.log.split(/[\r\n]+/).filter((item) => item.trim()).pop() || ""
    return { status: job.status, progress: line.trim(), error: job.error, project: job.project }
  }

  cancel(id) {
    const job = this.jobs.get(id)
    if (!job || job.status !== "running") return
    job.cancelled = true
    // the whole tree: git does the download in a child process
    try {
      if (job.pid) kill(job.pid, "SIGKILL", true)
    } catch (_) {
      // it ended by itself just now; finish() still removes the folder
    }
  }
}

module.exports = Projects
module.exports.parseCloneUrl = parseCloneUrl
module.exports.withoutLogin = withoutLogin
module.exports.fail = fail
module.exports.makeAppRequest = makeAppRequest
module.exports.makeAppUrl = makeAppUrl
module.exports.text = text
