// The Markdown of a coding agent as the html of a rich message of Telegram (sendRichMessage, Bot API 10.1): headings,
// lists, tables and code, where a normal message has room for 4096 characters and only bold, code and the like.
// https://core.telegram.org/bots/api#rich-message-formatting-options
//
// Nothing an agent writes is trusted: no HTML of its own, as Telegram would make a button of <tg-button>, and a press on
// it is a command to this bot. Links only to the web, and no pictures, which Telegram would fetch.
const escape = require("escape-html")
const marked = require("marked")

// What Telegram takes is 32,768 characters and 500 blocks; the rest is for what stands around the answer
const CHARACTERS = 32_000
const BLOCKS = 480

const renderer = new marked.Renderer()
renderer.html = (html) => escape(html)
renderer.link = (href, title, label) => (/^https?:\/\//i.test(href || "") ? `<a href="${escape(href)}">${label}</a>` : label)
renderer.image = (href, title, label) => escape(label || "")
renderer.checkbox = (checked) => `<input type="checkbox"${checked ? " checked" : ""}>`
renderer.table = (header, body) => `<table bordered>${header}${body}</table>`
const toHtml = (text) => marked.parse(text, { renderer, mangle: false, headerIds: false, breaks: true })

function fits(html) {
  const characters = html.replace(/<[^>]+>/g, "").replace(/&[#\w]+;/g, "x").length
  const blocks = (html.match(/<(p|h\d|ul|ol|li|table|tr|pre|blockquote|hr)\b/g) || []).length + (html.match(/<li\b/g) || []).length // an item and its text
  return characters <= CHARACTERS && blocks <= BLOCKS
}

// { html, whole }: as much of the text as a message can hold, and whether that is all of it
function richText(text) {
  const all = toHtml(text)
  if (fits(all)) return { html: all, whole: true }
  let [low, high] = [0, text.length]
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2)
    if (fits(toHtml(text.slice(0, middle)))) low = middle
    else high = middle
  }
  return { html: toHtml(`${text.slice(0, low).replace(/\s+\S*$/, "")} …`), whole: false }
}

module.exports = richText
