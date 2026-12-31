# Guide for agents

This is the server of Pinokio and all of its pages. The desktop app around it is in `../pinokio`, normally in the same parent folder. Read `../pinokio/AGENTS.md`: it says what is where. `../pinokio/docs/developer-platform.md` describes projects, workspaces, people, terminals and the AI Agent.

## Git

- Work on `develop`, in both repositories. Do not create a branch, also not for a large change.
- Commit every finished change to `develop` and push it: `git push origin develop`.
- Do not leave finished work uncommitted. Nobody sees it: the app is built from commits only.
- Look at `git status` before you start. Another session can have changes here. Do not overwrite them.
- Do not push to `main`.

A commit on `develop` is a release: it is built and started on the computer that runs Pinokio for other people. Test before you commit: `node --test test/<name>.test.js`.
