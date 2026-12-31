// Stops the terminals that nobody uses: no output for 30 minutes and no program in them, only the empty prompt.
// A coding agent that waits for input, a server or a build is a program, so it keeps its terminal.
// This is the rule of the restart gate in .claude/update-app/update-app.ps1 (Get-Busy).
//
//   idleTerminals(shells, sampler, now, limit) -> the shells to stop
//   stopIdleTerminals(kernel, sampler)         -> the timer that stops them; clearInterval it
const { getDescendantPids } = require("../../kernel/resource_usage/process_tree")

const LIMIT = 30 * 60_000
const EVERY = 5 * 60_000
// Shells that run in a shell, and the console hosts that Windows puts below it
const EMPTY = /^(cmd|powershell|pwsh|bash|sh|zsh|fish|conhost|openconsole)(\.exe)?$/i

async function idleTerminals(shells, sampler, now = Date.now(), limit = LIMIT) {
  // terminal_id: only a terminal of a person, not a shell that a script of an app runs (kernel/shell.js)
  const idle = (shells || []).filter((shell) => shell && !shell.done && shell.terminal_id && shell.ptyProcess && shell.ptyProcess.pid
    && now - (shell.lastDataAt || shell.start_time || now) > limit)
  if (!idle.length) return []
  const snapshot = await sampler.getSnapshot()
  if (!snapshot || !snapshot.available) return [] // cannot tell what runs, so keep it
  return idle.filter((shell) => {
    const pid = shell.ptyProcess.pid
    for (const below of getDescendantPids(snapshot, [pid])) {
      const entry = snapshot.processes.get(below)
      if (below !== pid && !EMPTY.test(String((entry && entry.name) || "").split(/[\\/]/).pop())) return false
    }
    return true
  })
}

function stopIdleTerminals(kernel, sampler, every = setInterval) {
  const timer = every(async () => {
    try {
      for (const shell of await idleTerminals(kernel.shell && kernel.shell.shells, sampler)) shell.kill("", true)
    } catch (e) {
      console.log("idle terminals", e)
    }
  }, EVERY)
  if (timer && timer.unref) timer.unref()
  return timer
}

module.exports = { idleTerminals, stopIdleTerminals }
