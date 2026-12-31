// The sessions of a folder: the terminals that run in it, or below it, and the earlier sessions of
// a coding agent (Claude, Codex, Gemini) that can be taken up again. The list is in three places:
//
//   the toolbar of a terminal page (shell.ejs)       a pick opens in that page
//   a docked terminal window (agent-bar-panel.js)    a pick opens as a tab of the window
//   the page of a project (projects.js)              a pick opens in the docked window
//
//   GET /info/shells                                       what runs
//   GET /home?mode=terminals&fetch=1&workspace=<folder>    earlier sessions, the newest first
(function (window, document) {
  'use strict';

  // "C:\Pinokio\api\app" and "c:/Pinokio/api/app/" are the same folder
  const clean = (value) => {
    const text = String(value || '').replace(/\\/g, '/').replace(/\/+$/, '');
    return /^[a-z]:/i.test(text) ? text.toLowerCase() : text;
  };

  function timeAgo(start) {
    const started = Number(start);
    if (!Number.isFinite(started) || started <= 0) return '';
    const minutes = Math.max(0, Math.round((Date.now() - started) / 60000));
    if (minutes < 1) return 'just now';
    if (minutes < 60) return `${minutes}m ago`;
    const hours = Math.round(minutes / 60);
    return hours < 24 ? `${hours}h ago` : `${Math.round(hours / 24)}d ago`;
  }

  // The page of a running shell; it attaches to the shell. The name of a shell in a project has the
  // folder in it, slashes included.
  function hrefOf(id) {
    const [name, ...query] = id.split('?');
    return `/shell/${encodeURIComponent(name.slice('shell/'.length))}${query.length ? `?${query.join('?')}` : ''}`;
  }

  // "claude:<session>" for a shell that took up an earlier session: the uri of that session
  function agentOf(id) {
    const found = /^shell\/terminals-([a-z]+)-([^?]+)/.exec(id);
    return found ? `${found[1]}:${found[2]}` : '';
  }

  // The agent that runs in a plain terminal: the server found it below the shell ({ uri, name })
  const sessionOf = (shell) => (shell.agent && shell.agent.uri) || agentOf(shell.id);

  // What the shell was started with, else the program it runs
  function titleOf(shell) {
    const line = typeof shell.source_message === 'string' ? shell.source_message.trim().split('\n')[0] : '';
    if (line) return line;
    const program = String(shell.shell || '').replace(/\\/g, '/').split('/').pop().replace(/\.exe$/i, '');
    return program || 'Shell';
  }

  const get = (url) => fetch(url, { cache: 'no-store' }).then((response) => {
    if (!response.ok) throw new Error('failed');
    return response.json();
  });

  // Draws the list into `target`.
  //   folder    whose sessions
  //   current   the id of the shell that is on screen already
  //   first     how many earlier sessions are shown before "Show more"
  //   pick      called with { href, label, said, running } instead of following the link
  //   changed   called with the number of running shells after each look
  // Gives back { read }, which looks again.
  function list(target, { folder, current = '', first = 10, pick, changed = () => {} }) {
    const root = clean(folder);
    // null: not known yet
    let shells = null;
    let earlier = null;
    let shellsFailed = false;
    let earlierFailed = false;
    let loading = false; // earlier sessions, after a click
    let more = false;
    let limit = first;

    // `last` is the last thing that was asked in the session: many can have the same title
    const row = ({ href, title, last, meta, here, picked }) => {
      const node = document.createElement('a');
      node.className = 'sessions-row';
      node.href = href;
      node.title = last ? `${title}\n${last}` : title;
      if (here) node.dataset.current = 'true';
      const name = document.createElement('span');
      name.className = 'sessions-name';
      name.textContent = title;
      if (last && !last.startsWith(title.replace(/…$/, ''))) name.appendChild(line('sessions-last', last));
      const note = document.createElement('span');
      note.className = 'sessions-meta';
      note.textContent = meta.filter(Boolean).join(' · ');
      node.append(name, note);
      node.addEventListener('click', (event) => {
        // a click that asks for a tab of the browser is left alone
        if (!pick || event.ctrlKey || event.metaKey || event.shiftKey) return;
        event.preventDefault();
        pick(picked);
      });
      return node;
    };
    const line = (className, text, tag = 'div') => {
      const node = document.createElement(tag);
      node.className = className;
      node.textContent = text;
      return node;
    };

    const waiting = (text) => {
      const node = line('sessions-empty', ` ${text}`);
      node.setAttribute('role', 'status');
      const icon = document.createElement('i');
      icon.className = 'fa-solid fa-circle-notch fa-spin';
      icon.setAttribute('aria-hidden', 'true');
      node.prepend(icon);
      return node;
    };
    const failure = (text) => {
      const node = line('sessions-empty', text);
      node.setAttribute('role', 'alert');
      return node;
    };
    // Its place is taken by a turning icon until the answer is there
    const asker = (text, action) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'sessions-more';
      button.textContent = text;
      button.addEventListener('click', action);
      return button;
    };

    function draw() {
      const names = new Map((earlier || []).map((item) => [item.uri, item.name]));
      const running = new Set((shells || []).map(sessionOf));
      const nodes = [line('sessions-title', 'Running', 'h3')];
      if (shellsFailed) nodes.push(failure("Couldn't read what is running."), asker('Try again', () => { shellsFailed = false; readRunning(); draw(); }));
      else if (!shells) nodes.push(waiting('Loading…'));
      else if (!shells.length) nodes.push(line('sessions-empty', 'No terminal is running.'));
      (shells || []).forEach((shell) => {
        const here = shell.id === current;
        const said = names.get(sessionOf(shell)) || (shell.agent && shell.agent.name) || '';
        const title = said || titleOf(shell);
        nodes.push(row({
          href: hrefOf(shell.id), title, here,
          meta: [here && 'open here', timeAgo(shell.start_time)],
          picked: { href: hrefOf(shell.id), label: 'Shell', said, running: true },
        }));
      });
      nodes.push(line('sessions-title', 'Previous', 'h3'));
      const past = (earlier || []).filter((item) => !running.has(item.uri));
      if (!earlier && !earlierFailed) nodes.push(waiting('Loading…'));
      else if (earlier && !past.length) nodes.push(line('sessions-empty', 'No previous sessions of a coding agent.'));
      past.forEach((item) => nodes.push(row({
        href: item.url, title: item.name, last: item.summary,
        meta: [item.provider_label, timeAgo(item.timestamp)],
        picked: { href: item.url, label: item.provider_label, said: item.name, running: false },
      })));
      const again = () => {
        loading = true;
        draw();
        readEarlier();
      };
      if (loading) nodes.push(waiting(earlier ? 'Loading more…' : 'Loading…'));
      else if (earlierFailed) nodes.push(failure("Couldn't read the previous sessions."), asker('Try again', again));
      else if (more) nodes.push(asker('Show more', () => { limit += 20; again(); }));
      target.replaceChildren(...nodes);
    }

    function readEarlier() {
      const query = new URLSearchParams({ mode: 'terminals', fetch: '1', limit, workspace: folder });
      return get(`/home?${query}`)
        .then((answer) => {
          earlierFailed = false;
          earlier = (Array.isArray(answer.items) ? answer.items : []).filter((item) => item && item.resume_capable && item.url);
          more = Boolean(answer.pagination && answer.pagination.hasMore);
        })
        .catch(() => { earlierFailed = true; })
        .then(() => {
          loading = false;
          draw();
        });
    }

    function readRunning() {
      return get('/info/shells')
        .then((answer) => {
          shells = (Array.isArray(answer) ? answer : [])
            .filter((shell) => shell && !shell.done && typeof shell.id === 'string' && shell.id.startsWith('shell/'))
            .filter((shell) => root && `${clean(shell.path)}/`.startsWith(`${root}/`))
            .sort((a, b) => (Number(a.start_time) || 0) - (Number(b.start_time) || 0));
          shellsFailed = false;
          draw();
          changed(shells.length);
        })
        .catch(() => {
          // what was read before is still the best there is
          shellsFailed = !shells;
          draw();
        });
    }

    draw();
    return { read: () => Promise.all([readRunning(), readEarlier()]), readRunning };
  }

  window.PinokioShellSessions = { list, hrefOf };

  // ---- the button in the toolbar of a terminal page ---------------------------
  const box = document.getElementById('sessions');
  if (!box) return;
  const button = document.getElementById('sessions-btn');
  const menu = document.getElementById('sessions-menu');
  // It stays hidden for somebody who may not read what runs
  const sessions = list(menu, {
    folder: box.dataset.cwd,
    current: box.dataset.id,
    changed: (count) => {
      box.hidden = false;
      document.getElementById('sessions-count').textContent = String(count);
    },
  });
  const setOpen = (open) => {
    menu.hidden = !open;
    button.setAttribute('aria-expanded', String(open));
    if (open) sessions.read();
  };
  button.addEventListener('click', () => setOpen(menu.hidden));
  document.addEventListener('click', (event) => {
    // "Show more" is gone from the page by the time its click gets here
    if (!event.composedPath().includes(box)) setOpen(false);
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') setOpen(false);
  });
  sessions.readRunning();
})(window, document);
