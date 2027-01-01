// A coding agent that somebody started by hand in a plain terminal has no name in Pinokio: the
// terminal is only "cmd". Claude Code writes ~/.claude/sessions/<pid>.json (sessionId, name) for each
// session that runs, so a session whose process is below the process of a terminal is its session.
//
//   agentSessions(shells, sampler) -> Map: shell id -> { uri: "claude:<sessionId>", name, idle, done, since }
//
// idle is what Claude Code itself writes as status in that file: "idle" while it waits for the next prompt, "waiting"
// while a dialog is open (a question, a permission), "busy" while it works. Both of the first two wait for a person.
// done is only the first: its turn has ended and it asks nothing.
// since is when that status began. It does not depend on the output of the terminal.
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
    if (mine) found.set(shell.id, { uri: `claude:${mine.sessionId}`, name: String(mine.name || "").trim() || "Claude", idle: ["idle", "waiting"].includes(mine.status), done: mine.status === "idle", since: mine.statusUpdatedAt || mine.updatedAt || 0 })
  }
  return found
}

const TAIL = 1024 * 1024 // a transcript grows to many MB; the end of it holds the last answer

// What Claude Code answered at the end of its last turn, from its transcript ~/.claude/projects/<folder>/<sessionId>.jsonl:
// the text after its last tool result or prompt. Gives { id, text }, or null when there is none (it works, or waits for a reply).
//
// shortcut: the folder is found by looking in each folder of ~/.claude/projects for the file; keep a map if there are many.
async function lastAnswer(uri, root = path.join(os.homedir(), ".claude", "projects")) {
  const [, session] = /^claude:([\w-]+)$/.exec(String(uri)) || []
  if (!session) return null
  let file = null
  for (const dir of await fs.promises.readdir(root).catch(() => [])) {
    const candidate = path.join(root, dir, `${session}.jsonl`)
    if (await fs.promises.access(candidate).then(() => true, () => false)) file = candidate
  }
  if (!file) return null
  const handle = await fs.promises.open(file, "r")
  let lines
  try {
    const { size } = await handle.stat()
    const length = Math.min(size, TAIL)
    const buffer = Buffer.alloc(length)
    await handle.read(buffer, 0, length, size - length)
    lines = buffer.toString("utf8").split("\n").slice(size > TAIL ? 1 : 0) // the first line can be cut
  } finally {
    await handle.close()
  }
  let id = ""
  let texts = []
  for (const line of lines) {
    let entry
    try { entry = JSON.parse(line) } catch (_) { continue }
    if (!entry || entry.isSidechain) continue // a sub-agent has its own turns
    if (entry.type === "user") texts = []
    else if (entry.type === "assistant" && entry.message && Array.isArray(entry.message.content)) {
      for (const block of entry.message.content) {
        if (block && block.type === "text" && block.text && block.text.trim()) {
          texts.push(block.text.trim())
          id = entry.uuid || String(texts.length)
        }
      }
    }
  }
  return texts.length ? { id, text: texts.join("\n\n") } : null
}

module.exports = { agentSessions, lastAnswer }
