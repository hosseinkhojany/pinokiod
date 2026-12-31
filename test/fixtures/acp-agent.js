// Plays jcode for test/agents.test.js. A message is JSON that says what to do:
//   { say: [...] }, { write: name }, { sleep: ms }, { child: file } starts a process and writes its pid
// Before a write it runs the real gate, as jcode does, with what jcode gives it.
const { spawn, spawnSync } = require("child_process")
const fs = require("fs")
const path = require("path")

const gate = path.resolve(__dirname, "../../server/scripts/jcode_gate.js")
const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`)
const update = (value) => send({ method: "session/update", params: { sessionId: "session_test", update: value } })
let folder = ""
let cancel = () => {}
const allowed = (tool, input) => new Promise((resolve) => {
  const child = spawn(process.execPath, [gate], { env: { ...process.env, JCODE_HOOK_TOOL_NAME: tool }, stdio: ["pipe", "ignore", "ignore"] })
  child.once("exit", (code) => resolve(code !== 2)) // jcode: everything but 2 is a yes
  child.stdin.end(JSON.stringify(input))
})
const methods = {
  initialize: () => ({ protocolVersion: Number(process.env.FAKE_VERSION || 1), agentCapabilities: {} }),
  "session/new": ({ cwd }) => { folder = cwd; return { sessionId: "session_test", configOptions: [{ type: "select", id: "model", name: "Model", category: "model", currentValue: "a", options: [{ value: "a", name: "A" }, { value: "b", name: "B" }] }] } },
  "session/resume": ({ cwd }) => { folder = cwd; return {} },
  async "session/prompt"({ prompt }) {
    fs.writeFileSync(path.join(folder, "prompt.json"), JSON.stringify(prompt))
    const { say = [], write, sleep, child } = JSON.parse(prompt[0].text.split("\n")[0])
    for (const text of say) update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } })
    if (child) {
      const { pid } = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" })
      fs.writeFileSync(path.join(folder, child), String(pid))
    }
    if (write) {
      const tool = { toolCallId: "t1", title: "Writing file", kind: "edit", rawInput: { file_path: write, content: "new\n" } }
      update({ sessionUpdate: "tool_call", ...tool, status: "in_progress" })
      const yes = await allowed("write", tool.rawInput)
      if (yes) fs.writeFileSync(path.join(folder, write), "new\n")
      update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: yes ? "completed" : "failed", content: [{ type: "content", content: { type: "text", text: "File diff:\n```diff\n--- /dev/null\n+++ b/x\n@@ -0,0 +1 @@\n+new\n```\n" } }] })
    }
    let stopped = false
    if (sleep) await new Promise((resolve) => { setTimeout(resolve, sleep); cancel = () => { stopped = true; resolve() } })
    return { stopReason: stopped ? "cancelled" : "end_turn" }
  },
}
let rest = ""
process.stdin.setEncoding("utf8").on("data", (text) => {
  const lines = (rest + text).split("\n")
  rest = lines.pop()
  for (const line of lines) {
    const { id, method, params } = JSON.parse(line)
    if (method === "session/cancel") cancel()
    if (id !== undefined) Promise.resolve().then(() => methods[method](params)).then((result) => send({ id, result }), (error) => send({ id, error: { code: -32000, message: error.message } }))
  }
}).on("end", () => process.exit(0))
