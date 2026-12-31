// A coding agent that somebody started by hand in a plain terminal has no name in Pinokio: the
// terminal is only "cmd". Claude Code writes ~/.claude/sessions/<pid>.json (sessionId, name) for each
// session that runs, so a session whose process is below the process of a terminal is its session.
//
//   agentSessions(shells, sampler) -> Map: shell id -> { uri: "claude:<sessionId>", name }
//
// shortcut: Claude Code only (Codex and Gemini write no such file), and ~/.claude only, not
// CLAUDE_CONFIG_DIR; upgrade when a terminal of another agent needs a name too.
const fs = require("fs")
const os = require("os")
const path = require("path")
const { getDescendantPids } = require("../../kernel/resource_usage/process_tree")

async function readSessions(dir) {
  let files
  try {
    files = await fs.promises.readdir(dir)
  } catch (_) {
    return []
  }
  const read = await Promise.all(files.filter((file) => /^\d+\.json$/.test(file)).map(async (file) => {
    try {
      const session = JSON.parse(await fs.promises.readFile(path.join(dir, file), "utf8"))
      return session && Number.isInteger(session.pid) && typeof session.sessionId === "string" ? session : null
    } catch (_) {
      return null
    }
  }))
  return read.filter(Boolean)
}

async function agentSessions(shells, sampler, dir = path.join(os.homedir(), ".claude", "sessions")) {
  const found = new Map()
  const live = (shells || []).filter((shell) => shell && !shell.done && shell.ptyProcess && shell.ptyProcess.pid)
  const sessions = live.length ? await readSessions(dir) : []
  if (!sessions.length) return found
  const snapshot = await sampler.getSnapshot()
  if (!snapshot || !snapshot.available) return found
  for (const shell of live) {
    const below = getDescendantPids(snapshot, [shell.ptyProcess.pid])
    // the newest, when a session runs inside a session
    const mine = sessions.filter((session) => below.has(session.pid)).sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))[0]
    if (mine) found.set(shell.id, { uri: `claude:${mine.sessionId}`, name: String(mine.name || "").trim() || "Claude" })
  }
  return found
}

module.exports = { agentSessions }
