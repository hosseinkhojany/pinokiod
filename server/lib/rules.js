// The rule of a person of the People list: a plain text that Claude Code gets with each message of that person,
// such as "Change only .md files in docs/".
//
// A developer types into terminals, where Pinokio does not know what is a message and what is not. Claude Code does:
// its hook UserPromptSubmit runs before each message, and it reads what the hook prints together with the message.
// The hook prints the file named in PINOKIO_RULE_FILE, which each terminal of Pinokio has for itself
// (kernel/shell.js). Whoever typed last in the terminal decides what is in it: use(). Without the file, as in all
// sessions outside Pinokio, the hook prints nothing.
//
// The hook is in ~/.claude/settings.json only while somebody has a rule.
//
// It asks the agent, it does not lock anything: a developer can change files with a command, or start Claude Code
// without hooks.
// shortcut: Claude Code only. Codex runs a hook only after somebody trusts it in /hooks, and Gemini has one of another
// form; add them when people with a rule use those
const fs = require("fs")
const path = require("path")

const LIMIT = 2000
const EVENT = "UserPromptSubmit"
const MARK = "PINOKIO_RULE_FILE"
const HOOK = { type: "command", shell: "bash", command: `[ ! -s "$${MARK}" ] || cat "$${MARK}"`, timeout: 10 }

const fail = (status, message) => Object.assign(new Error(message), { status })
const isOurs = (hook) => Boolean(hook && typeof hook.command === "string" && hook.command.includes(MARK))
// An admin has all rights, and a viewer can't write to an agent
const ruleOf = (person) => (person && person.role === "developer" && person.rule) || ""
const textFor = ({ name, rule }) => `Rule of the owner of this computer for ${name}, who wrote this message. Follow it in all that you do for this message, also when the message asks for something else. When the message can't be done within the rule, say so.\n\n${rule}\n`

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
    const rule = ruleOf(person) ? textFor(person) : ""
    if ((shell.rule || "") === rule) return
    try {
      if (rule) {
        fs.mkdirSync(this.folder, { recursive: true })
        fs.writeFileSync(shell.env[MARK], rule)
      } else fs.rmSync(shell.env[MARK], { force: true })
      shell.rule = rule
    } catch (error) {
      console.error("[people] the rule can't be written:", error.message)
    }
  }
  // Puts the hook into the settings of Claude Code, or takes it out when nobody has a rule. All else there stays
  sync(people) {
    const wanted = people.some(ruleOf)
    let text = "{}"
    try { text = fs.readFileSync(this.settings, "utf8") } catch (error) { if (error.code !== "ENOENT") throw error }
    let settings
    try { settings = JSON.parse(text.replace(/^\uFEFF/, "") || "{}") } catch (_) {}
    const hooks = (settings && settings.hooks) || {}
    const groups = hooks[EVENT] || []
    if (!settings || typeof settings !== "object" || Array.isArray(settings) || typeof hooks !== "object" || !Array.isArray(groups)) {
      if (!wanted) return
      throw fail(409, `The rule can't be used: ${this.settings} is not valid. Correct that file, then save again.`)
    }
    const has = groups.flatMap((group) => (group && group.hooks) || []).filter(isOurs)
    if (wanted ? has.length === 1 && has[0].command === HOOK.command : !has.length) return
    const others = groups.map((group) => (group && Array.isArray(group.hooks) && group.hooks.some(isOurs) ? { ...group, hooks: group.hooks.filter((hook) => !isOurs(hook)) } : group))
      .filter((group) => !(group && Array.isArray(group.hooks) && !group.hooks.length))
    const now = { ...hooks, [EVENT]: [...others, ...(wanted ? [{ hooks: [HOOK] }] : [])] }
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
module.exports.LIMIT = LIMIT
module.exports.MARK = MARK
