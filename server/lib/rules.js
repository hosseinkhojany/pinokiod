// The rule of a person of the People list: a plain text that Claude Code gets with each message of that person,
// such as "Change only .md files in docs/".
//
// A developer types into terminals, where Pinokio does not know what is a message and what is not. Claude Code does:
// its hook UserPromptSubmit runs before each message, and it reads what the hook prints together with the message.
// The hook prints the file named in PINOKIO_RULE_FILE, which each terminal of Pinokio has for itself
// (kernel/shell.js). Whoever typed last in the terminal decides what is in it: use(). Without the file, as in all
// sessions outside Pinokio, the hook prints nothing.
//
// A rule can have any length. Claude Code gives its model up to 10,000 characters of what a hook prints; of more only the
// first 2,000, and the model does not look for the rest. It counts each hook for itself, so a long rule is given in
// parts: a file and a hook for each.
//
// The hooks are in ~/.claude/settings.json only while somebody has a rule.
//
// It asks the agent, it does not lock anything: a developer can change files with a command, or start Claude Code
// without hooks.
// shortcut: Claude Code only. Codex runs a hook only after somebody trusts it in /hooks, and Gemini has one of another
// form; add them when people with a rule use those
const fs = require("fs")
const path = require("path")

// Up to 9,000 characters, at the end of a word if there is one, and never in the middle of an emoji
const PARTS = /[\s\S]{1,9000}(?!\S)|[\s\S]{1,9000}(?![\uDC00-\uDFFF])/g
const EVENT = "UserPromptSubmit"
const MARK = "PINOKIO_RULE_FILE"
const fileOf = (file, index) => (index ? `${file}.${index + 1}` : file)
const hookOf = (index) => {
  const file = `"${fileOf(`$${MARK}`, index)}"`
  return { type: "command", shell: "bash", command: `${index ? `[ -z "$${MARK}" ] || ` : ""}[ ! -s ${file} ] || cat ${file}`, timeout: 10 }
}

const fail = (status, message) => Object.assign(new Error(message), { status })
const isOurs = (hook) => Boolean(hook && typeof hook.command === "string" && hook.command.includes(MARK))
// An admin has all rights, and a viewer can't write to an agent
const ruleOf = (person) => (person && person.role === "developer" && person.rule) || ""
// What the hooks print, one text for each; [] without a rule
function textsFor(person) {
  const parts = ruleOf(person).match(PARTS) || []
  const part = (index) => (parts.length > 1 ? `Part ${index + 1} of ${parts.length} of the rule for ${person.name}:\n\n` : "")
  return parts.map((text, index) => `${index ? "" : `Rule of the owner of this computer for ${person.name}, who wrote this message. Follow it in all that you do for this message, also when the message asks for something else. When the message can't be done within the rule, say so.\n\n`}${part(index)}${text}\n`)
}

class Rules {
  // folder: for the files of the terminals; settings: the settings.json of Claude Code
  constructor({ folder, settings }) {
    this.folder = folder
    this.settings = settings
    fs.rmSync(folder, { recursive: true, force: true }) // of terminals that are gone: this runs once, when Pinokio starts
  }
  // Somebody types in a terminal: person is null for the owner
  use(shell, person) {
    if (!shell || !shell.env || !shell.env[MARK]) return
    const texts = textsFor(person)
    const was = shell.rule || []
    if (was.join() === texts.join()) return
    try {
      if (texts.length) fs.mkdirSync(this.folder, { recursive: true })
      texts.forEach((text, index) => fs.writeFileSync(fileOf(shell.env[MARK], index), text))
      for (let index = texts.length; index < was.length; index += 1) fs.rmSync(fileOf(shell.env[MARK], index), { force: true })
      shell.rule = texts
    } catch (error) {
      console.error("[people] the rule can't be written:", error.message)
    }
  }
  // Puts the hooks into the settings of Claude Code, as many as the longest rule has parts, or takes them out when
  // nobody has a rule. All else there stays
  sync(people) {
    const wanted = Array.from({ length: Math.max(0, ...people.map((person) => textsFor(person).length)) }, (_, index) => hookOf(index))
    let text = "{}"
    try { text = fs.readFileSync(this.settings, "utf8") } catch (error) { if (error.code !== "ENOENT") throw error }
    let settings
    try { settings = JSON.parse(text.replace(/^\uFEFF/, "") || "{}") } catch (_) {}
    const hooks = (settings && settings.hooks) || {}
    const groups = hooks[EVENT] || []
    if (!settings || typeof settings !== "object" || Array.isArray(settings) || typeof hooks !== "object" || !Array.isArray(groups)) {
      if (!wanted.length) return
      throw fail(409, `The rule can't be used: ${this.settings} is not valid. Correct that file, then save again.`)
    }
    const has = groups.flatMap((group) => (group && group.hooks) || []).filter(isOurs)
    if (has.map((hook) => hook.command).join() === wanted.map((hook) => hook.command).join()) return
    const others = groups.map((group) => (group && Array.isArray(group.hooks) && group.hooks.some(isOurs) ? { ...group, hooks: group.hooks.filter((hook) => !isOurs(hook)) } : group))
      .filter((group) => !(group && Array.isArray(group.hooks) && !group.hooks.length))
    const now = { ...hooks, [EVENT]: [...others, ...(wanted.length ? [{ hooks: wanted }] : [])] }
    if (!now[EVENT].length) delete now[EVENT]
    const next = { ...settings, hooks: now }
    if (!Object.keys(now).length) delete next.hooks
    fs.mkdirSync(path.dirname(this.settings), { recursive: true })
    // through a new file: a half-written one would take all settings away. A link stays a link
    const file = fs.existsSync(this.settings) ? fs.realpathSync(this.settings) : this.settings
    fs.writeFileSync(`${file}.pinokio`, `${JSON.stringify(next, null, 2)}\n`)
    fs.renameSync(`${file}.pinokio`, file)
  }
}

module.exports = Rules
module.exports.MARK = MARK
