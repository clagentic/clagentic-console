var fs = require("fs");
var path = require("path");
var config = require("./config");
var { registerExitFlush } = require("./exit-flush");

// What each person was last shown, per project: { slug: { userId: entry } }.
// An entry is { sessionId, mark, mateDm }. sessionId is the session's lasting id
// (cliSessionId), the only name the file holds: a session's number is handed out
// anew at every start. mark is in memory only and finds a session that has no
// lasting id yet, without holding the session object itself.
var store = Object.create(null);
var presencePath = path.join(config.CONFIG_DIR, "user-presence.json");
var saveTimer = null;
var unregisterFlush = null;

// Load from disk on startup. A sessionId that is not a string (a number, from a
// version that stored the session's number) says nothing and is read as none.
function load() {
  try {
    if (fs.existsSync(presencePath)) {
      var saved = JSON.parse(fs.readFileSync(presencePath, "utf8"));
      store = Object.create(null);
      Object.keys(saved).forEach(function (slug) {
        store[slug] = Object.create(null);
        Object.keys(saved[slug] || {}).forEach(function (userId) {
          var entry = saved[slug][userId];
          if (!entry) return;
          store[slug][userId] = {
            sessionId: typeof entry.sessionId === "string" ? entry.sessionId : null,
            mark: null,
            mateDm: entry.mateDm || null,
          };
        });
      });
    }
  } catch (e) {
    store = Object.create(null);
  }
}

function write() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = null;
  if (unregisterFlush) unregisterFlush();
  unregisterFlush = null;
  var out = Object.create(null);
  Object.keys(store).forEach(function (slug) {
    out[slug] = Object.create(null);
    Object.keys(store[slug]).forEach(function (userId) {
      var entry = store[slug][userId];
      out[slug][userId] = { sessionId: entry.sessionId, mateDm: entry.mateDm };
    });
  });
  try {
    config.ensureConfigDir();
    fs.writeFileSync(presencePath, JSON.stringify(out, null, 2), { encoding: "utf8", mode: 0o600 });
  } catch (e) {
    console.error("[user-presence] not saved:", e.message);
  }
}

// Debounced save to disk (200ms), written at once if the process ends first.
function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(write, 200);
  unregisterFlush = registerExitFlush(write);
}

/** The person was shown this session. mateDm left out keeps what is stored. */
function setPresence(slug, userId, session, mateDm) {
  if (!slug || !userId) return;
  if (!store[slug]) store[slug] = Object.create(null);
  var was = store[slug][userId];
  if (!session._presenceMark) session._presenceMark = {};
  // A session that lost its id (a login prompt) still has its stored record
  // under the last one.
  var kept = was && was.mark === session._presenceMark ? was.sessionId : null;
  store[slug][userId] = {
    sessionId: session.cliSessionId || kept,
    mark: session._presenceMark,
    mateDm: mateDm !== undefined ? mateDm : (was ? was.mateDm : null),
  };
  scheduleSave();
}

/** The session got or changed its lasting id: whoever was last shown it follows. */
function follow(session) {
  if (!session._presenceMark || !session.cliSessionId) return;
  Object.keys(store).forEach(function (slug) {
    Object.keys(store[slug]).forEach(function (userId) {
      var entry = store[slug][userId];
      if (entry.mark !== session._presenceMark || entry.sessionId === session.cliSessionId) return;
      entry.sessionId = session.cliSessionId;
      scheduleSave();
    });
  });
}

/** The session an entry names among a manager's sessions, or null. */
function sessionOf(entry, sessions) {
  var marked = null;
  var named = null;
  sessions.forEach(function (s) {
    if (entry.mark && s._presenceMark === entry.mark) marked = s;
    if (entry.sessionId && s.cliSessionId === entry.sessionId) named = s;
  });
  return marked || named;
}

function getPresence(slug, userId) {
  if (!slug || !userId) return null;
  if (!store[slug]) return null;
  return store[slug][userId] || null;
}

function clearPresence(slug, userId) {
  if (!slug || !userId) return;
  if (store[slug]) {
    delete store[slug][userId];
    if (Object.keys(store[slug]).length === 0) delete store[slug];
    scheduleSave();
  }
}

load();

module.exports = {
  setPresence: setPresence,
  getPresence: getPresence,
  clearPresence: clearPresence,
  follow: follow,
  sessionOf: sessionOf,
};
