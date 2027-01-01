// Stops the terminals that nobody uses: no output for 30 minutes (the setting "idle_minutes" of the store; 0 is off)
// and nothing in them but the empty prompt, or a coding agent (Claude, Codex, Gemini). A coding agent that waits
// for input has no output either, and what it started (its MCP servers, its tools) goes with it. A server or a
// build that is not below an agent is a program, so it keeps its terminal.
//
//   idleTerminals(shells, sampler, now, limit) -> the shells to stop
//   idleMinutes(kernel)                        -> the minutes without output after which they stop
//   stopIdleTerminals(kernel, sampler)         -> the timer that stops them; clearInterval it
//
// shortcut: an agent is known by the name of its process; Gemini runs as node, so it is not known yet.
// The restart gate in .claude/update-app/update-app.ps1 (Get-Busy) sees these terminals as programs until they stop.
const { getDescendantPids } = require("../../kernel/resource_usage/process_tree")

const LIMIT = 30 * 60_000
const EVERY = 60_000 // the sampler is asked only when a terminal is quiet for the whole time
// Shells that run in a shell, and the console hosts that Windows puts below it
const EMPTY = /^(cmd|powershell|pwsh|bash|sh|zsh|fish|conhost|openconsole)(\.exe)?$/i
const AGENT = /^(claude|codex|gemini)(\.exe)?$/i
const MINUTES = 30
// The terminals of a person: with a terminal_id, or as the pages and Telegram start them (shell/terminals-<agent>-<session>, shell/workspace-<project>-terminal)
const PERSONAL = /^shell\/(terminals-|workspace-[^?]*-terminal)/

// The ids of the programs on the console of a terminal, or null when they can't be told. Windows only, [] elsewhere.
// Git's bash runs a script, such as npm or npx, in a way that loses its parent, so the tree of processes does not
// show what runs below it. node-pty has this list to end a terminal; it is not a public function of it.
async function onConsole({ ptyProcess: { _agent: agent } }) {
  if (!agent || !agent._getConsoleProcessList) return []
  const pids = await agent._getConsoleProcessList()
  return pids.length > 1 ? pids : null // its helper is on the list too; the shell alone is its answer when it failed
}

async function idleTerminals(shells, sampler, now = Date.now(), limit = LIMIT) {
  // only a terminal of a person, not a shell that a script of an app runs (kernel/shell.js)
  const idle = (shells || []).filter((shell) => shell && !shell.done && (shell.terminal_id || PERSONAL.test(String(shell.id))) && shell.ptyProcess && shell.ptyProcess.pid
    && now - (shell.lastDataAt || shell.start_time || now) > limit)
  if (!idle.length) return []
  const snapshot = await sampler.getSnapshot()
  if (!snapshot || !snapshot.available) return [] // cannot tell what runs, so keep it
  const stop = await Promise.all(idle.map(async (shell) => {
    const pid = shell.ptyProcess.pid
    const below = (pids) => [...getDescendantPids(snapshot, pids)].filter((id) => id !== pid)
      .map((id) => String((snapshot.processes.get(id) || {}).name || "").split(/[\\/]/).pop())
    const names = below([pid])
    if (names.some((name) => AGENT.test(name))) return true
    if (!names.every((name) => EMPTY.test(name))) return false
    // looks empty: asked only now, as it starts a process
    const pids = await onConsole(shell)
    if (!pids) return false
    const more = below(pids.filter((id) => snapshot.processes.has(id))) // not the helper of node-pty
    return more.some((name) => AGENT.test(name)) || more.every((name) => EMPTY.test(name))
  }))
  return idle.filter((shell, index) => stop[index])
}

function idleMinutes(kernel) {
  const value = kernel.store && kernel.store.get("idle_minutes")
  return Number.isFinite(value) && value >= 0 ? value : MINUTES
}

function stopIdleTerminals(kernel, sampler, every = setInterval) {
  const timer = every(async () => {
    try {
      const minutes = idleMinutes(kernel)
      if (!minutes) return
      for (const shell of await idleTerminals(kernel.shell && kernel.shell.shells, sampler, Date.now(), minutes * 60_000)) shell.kill("", true)
    } catch (e) {
      console.log("idle terminals", e)
    }
  }, EVERY)
  if (timer && timer.unref) timer.unref()
  return timer
}

module.exports = { idleTerminals, idleMinutes, stopIdleTerminals }
