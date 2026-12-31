# Guide for agents

This is the server of Pinokio and all of its pages. The desktop app around it is in `../pinokio`, normally in the same parent folder. Read `../pinokio/AGENTS.md`: it says what is where. `../pinokio/docs/developer-platform.md` describes projects, workspaces, people, terminals and the AI Agent.

## Interface rules

They hold for every page, menu and window. The owner asked for them; check them in a browser before you commit.

1. **Titles are bold and bigger than the text below them.** Page title, then section title, then the title of a list, each a step smaller. Never a small grey label as a title.
2. **The items of a list have a divider between them.**
3. **Content that scrolls by itself inside a page that scrolls is closed at first**, and opens with a click (`<details>`). This holds for a file manager, a log, an editor or a long table. A list grows with "Show more" and does not scroll by itself. Menus and dialogs may scroll: they are opened with a click already.
4. **Everything that asks the backend shows its state.** This holds for a button, a list, a menu and a page inside a page:
   - *at work:* a turning icon at the place of the click, at once. A button cannot be pressed a second time: `PinokioBusy(button, action)` in `server/public/busy.js` does both.
   - *done:* the result is on the page. If it is somewhere else, such as a folder that opens on another computer, a line says so.
   - *failed:* the reason, where the user sees it, and a way to try again. The button works again, and nothing the user typed is lost.
   - *nothing there:* a line that says so, not an empty place. "Loading…" and "nothing there" never look the same.

   Try each state: slow the server down and let the call fail.
5. **Every action looks like a button**: a border all round, round corners, and a different background under the mouse, as `task-button` in `server/public/task-launcher.css`. This holds for "Show more", "Try again", "Load more" and every other control that does something. It never looks like plain text or like a row of the list above it. A link that only goes to another page may look like a link.
6. **Use the styles that are there** before you write new ones: `task-section-title`, `task-list` and `task-list-item` in `server/public/task-launcher.css`. New styles must look the same as these.
7. **Look at the result** as a user, in a wide window and at the width of a phone (375 px): long names, no items, many items.

## Git

- Work on `develop`, in both repositories. Do not create a branch, also not for a large change.
- Commit every finished change to `develop` and push it: `git push origin develop`.
- Do not leave finished work uncommitted. Nobody sees it: the app is built from commits only.
- Look at `git status` before you start. Another session can have changes here. Do not overwrite them.
- Do not push to `main`.

A commit on `develop` is a release: it is built and started on the computer that runs Pinokio for other people. Test before you commit: `node --test test/<name>.test.js`.

## Name the session

The list of sessions in Pinokio shows the title of each session. When the first message of a session is a command or a plugin, such as `/caveman`, the title is only that word, and all these sessions look the same.

- At the end of every session, give it a title that says what was done, for example "Open dialogs without a grey background". This is a must when the first message is a command or a plugin.
- In Claude Code use `/rename <title>`. Other agents use their own way to set the title.
- Keep it short, in plain words, about the work and not about the tool.
