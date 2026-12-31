// jcode runs this before each tool (its pre_tool hook) and waits for it. Exit code 0: go on. 2: refused.
// It asks Pinokio (server/lib/jcode.js) over a local pipe. jcode takes every other end of this program
// as a yes, so everything that goes wrong here has to end with 2.
const net = require("net")

const refuse = (why) => {
  process.stderr.write(why)
  process.exit(2)
}
const failed = (error) => refuse(`Pinokio could not be asked: ${error.message}`)
process.on("uncaughtException", failed)

let input = ""
process.stdin.setEncoding("utf8").on("data", (chunk) => { input += chunk }).on("end", () => {
  let answer = ""
  const socket = net.connect(process.env.PINOKIO_GATE, () => {
    socket.write(`${JSON.stringify({ key: process.env.PINOKIO_GATE_KEY, tool: process.env.JCODE_HOOK_TOOL_NAME, input })}\n`)
  })
  socket.setEncoding("utf8").on("error", failed).on("data", (chunk) => { answer += chunk }).on("end", () => {
    if (answer === "allow") process.exit(0)
    refuse(answer || "Pinokio did not answer.")
  })
})
