// One coding agent that speaks ACP (Agent Client Protocol, agentclientprotocol.com): JSON-RPC over its
// stdin and stdout, one message a line. Nothing here knows which agent it is.
//
// It runs in a job of its own (process_job.js): end() ends everything it started, and so does a crash
// of the agent or of Pinokio.
const { spawn } = require("child_process")
const own = require("./process_job")

const LOG_LIMIT = 4000

class Acp {
  // onUpdate(update) gets the session/update messages in order
  constructor({ command, args, env, cwd, onUpdate = () => {} }) {
    Object.assign(this, { command, args, env, cwd, onUpdate })
    this.waiting = new Map() // id of a request -> { resolve, reject }
    this.count = 0
    this.log = ""
  }

  async start() {
    // no shell: paths can hold anything
    this.process = spawn(this.command, this.args, { env: this.env, cwd: this.cwd, stdio: ["pipe", "pipe", "pipe"], windowsHide: true })
    let endAll = () => {}
    this.exited = new Promise((resolve) => {
      const over = (error) => {
        endAll()
        this.gone = error
        for (const { reject } of this.waiting.values()) reject(error)
        this.waiting.clear()
        resolve()
      }
      this.process.once("error", (error) => over(error))
      this.process.once("exit", (code) => over(new Error(`The agent ended${code ? ` with code ${code}` : ""}.${this.log ? ` ${this.log.trim().split("\n").pop()}` : ""}`)))
    })
    this.process.stdin.on("error", () => {}) // told by "exit"
    this.process.stderr.setEncoding("utf8").on("data", (text) => { this.log = (this.log + text).slice(-LOG_LIMIT) })
    let rest = ""
    this.process.stdout.setEncoding("utf8").on("data", (text) => {
      const lines = (rest + text).split("\n")
      rest = lines.pop()
      for (const line of lines) if (line.trim()) this.hear(line)
    })
    if (this.process.pid) {
      try {
        endAll = own(this.process.pid)
      } catch (error) {
        this.process.kill("SIGKILL")
        throw new Error(`The agent was not started, because it could not be made sure that it can be stopped: ${error.message}`)
      }
    }
    this.endAll = () => endAll()
    this.info = await this.request("initialize", { protocolVersion: 1, clientInfo: { name: "pinokio", version: "1" }, clientCapabilities: {} }, 30_000)
    if (this.info.protocolVersion !== 1) throw new Error(`The agent speaks another version of the protocol (${this.info.protocolVersion}).`)
    return this
  }

  hear(line) {
    let message
    try { message = JSON.parse(line) } catch (_) { return } // not for us
    if (message.method === "session/update") return this.onUpdate(message.params.update)
    if (message.method) {
      // Files, terminals and questions are not offered. An agent that asks anyway gets a no.
      if (message.id !== undefined) this.write({ id: message.id, error: { code: -32601, message: "not supported" } })
      return
    }
    const request = this.waiting.get(message.id)
    if (!request) return
    this.waiting.delete(message.id)
    if (message.error) request.reject(new Error(message.error.message || "The agent answered with an error."))
    else request.resolve(message.result || {})
  }
  write(message) {
    this.process.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`)
  }
  // timeoutMs 0: for as long as it takes, such as a turn
  request(method, params, timeoutMs = 60_000) {
    if (this.gone) return Promise.reject(this.gone)
    const id = (this.count += 1)
    return new Promise((resolve, reject) => {
      const timer = timeoutMs && setTimeout(() => {
        this.waiting.delete(id)
        reject(new Error("The agent does not answer."))
      }, timeoutMs)
      const done = (action) => (value) => { clearTimeout(timer); action(value) }
      this.waiting.set(id, { resolve: done(resolve), reject: done(reject) })
      this.write({ id, method, params })
    })
  }
  notify(method, params) {
    if (!this.gone) this.write({ method, params })
  }

  // Asks it to end, so that it can save, then ends it with all it started
  async end(graceMs = 1500) {
    if (this.gone) return
    this.process.stdin.end()
    await Promise.race([this.exited, new Promise((resolve) => setTimeout(resolve, graceMs))])
    if (this.endAll) this.endAll()
    this.process.kill("SIGKILL")
    await this.exited
  }
}

module.exports = Acp
