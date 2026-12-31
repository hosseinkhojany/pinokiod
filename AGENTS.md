# Guide for agents

This is the server of Pinokio and all of its pages. The desktop app around it is in `../pinokio`, normally in the same parent folder. Read `../pinokio/AGENTS.md`: it says what is where. `../pinokio/docs/developer-platform.md` describes projects, workspaces, people, terminals and the AI Agent.

## Interface rules

They hold for every page, menu and window. The owner asked for them; check them in a browser before you commit.

1. **Titles are bold and bigger than the text below them.** Page title, then section title, then the title of a list, each a step smaller. Never a small grey label as a title.
2. **The items of a list have a divider between them.**
3. **Content that scrolls by itself inside a page that scrolls is closed at first**, and opens with a click (`<details>`). This holds for a file manager, a log, an editor or a long table. A list grows with "Show more" and does not scroll by itself. Menus and dialogs may scroll: they are opened with a click already.
4. **Use the styles that are there** before you write new ones: `task-section-title`, `task-list` and `task-list-item` in `server/public/task-launcher.css`. New styles must look the same as these.
5. **Look at the result** as a user, in a wide window and at the width of a phone (375 px): long names, no items, many items.

## Git

- Work on `develop`, in both repositories. Do not create a branch, also not for a large change.
- Commit every finished change to `develop` and push it: `git push origin develop`.
- Do not leave finished work uncommitted. Nobody sees it: the app is built from commits only.
- Look at `git status` before you start. Another session can have changes here. Do not overwrite them.
- Do not push to `main`.

A commit on `develop` is a release: it is built and started on the computer that runs Pinokio for other people. Test before you commit: `node --test test/<name>.test.js`.
