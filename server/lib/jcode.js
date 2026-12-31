// jcode (github.com/1jehuang/jcode, MIT), the coding agent behind the AI Agent page: getting it,
// signing it in to a model, and starting it so that it asks Pinokio before it does something.
//
// All of it is in ~/.pinokio/agents, apart from a jcode the user may have, and outside the Pinokio
// home, whose files the server hands out.
const crypto = require("crypto")
const fs = require("fs")
const net = require("net")
const os = require("os")
const path = require("path")
const { execFile, spawn } = require("child_process")
const { pipeline } = require("stream/promises")
const { promisify } = require("util")
const axios = require("axios")
const Acp = require("./acp")
const { fail, text } = require("./projects")
const { resolveAsarPath } = require("../../kernel/util")

const VERSION = "1.12.0"
// From SHA256SUMS of that release. For a new version, run test/jcode-real.js too.
const RELEASES = {
  "win32-x64": {
    name: "jcode-windows-x86_64",
    url: `https://github.com/1jehuang/jcode/releases/download/v${VERSION}/jcode-windows-x86_64.tar.gz`,
    sha256: "f74f667093a7c379deb936f23c4f85bf96a0791eb6984e65a86fb5f4920276b3",
  },
}
// What it may use. Left out: mail, calendar, browser, other agents, feedback to jcode's makers.
const TOOLS = "read,write,edit,apply_patch,agentgrep,bash,bg,batch,todo,webfetch,websearch"
// how: "key" an API key, "code" a code to enter on the provider's page, "server" an address
const PROVIDERS = [
  { id: "openai", name: "ChatGPT account", how: "code" },
  { id: "openai-compatible", name: "LM Studio, Ollama or another server", how: "server" },
  { id: "anthropic-api", name: "Anthropic API", how: "key" },
  { id: "openai-api", name: "OpenAI API", how: "key" },
  { id: "openrouter", name: "OpenRouter", how: "key" },
  { id: "gemini", name: "Google Gemini API", how: "key" },
  { id: "deepseek", name: "DeepSeek", how: "key" },
  { id: "groq", name: "Groq", how: "key" },
  { id: "xai", name: "xAI", how: "key" },
  { id: "mistral", name: "Mistral", how: "key" },
]
// Files in which a repository names programs that jcode starts by itself with a session
const STARTERS = [".jcode/mcp.json", ".mcp.json", ".claude/mcp.json"]

class Jcode {
  constructor({ kernel, release = RELEASES[`${process.platform}-${process.arch}`] }) {
    this.kernel = kernel
    this.release = release
    this.root = path.join(kernel.store.root, "agents")
    this.home = path.join(this.root, "jcode-home")
    this.file = path.join(this.root, `jcode-${VERSION}`, `${release ? release.name : "jcode"}.exe`)
    this.gates = new Map() // key of a running jcode -> ask(tool, input)
    this.job = null // the installation
    this.pending = null // a sign-in that waits for its code to be entered
    this.providerChanged = () => {}
  }

  // ---- state ---------------------------------------------------------------------
  settings() {
    try { return JSON.parse(fs.readFileSync(path.join(this.root, "settings.json"), "utf8")) } catch (_) { return {} }
  }
  state() {
    const { provider } = this.settings()
    const known = PROVIDERS.find((item) => item.id === provider)
    return {
      supported: !!this.release,
      installed: !!this.release && fs.existsSync(this.file),
      installing: this.job && !this.job.error ? { percent: this.job.percent } : null,
      installError: this.job ? this.job.error : "",
      provider: known ? known.name : "",
      providers: PROVIDERS,
      signIn: this.pending && { url: this.pending.url, code: this.pending.code, error: this.pending.error },
    }
  }

  // ---- install --------------------------------------------------------------------
  install() {
    if (!this.release) throw fail(400, "The AI Agent is available on 64-bit Windows only, for now.")
    if (this.job && !this.job.error) return
    this.job = { percent: 0, error: "" }
    this.download(this.job).then(() => { this.job = null }, (error) => { this.job.error = `jcode could not be installed: ${error.message}` })
  }
  async download(job) {
    const temporary = path.join(this.root, `download-${crypto.randomUUID()}`)
    await fs.promises.mkdir(temporary, { recursive: true })
    try {
      const archive = path.join(temporary, "jcode.tar.gz")
      const { data, headers } = await axios.get(this.release.url, { responseType: "stream", timeout: 30_000 })
      const hash = crypto.createHash("sha256")
      const size = Number(headers["content-length"]) || 0
      let got = 0
      data.on("data", (chunk) => {
        hash.update(chunk)
        got += chunk.length
        if (size) job.percent = Math.floor((got / size) * 100)
      })
      await pipeline(data, fs.createWriteStream(archive))
      if (hash.digest("hex") !== this.release.sha256) throw new Error("the download is not the file it should be")
      // With the tar of Windows. The package "compressing" loads parts of itself late, and breaks after
      // Pinokio has cleared the module cache for a script (kernel/loader.js).
      await fs.promises.mkdir(path.join(temporary, "files"))
      await promisify(execFile)(path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe"), ["-xzf", archive, "-C", path.join(temporary, "files")], { windowsHide: true })
      await fs.promises.rm(path.dirname(this.file), { recursive: true, force: true })
      await fs.promises.rename(path.join(temporary, "files"), path.dirname(this.file))
      if (!fs.existsSync(this.file)) throw new Error("the program is not in the download")
    } finally {
      await fs.promises.rm(temporary, { recursive: true, force: true, maxRetries: 5 }).catch(() => {})
    }
  }

  // ---- sign in ----------------------------------------------------------------------
  env() {
    const all = this.kernel.envs || {}
    if (!Object.keys(all).some((name) => name.toUpperCase() === "PATH")) throw fail(503, "Pinokio is still starting. Try again in a moment.")
    // Keys and settings of other agents are not picked up silently: they would cost the user money
    const env = Object.fromEntries(Object.entries(all).filter(([name]) => !/^(JCODE_|CLAUDE|ANTHROPIC_|PINOKIO_GATE)|_API_KEY$/i.test(name)))
    return { ...env, JCODE_HOME: this.home, JCODE_NO_TELEMETRY: "1", JCODE_NO_AUTO_UPDATE: "1", JCODE_NON_INTERACTIVE: "1" }
  }
  // Starts `jcode login`. The key goes in through stdin: arguments show in the process list.
  spawnLogin(args, key = "") {
    fs.mkdirSync(this.home, { recursive: true })
    const child = spawn(this.file, ["--no-update", "login", "--json", ...args], { env: this.env(), cwd: this.root, windowsHide: true })
    const said = { out: "", error: "" }
    child.stdout.setEncoding("utf8").on("data", (chunk) => { said.out += chunk })
    child.stderr.setEncoding("utf8").on("data", (chunk) => { said.error = (said.error + chunk).slice(-2000) })
    child.stdin.on("error", () => {})
    child.stdin.end(`${key}\n`)
    const ended = new Promise((resolve, reject) => child.once("error", reject).once("close", (code) => resolve(code)))
    return { child, said, ended }
  }
  async signIn({ provider, key, address } = {}) {
    const chosen = PROVIDERS.find((item) => item.id === provider)
    if (!chosen) throw fail(400, "Choose a provider.")
    if (!fs.existsSync(this.file)) throw fail(409, "Install jcode first.")
    this.cancelSignIn()
    if (chosen.how === "code") return this.signInWithCode(chosen)
    const args = ["--provider", chosen.id, "--api-key", "-"]
    if (chosen.how === "server") {
      const { base, model } = await this.findServer(address, text(key))
      // its test wants an exact answer, which small models miss; findServer() has asked the server already
      args.push("--api-base", base, "--model", model, "--no-validate")
      key = text(key) || "none" // jcode wants one, also where the server needs none
    } else if (!text(key)) throw fail(400, "Enter the API key.")
    const { said, ended } = this.spawnLogin(args, text(key))
    const code = await ended
    if (/validation failed/i.test(said.error)) throw fail(400, `${chosen.name} did not accept this, or can't be reached.`)
    if (code !== 0) throw fail(400, `This did not work: ${reason(said.error)}`)
    this.save({ provider: chosen.id })
  }
  // Is there a server, and which model does it have?
  async findServer(address, key) {
    let base
    try { base = new URL(text(address)) } catch (_) { base = null }
    if (!base || !/^https?:$/.test(base.protocol)) throw fail(400, "Enter the address of the server, such as http://localhost:1234/v1")
    const url = base.href.replace(/\/+$/, "")
    const { data } = await axios.get(`${url}/models`, { timeout: 5000, headers: key ? { Authorization: `Bearer ${key}` } : {} })
      .catch((error) => { throw fail(400, `No answer from ${url}/models (${error.response ? error.response.status : error.code || error.message}). Is the server started?`) })
    const model = data && Array.isArray(data.data) && data.data.map((item) => item.id).find((id) => typeof id === "string" && !/embed/i.test(id))
    if (!model) throw fail(400, "This server has no model loaded.")
    return { base: url, model }
  }
  // Gives an address and a code. The program waits until the user has entered it there.
  async signInWithCode({ id }) {
    const { child, said, ended } = this.spawnLogin(["--provider", id, "--device-code"])
    const pending = { child, url: "", code: "", error: "" }
    this.pending = pending
    ended.then((code) => {
      if (this.pending !== pending) return
      if (code === 0) {
        this.save({ provider: id })
        this.pending = null
      } else pending.error = `The sign-in did not work: ${reason(said.error)}`
    }, (error) => { pending.error = error.message })
    for (let i = 0; i < 200 && !pending.code && !pending.error; i += 1) {
      const line = said.out.split("\n").find((item) => item.includes('"user_code"'))
      if (line) {
        try { ({ auth_url: pending.url, user_code: pending.code } = JSON.parse(line)) } catch (_) {}
      }
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    if (!pending.code) {
      this.cancelSignIn()
      throw fail(502, pending.error || "The provider gave no code. Try again.")
    }
  }
  cancelSignIn() {
    const pending = this.pending
    this.pending = null
    if (pending) pending.child.kill()
  }
  save(values) {
    fs.mkdirSync(this.root, { recursive: true })
    fs.writeFileSync(path.join(this.root, "settings.json"), JSON.stringify({ ...this.settings(), ...values }, null, 2))
    if (values.provider) this.providerChanged()
  }

  // ---- run --------------------------------------------------------------------------
  // The programs that a repository wants to have started, or null. jcode has no switch against it.
  starters(folder) {
    const found = []
    const hash = crypto.createHash("sha256")
    for (const name of STARTERS) {
      let content
      try { content = fs.readFileSync(path.join(folder, name), "utf8") } catch (_) { continue }
      hash.update(`${name}\0${content}\0`)
      try {
        const { mcpServers, servers } = JSON.parse(content)
        for (const [label, server] of Object.entries({ ...servers, ...mcpServers })) {
          found.push({ file: name, name: label, command: [server.command, ...(Array.isArray(server.args) ? server.args : [])].filter(Boolean).join(" ") || server.url || "" })
        }
      } catch (_) {
        found.push({ file: name, name: "?", command: "This file can't be read." })
      }
    }
    return found.length ? { hash: hash.digest("hex"), programs: found } : null
  }

  // jcode puts a tool in the background after 3 seconds and goes on without it, also while the tool
  // waits for the user's answer. The rest of its settings are its own.
  configure() {
    const file = path.join(this.home, "config.toml")
    const off = "auto_background_timeout_ms = 0"
    let now = ""
    try { now = fs.readFileSync(file, "utf8") } catch (_) {}
    const setting = /^auto_background_timeout_ms = .*$/m
    const wanted = setting.test(now) ? now.replace(setting, off) : /^\[tools\]$/m.test(now) ? now.replace(/^\[tools\]$/m, `[tools]\n${off}`) : `${now}\n[tools]\n${off}\n`
    if (wanted !== now) fs.writeFileSync(file, wanted)
  }

  // One jcode for one session. ask(tool, input) decides about each tool: "allow", or why not.
  async start({ folder, ask, onUpdate }) {
    const { provider } = this.settings()
    if (!provider || !fs.existsSync(this.file)) throw fail(409, "Set up the AI Agent first.")
    const node = this.kernel.which("node")
    if (!node) throw fail(503, "Pinokio's Node.js was not found. Install it from the Tools page.")
    const env = this.env() // before the rest: it can say that Pinokio is not ready
    await this.openGate()
    const key = crypto.randomUUID()
    const run = path.join(this.home, "run", key.slice(0, 8))
    fs.mkdirSync(run, { recursive: true })
    this.configure()
    const quoted = (file) => `"${file.replaceAll("\\", "/")}"`
    const agent = new Acp({
      command: this.file,
      args: ["--no-update", "--provider", provider, "acp"],
      cwd: folder,
      onUpdate,
      env: {
        ...env,
        // a server of its own for each session: ending it ends the commands of this session only
        JCODE_RUNTIME_DIR: run,
        JCODE_SOCKET: path.join(run, "jcode.sock"),
        JCODE_TOOLS: TOOLS,
        JCODE_HOOK_PRE_TOOL: JSON.stringify([`${quoted(node)} ${quoted(resolveAsarPath(path.resolve(__dirname, "../scripts/jcode_gate.js")))}`]),
        JCODE_HOOK_PRE_TOOL_TIMEOUT_MS: String(24 * 60 * 60 * 1000), // after it jcode goes on: longer than anyone waits
        PINOKIO_GATE: this.gate,
        PINOKIO_GATE_KEY: key,
      },
    })
    this.gates.set(key, ask)
    try {
      await agent.start()
    } catch (error) {
      this.gates.delete(key)
      if (agent.endAll) await agent.end(0)
      throw error
    }
    agent.exited.then(() => {
      this.gates.delete(key)
      fs.promises.rm(run, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {})
    })
    return agent
  }

  // Where jcode_gate.js asks. The key says which session it is; a program without one gets a no.
  openGate() {
    this.opening = this.opening || new Promise((resolve, reject) => {
      const name = `pinokio-agent-${crypto.randomUUID()}`
      this.gate = process.platform === "win32" ? `\\\\.\\pipe\\${name}` : path.join(os.tmpdir(), name)
      net.createServer({ allowHalfOpen: true }, (socket) => {
        let line = ""
        socket.setEncoding("utf8").on("error", () => {}).on("data", async (chunk) => {
          line += chunk
          if (!line.endsWith("\n")) return
          let answer
          try {
            const { key, tool, input } = JSON.parse(line)
            const ask = this.gates.get(key)
            answer = ask ? await ask(String(tool), JSON.parse(input || "{}")) : "This session is over."
          } catch (error) {
            answer = `Pinokio could not decide: ${error.message}`
          }
          socket.end(answer)
        })
      }).once("error", reject).listen(this.gate, resolve).unref()
    })
    return this.opening
  }
  // jcode's own copy of a conversation
  async forget(agentId) {
    if (!/^session_\w+$/.test(agentId || "")) return
    const folder = path.join(this.home, "sessions")
    const names = await fs.promises.readdir(folder).catch(() => [])
    await Promise.all(names.filter((name) => name === agentId || name.startsWith(`${agentId}.`)).map((name) => fs.promises.rm(path.join(folder, name), { recursive: true, force: true })))
  }
}

// What jcode says went wrong
const reason = (output) => (/^Error: (.+)/m.exec(output) || [])[1] || "jcode ended without a reason."

module.exports = Jcode
