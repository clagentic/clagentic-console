var { createTerminal } = require("./terminal");

var MAX_TERMINALS = 10;
var SCROLLBACK_MAX = 50 * 1024; // 50 KB per terminal

/**
 * Create a terminal manager for a project.
 * Manages persistent PTY sessions with scrollback buffering.
 * opts: { cwd, send, sendTo, broadcastTermList }
 *
 * Ownership enforcement is always active. Each terminal records ownerUserId
 * from ws._clagenticUser.id at creation time. Operations that mutate or read
 * private output (attach, write, close, rename) are restricted to the owning
 * user or admins (ws._clagenticUser.role === "admin"). term_list results are
 * filtered to the requesting user's own terminals; admins see all with an
 * ownerUserId field attached.
 */
// lr-13c047: grace window between a PTY exiting and its terminal session
// being auto-pruned from the server-side `terminals` Map. Before this, an
// exited session had no automatic removal path at all — only an explicit
// term_close (user action) ever called terminals.delete(id), so a dead tab
// could linger indefinitely as a phantom entry in term_list/list() until
// someone manually closed it. The grace window keeps the "[Process exited]"
// tab (and its scrollback) visible/reviewable for a short period — matching
// the existing UI affordance of a greyed-out exited tab — before it's
// reconciled away automatically.
var EXITED_AUTOCLOSE_MS = 30000;
// What a page may have waiting to be sent before the terminal's output is left
// unread, and how long a page that takes none of it is waited for.
var PAGE_BACKLOG = 1024 * 1024;
var PAGE_STALL_MS = 2000;
var PAGE_LOOK_MS = 10;

// Bytes waiting for the page of a terminal that is furthest along. No page, or
// none that says, is no wait.
function backlogOf(session) {
  var least = null;
  for (var ws of session.subscribers) {
    if (ws.readyState !== 1) continue;
    var waiting = ws.bufferedAmount || 0;
    if (least === null || waiting < least) least = waiting;
  }
  return least || 0;
}

// Calls `taken` once the pages reading the terminal have room for more. A page
// that takes nothing for a while is not waited for, so that a program goes on
// while its page sleeps.
function whenPagesRead(session, taken) {
  session.unread.push(taken);
  if (session.unread.length > 1) return;
  var last = backlogOf(session);
  var since = Date.now();
  (function look() {
    var waiting = backlogOf(session);
    if (waiting < last) since = Date.now();
    last = waiting;
    if (waiting > PAGE_BACKLOG && Date.now() - since < PAGE_STALL_MS) {
      // The terminal itself keeps the console running while it is open.
      setTimeout(look, PAGE_LOOK_MS).unref();
      return;
    }
    session.unread.splice(0).forEach(function (done) { done(); });
  })();
}

// A number of columns or rows a terminal can have. What a page sends can be of
// any type, and comparing some of them with a number throws.
function isSize(n) {
  return Number.isInteger(n) && n > 0 && n <= 65535;
}

function createTerminalManager(opts) {
  var cwd = opts.cwd;
  var send = opts.send;
  var sendTo = opts.sendTo;
  // broadcastTermList(callerWs): optional callback for filtered list broadcasts.
  // When provided, replaces the bare send({ type: "term_list" }) on exit so that
  // each connected client only sees their own terminals in multi-user mode.
  // Signature: function(callerWs) — callerWs is null to mean "broadcast to all clients".
  var broadcastTermList = opts.broadcastTermList || null;

  var nextId = 1;
  var terminals = new Map(); // id -> terminal session

  // Returns true if callerWs is authorized for the given terminal session.
  // Authorized if: no owner set, same user, or caller is admin.
  // system context (callerWs === null): allowed. Unauthenticated ws (_clagenticUser null): denied.
  function isAuthorized(session, callerWs) {
    if (!callerWs) return true;             // internal/system call — no WS context
    if (!session.ownerUserId) return true;  // unowned terminal — anyone may access
    var caller = callerWs._clagenticUser;
    if (!caller) return false;              // unauthenticated ws — deny access to owned terminals
    if (caller.role === "admin") return true;
    return caller.id === session.ownerUserId;
  }

  // True when callerWs is the terminal's owning user (admins are not owners).
  // No ws context or an unowned terminal: allowed, as in isAuthorized.
  function isOwnerCaller(session, callerWs) {
    if (!callerWs) return true;
    if (!session.ownerUserId) return true;
    var caller = callerWs._clagenticUser;
    return !!caller && caller.id === session.ownerUserId;
  }

  // opening: { stillAllowed, refused }, both optional. A terminal can still be
  // opening when this answers; it counts towards the limit from here on. Before
  // its shell starts, stillAllowed() is asked; when it says no the terminal is
  // closed and refused() is called.
  function create(cols, rows, osUserInfo, ownerWs, opening) {
    if (terminals.size >= MAX_TERMINALS) return null;
    cols = isSize(cols) ? cols : 80;
    rows = isSize(rows) ? rows : 24;

    var session = null;
    function mayStart() {
      if (terminals.get(session.id) !== session) return false;
      if (!opening || !opening.stillAllowed || opening.stillAllowed()) return true;
      close(session.id, null);
      if (opening.refused) opening.refused();
      return false;
    }
    var pty = createTerminal(cwd, cols, rows, osUserInfo, mayStart);
    if (!pty) return null;

    var id = nextId++;
    session = {
      id: id,
      pty: pty,
      scrollback: [],
      scrollbackSize: 0,
      totalBytesWritten: 0,
      cols: cols,
      rows: rows,
      title: "Terminal " + id,
      exited: false,
      exitCode: null,
      subscribers: new Set(),
      // Output not yet acknowledged to the terminal, while the pages lag.
      unread: [],
      ownerUserId: (ownerWs && ownerWs._clagenticUser && ownerWs._clagenticUser.id) ? ownerWs._clagenticUser.id : null,
      // The Linux account it runs as, when it was started as its owner's.
      linuxUser: (osUserInfo && ownerWs && ownerWs._clagenticUser && ownerWs._clagenticUser.linuxUser) || null,
    };

    pty.onData(function (data, taken) {
      // Buffer scrollback with timestamps
      var ts = Date.now();
      session.scrollback.push({ ts: ts, data: data });
      session.scrollbackSize += data.length;
      session.totalBytesWritten += data.length;
      while (session.scrollbackSize > SCROLLBACK_MAX && session.scrollback.length > 1) {
        session.scrollbackSize -= session.scrollback[0].data.length;
        session.scrollback.shift();
      }

      // Broadcast to subscribers
      var msg = JSON.stringify({ type: "term_output", id: id, data: data });
      for (var ws of session.subscribers) {
        if (ws.readyState === 1) ws.send(msg);
      }
      if (taken) whenPagesRead(session, taken);
    });

    pty.onExit(function (e) {
      session.exited = true;
      session.exitCode = e && e.exitCode != null ? e.exitCode : null;
      session.pty = null;

      // A closed or destroyed terminal's PTY exits later: nobody is told, and
      // nothing is left armed for it. Compared by session, because close()
      // lets a new terminal reuse the id.
      if (terminals.get(id) !== session) return;

      var msg = JSON.stringify({ type: "term_exited", id: id });
      for (var ws of session.subscribers) {
        if (ws.readyState === 1) ws.send(msg);
      }

      // Broadcast updated list (filtered per-user in multi-user mode)
      if (broadcastTermList) {
        broadcastTermList(null);
      } else {
        send({ type: "term_list", terminals: list() });
      }

      // lr-13c047: auto-prune this session after a grace window instead of
      // leaving it in `terminals` forever. Without this, a dead PTY tab was
      // reconciled correctly on the client at exit time (badge count is
      // right immediately), but the ghost session itself never left the
      // server's Map — every subsequent reconnect/term_list still listed it,
      // and a user had to notice and manually term_close a tab that had
      // already finished.
      session._autoCloseTimer = setTimeout(function () {
        if (terminals.get(id) === session) close(id, null);
      }, EXITED_AUTOCLOSE_MS);
      // The pending prune alone must not keep the process running.
      if (session._autoCloseTimer.unref) session._autoCloseTimer.unref();
    });

    terminals.set(id, session);
    return session;
  }

  function attach(id, ws) {
    var session = terminals.get(id);
    if (!session) return false;

    // Ownership check: only the owner (or an admin) may attach to a terminal.
    if (!isAuthorized(session, ws)) return false;

    // Skip scrollback replay if already subscribed (e.g. create then activate)
    var alreadySubscribed = session.subscribers.has(ws);
    session.subscribers.add(ws);

    // Replay scrollback only for newly attached clients
    if (!alreadySubscribed && session.scrollback.length > 0) {
      var replay = session.scrollback.map(function(c) { return c.data; }).join("");
      // replay: true tells the client to replace its screen with this and to
      // keep the terminal's answers to queries in it (OSC 11, DSR) off the PTY.
      sendTo(ws, { type: "term_output", id: id, data: replay, replay: true });
    }

    // Send current terminal dimensions so the client renders at the correct size
    if (!alreadySubscribed && session.cols && session.rows) {
      sendTo(ws, { type: "term_resized", id: id, cols: session.cols, rows: session.rows });
    }

    // If already exited, notify
    if (session.exited) {
      sendTo(ws, { type: "term_exited", id: id });
    }

    return true;
  }

  function detach(id, ws) {
    var session = terminals.get(id);
    if (!session) return;
    session.subscribers.delete(ws);
  }

  function detachAll(ws) {
    for (var session of terminals.values()) {
      session.subscribers.delete(ws);
    }
  }

  function write(id, data, callerWs) {
    // Only text is typed; a message without it changes nothing.
    if (typeof data !== "string") return;
    var session = terminals.get(id);
    if (!session) return;
    if (!isAuthorized(session, callerWs)) return;
    if (session.pty) {
      session.pty.write(data);
    }
  }

  function resize(id, cols, rows, sourceWs) {
    var session = terminals.get(id);
    if (!session || !session.pty) return;
    // Only the owning user can resize the PTY. Compared by user identity, not
    // by connection: the creating socket is gone after a reconnect.
    // Observers (admins included) resizing would cause SIGWINCH and flood the
    // owner with escape sequences.
    if (!isOwnerCaller(session, sourceWs)) return;
    if (isSize(cols) && isSize(rows)) {
      try {
        session.pty.resize(cols, rows);
        session.cols = cols;
        session.rows = rows;
        // Notify other subscribers about the resize so their xterm stays in sync
        var msg = JSON.stringify({ type: "term_resized", id: id, cols: cols, rows: rows });
        for (var ws of session.subscribers) {
          if (ws.readyState === 1 && ws !== sourceWs) ws.send(msg);
        }
      } catch (e) {}
    }
  }

  function close(id, callerWs) {
    var session = terminals.get(id);
    if (!session) return;
    if (!isAuthorized(session, callerWs)) return;

    // lr-13c047: cancel the exited-session auto-close timer (see pty.onExit)
    // so an earlier manual close doesn't leave a stray timer that later
    // fires close(id, null) with no matching session left to act on.
    if (session._autoCloseTimer) {
      clearTimeout(session._autoCloseTimer);
      session._autoCloseTimer = null;
    }

    if (session.pty) {
      try { session.pty.kill(); } catch (e) {}
      session.pty = null;
    }

    // Notify subscribers
    var msg = JSON.stringify({ type: "term_closed", id: id });
    for (var ws of session.subscribers) {
      if (ws.readyState === 1) ws.send(msg);
    }

    terminals.delete(id);

    // Reset counter when all terminals are closed
    if (terminals.size === 0) nextId = 1;
  }

  // Ends every owned terminal the predicate picks; answers how many.
  function closeWhere(picks) {
    var ids = [];
    for (var session of terminals.values()) {
      if (session.ownerUserId && picks(session)) ids.push(session.id);
    }
    ids.forEach(function (id) { close(id, null); });
    return ids.length;
  }

  function rename(id, title, callerWs) {
    var session = terminals.get(id);
    if (!session) return;
    if (!isAuthorized(session, callerWs)) return;
    if (typeof title !== "string") return;
    session.title = title.substring(0, 50);
  }

  function list(callerWs) {
    var result = [];
    for (var session of terminals.values()) {
      if (!isAuthorized(session, callerWs)) continue;
      var entry = {
        id: session.id,
        title: session.title,
        exited: session.exited,
      };
      // Admins see the owner label so they can distinguish whose terminal it is.
      if (callerWs && callerWs._clagenticUser && callerWs._clagenticUser.role === "admin" && session.ownerUserId) {
        entry.ownerUserId = session.ownerUserId;
      }
      result.push(entry);
    }
    return result;
  }

  function getScrollback(id, callerWs) {
    var session = terminals.get(id);
    if (!session) return null;
    if (!isAuthorized(session, callerWs)) return null;
    var content = session.scrollback.map(function(c) { return c.data; }).join("");
    return {
      content: content,
      chunks: session.scrollback,
      totalBytesWritten: session.totalBytesWritten,
      bufferStart: session.totalBytesWritten - content.length
    };
  }

  function destroyAll() {
    for (var session of terminals.values()) {
      if (session.pty) {
        try { session.pty.kill(); } catch (e) {}
        session.pty = null;
      }
      // lr-13c047: cancel any pending auto-close timer so it doesn't fire
      // close(id, null) after this manager (and its `terminals` Map) has
      // already been torn down.
      if (session._autoCloseTimer) {
        clearTimeout(session._autoCloseTimer);
        session._autoCloseTimer = null;
      }
    }
    terminals.clear();
  }

  return {
    create: create,
    attach: attach,
    detach: detach,
    detachAll: detachAll,
    write: write,
    resize: resize,
    close: close,
    closeWhere: closeWhere,
    rename: rename,
    list: list,
    getScrollback: getScrollback,
    destroyAll: destroyAll,
  };
}

module.exports = { createTerminalManager: createTerminalManager };
