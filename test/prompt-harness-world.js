"use strict";
// The server side of the prompt invariant harness: the real session manager,
// SDK bridge, message processor, WS session handlers, HTTP handler and
// notifications module of one project, wired to in-memory clients through the
// same send/sendTo/sendEach transport the daemon gives them. Shared helper,
// not a test file: the runner only collects test/*.test.js.
//
// Every operation goes through an entry point that has existed across the
// prompt work's history (handleCanUseTool, handleElicitation,
// processSDKMessage, handleSessionsMessage, handleHTTP,
// replayHistory/switchSession), so the same harness can be pointed at an
// older lib/ via CLAGENTIC_CONSOLE_PROMPT_HARNESS_LIB to show it catches defects that
// were fixed there.

var fs = require("fs");
var os = require("os");
var path = require("path");
var { EventEmitter } = require("events");

var LIB_ROOT = process.env.CLAGENTIC_CONSOLE_PROMPT_HARNESS_LIB
  ? path.resolve(process.env.CLAGENTIC_CONSOLE_PROMPT_HARNESS_LIB)
  : path.join(__dirname, "..", "lib");

// Session fields that hold pending prompts, across every lib version.
var PROMPT_STORES = ["pendingPermissions", "pendingAskUser", "pendingElicitations"];

function libPath(name) { return path.join(LIB_ROOT, name); }

// A fresh daemon process: every lib module is re-evaluated against the
// current CLAGENTIC_HOME.
function purgeLib() {
  Object.keys(require.cache).forEach(function (k) {
    if (k.indexOf(LIB_ROOT + path.sep) === 0) delete require.cache[k];
  });
}

function flush() {
  return new Promise(function (resolve) { setImmediate(resolve); });
}

// An SDK query handle whose stream stays open until ended, like a live query
// waiting for the next user message. Like the real SDK's Query, closing it
// aborts the signal of every canUseTool callback it handed out and has not
// settled, a backgrounded sub-agent's included: the callbacks cannot outlive
// the query that issued them.
function makeQueryHandle() {
  var finish = null;
  var ended = false;
  var controllers = [];
  function abortIssuedSignals() {
    controllers.splice(0).forEach(function (c) { c.abort(); });
  }
  return {
    issueSignal: function () {
      var c = new AbortController();
      controllers.push(c);
      return c;
    },
    _adapterState: null,
    [Symbol.asyncIterator]: function () {
      return {
        next: function () {
          if (ended) return Promise.resolve({ value: undefined, done: true });
          return new Promise(function (resolve) {
            finish = function () { resolve({ value: undefined, done: true }); };
          });
        },
      };
    },
    pushMessage: function () {},
    endInput: function () {},
    setPermissionMode: function () { return Promise.resolve(); },
    close: function () { abortIssuedSignals(); ended = true; if (finish) finish(); },
    abort: function () { abortIssuedSignals(); ended = true; if (finish) finish(); },
  };
}

function heldPromptIds(session) {
  var ids = [];
  PROMPT_STORES.forEach(function (store) {
    Object.keys(session[store] || {}).forEach(function (id) { ids.push(id); });
  });
  return ids;
}

/**
 * @param {object} [opts]
 * @param {string} [opts.home] - reuse a CLAGENTIC_HOME (daemon restart).
 * @param {string} [opts.cliSessionId] - session to adopt from disk.
 * @param {object} [opts.pushModule] - receives the bridge's push sends.
 * @param {string} [opts.projectName] - the project's display name, for prompt labels.
 * @param {boolean} [opts.multiUser] - the daemon's stored mode. Default false:
 *   the harness wires a single-user daemon (see handlerContext.usersModule).
 * @param {object[]} [opts.users] - the stored users ({ id, username, role }).
 */
async function createServer(opts) {
  opts = opts || {};
  var home = opts.home || fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-prompt-harness-"));
  // Older lib/ checkouts (CLAGENTIC_CONSOLE_PROMPT_HARNESS_LIB) read the un-scoped name.
  process.env.CLAGENTIC_HOME = home;
  process.env.CLAGENTIC_CONSOLE_HOME = home;
  // A turn result starts a detached title lookup that searches every directory
  // under <claude config dir>/projects. Left at the host's real ~/.claude, its
  // cost grows with the host's session history and keeps the process alive for
  // minutes after the test ends; inside the harness home it finds nothing at once.
  process.env.CLAUDE_CONFIG_DIR = path.join(home, ".claude");
  // The stored mode lib/push-audience.js reads; an absent file reads as multi-user.
  fs.mkdirSync(path.join(home, "console"), { recursive: true });
  fs.writeFileSync(path.join(home, "console", "users.json"), JSON.stringify({ multiUser: opts.multiUser === true, users: opts.users || [], invites: [] }));
  purgeLib();

  // The project's connected sockets, one collection for the transport and
  // every handler, as lib/project.js keeps them (a Set).
  var clients = new Set();
  function deliver(ws, msg) {
    if (ws.readyState === 1) ws.send(JSON.stringify(msg));
  }
  var transport = {
    send: function (msg) { clients.forEach(function (ws) { deliver(ws, msg); }); },
    sendTo: function (ws, msg) { deliver(ws, msg); },
    sendEach: function (fn) { Array.from(clients).forEach(function (ws) { fn(ws, null); }); },
  };

  // The activity feed holds what a page is shown for a prompt (lib/activity-feed/).
  // A lib that predates it (CLAGENTIC_CONSOLE_PROMPT_HARNESS_LIB) had the in-app
  // store instead, which its bridge reads through getNotificationsModule.
  var hasFeed = fs.existsSync(libPath("activity-feed"));
  var feed = null;
  var notifications = null;
  if (hasFeed) {
    var activityFeed = require(libPath("activity-feed"));
    feed = activityFeed.createActivityFeed({
      forEachConnection: function () {},
      projectAccess: { canAccess: function () { return true; } },
      isMultiUser: function () { return false; },
      itemsFile: path.join(home, "activity-feed.json"),
      acksFile: path.join(home, "activity-acks.json"),
      persistItems: function () { return Promise.resolve(); },
      persistAcks: function () { return Promise.resolve(); },
    });
    activityFeed.install(feed);
  } else {
    notifications = require(libPath("project-notifications")).attachNotifications({
      broadcastAll: transport.send,
      pushModule: null,
    });
  }
  function getNotificationsModule() { return notifications; }

  var sm = require(libPath("sessions")).createSessionManager({
    cwd: home,
    send: transport.send,
    sendTo: transport.sendTo,
    sendEach: transport.sendEach,
    getNotificationsModule: getNotificationsModule,
    onProcessingChanged: function () {},
    getProjectName: function () { return opts.projectName || ""; },
    getProjectSlug: function () { return "harness"; },
    // As lib/project.js wires it: the registry's one notify() reaches the push module.
    getPushModule: function () { return opts.pushModule || null; },
  });

  // The project has warmed up its default agent, as production does before any
  // query: a session bound to it does not re-run the agent's init at query
  // start, which would overwrite the capabilities a test sets.
  sm.modelsByVendor = Object.assign({}, sm.modelsByVendor, { claude: [] });

  var handles = [];
  // The options each query was created with, for tests that check what the
  // bridge asks the adapter to start (permission mode, effort).
  var queryOptions = [];
  var adapter = {
    vendor: "claude",
    createQuery: function (queryOpts) {
      queryOptions.push(queryOpts);
      var h = makeQueryHandle();
      handles.push(h);
      return Promise.resolve(h);
    },
    init: function () { return Promise.resolve({ models: [], skills: [] }); },
    supportedModels: function () { return Promise.resolve([]); },
  };
  var adapters = { claude: adapter };
  var bridge = require(libPath("sdk-bridge")).createSDKBridge({
    cwd: home,
    slug: "harness",
    sessionManager: sm,
    send: transport.send,
    adapter: adapter,
    adapters: adapters,
    getNotificationsModule: getNotificationsModule,
    onProcessingChanged: function () {},
    pushModule: opts.pushModule || null,
  });

  var handlerContext = {
    cwd: home, slug: "harness", osUsers: false, currentVersion: "0.0.0",
    sm: sm, sdk: bridge, tm: null, clients: clients, opts: {},
    getNotificationsModule: getNotificationsModule,
    send: transport.send, sendTo: transport.sendTo, sendToAdmins: function () {},
    sendToSession: function () {}, sendToSessionOthers: function () {},
    usersModule: { isMultiUser: function () { return false; } },
    // Single-user: a connection that carries _clagenticAuthenticated is the
    // implicit admin, which the server-wide setters ask for.
    projectAccess: require(libPath("project-access")).createProjectAccess({
      users: {}, onGetProjectAccess: null, isMultiUser: function () { return false; },
    }),
    userPresence: null, pushModule: null,
    getSessionForWs: function (ws) { return sm.sessions.get(ws._clagenticActiveSession) || null; },
    getLinuxUserForSession: function () { return null; },
    // Production returns the session's Linux user, which is null without OS
    // users (lib/project.js ensureProjectAccessForSession); it is the user a
    // query runs as, not an access verdict, so null rejects nothing.
    ensureProjectAccessForSession: function () { return null; },
    getOsUserInfoForWs: function () { return null; },
    hydrateImageRefs: function (o) { return o; },
    onProcessingChanged: function () {}, broadcastPresence: function () {},
    adapter: adapter, getProjectList: function () { return []; },
    getProjectCount: function () { return 0; }, getScheduleCount: function () { return 0; },
  };
  var handlers = require(libPath("project-sessions")).attachSessions(handlerContext);

  var http = require(libPath("project-http")).attachHTTP({
    cwd: home, slug: "harness", sm: sm, send: transport.send,
    getNotificationsModule: getNotificationsModule,
  });

  var session = null;
  if (opts.cliSessionId) {
    sm.sessions.forEach(function (s) { if (s.cliSessionId === opts.cliSessionId) session = s; });
    if (!session) throw new Error("restart lost session " + opts.cliSessionId);
  } else {
    session = sm.createSessionRaw({});
    session.cliSessionId = "harness-" + path.basename(home);
    sm.saveSessionFile(session);
  }

  var askSeq = 0;
  var server = {
    home: home,
    sm: sm,
    bridge: bridge,
    handlers: handlers,
    // What the session handlers were given, so a test can hold the harness
    // to the shape production gives them.
    handlerContext: handlerContext,
    feed: feed,
    session: session,
    clients: clients,
    canElicit: typeof bridge.handleElicitation === "function",

    startQuery: async function () {
      await bridge.startQuery(session, "go", null, null);
      await flush();
    },

    /** An abort controller whose signal the live query cancels when it closes. */
    issueSignal: function () {
      if (!session.queryInstance) throw new Error("no live query to issue a canUseTool signal");
      return session.queryInstance.issueSignal();
    },

    queryOptions: queryOptions,

    // The project's default adapter and its adapter table, as the bridge holds
    // them, so a test can add an agent or take the default away.
    adapter: adapter,
    adapters: adapters,

    /**
     * A canUseTool call as the SDK makes it, in process. hints carries the
     * SDK's presentation hints (suppressAlwaysAllowRule, defaultToNo,
     * matchedAskRule); the vendor's own options (toolUseID, signal) are the
     * harness's. Returns the call's promise, the id of the prompt it opened
     * (null when it was answered without one) and every id it opened.
     */
    ask: function (toolName, input, hints) {
      var before = heldPromptIds(session);
      var opts = Object.assign({ toolUseID: "tu-ask-" + (++askSeq), signal: server.issueSignal().signal }, hints || {});
      var promise = bridge.handleCanUseTool(session, toolName, input, opts);
      var opened = heldPromptIds(session).filter(function (id) { return before.indexOf(id) === -1; });
      return { promise: promise, id: opened[0] || null, opened: opened };
    },

    // Closes the live query; its processQueryStream finally runs. A stream
    // that rejects fails the step that ended it.
    endQuery: async function () {
      var h = session.queryInstance;
      if (h) h.close();
      if (session.streamPromise) await session.streamPromise;
      await flush();
    },

    sdk: function (msg) { bridge.processSDKMessage(session, msg); },

    record: function (msg) { sm.sendAndRecord(session, msg); },

    heldPromptIds: function () { return heldPromptIds(session); },

    httpRespond: function (requestId, decision) {
      var req = new EventEmitter();
      req.method = "POST";
      req._clagenticAdmit = function () { return { user: null }; };
      return new Promise(function (resolve) {
        var res = {
          statusCode: 0,
          writeHead: function (code) { res.statusCode = code; },
          end: function () { resolve(res.statusCode); },
        };
        http.handleHTTP(req, res, "/api/permission-response");
        req.emit("data", JSON.stringify({ requestId: requestId, decision: decision }));
        req.emit("end");
      });
    },

    /** requestIds the server re-presents to a freshly connecting client. */
    pendingSnapshot: function () {
      var seen = [];
      var probe = { readyState: 1, _clagenticUser: null, send: function (data) { seen.push(JSON.parse(data)); } };
      sm.switchSession(session.localId, probe, function (o) { return o; });
      return seen.filter(function (m) { return m.type === "prompt_pending" || m.type === "permission_request_pending"; })
        .map(function (m) { return m.requestId; });
    },

    /** The feed's prompt items still held (a permission request's feed item). */
    promptItems: function () {
      // No feed when the harness runs a lib from before the feed existed.
      return feed ? feed.list(function (item) { return item.source === "prompt"; }) : [];
    },

    /** The feed's item for a prompt (its card's data is in item.meta), or undefined. */
    promptItem: function (requestId) {
      return server.promptItems().filter(function (item) { return item.requestId === requestId; })[0];
    },

    /** requestIds that still have a prompt notification. */
    notifiedRequestIds: function () {
      if (feed) {
        return feed.list(function (item) { return item.notifyType === "permission_request"; })
          .map(function (item) { return item.requestId; });
      }
      var state = null;
      notifications.sendConnectionState({}, function (ws, msg) { state = msg; });
      return (state.notifications || [])
        .filter(function (n) { return n.type === "permission_request" && n.meta; })
        .map(function (n) { return n.meta.requestId; });
    },

    connect: function (ws) {
      ws.readyState = 1;
      ws._clagenticActiveSession = session.localId;
      clients.add(ws);
      sm.switchSession(session.localId, ws, function (o) { return o; });
    },

    disconnect: function (ws) {
      ws.readyState = 3;
      clients.delete(ws);
    },

    // What a daemon going away does: tear the session manager down (which
    // ends every prompt nothing can answer any more, in a lib that does),
    // flush, then drop every client.
    shutdown: function () {
      sm.destroy();
      if (feed) feed.stop();
      sm.saveSessionFile(session);
      Array.from(clients).forEach(function (ws) { server.disconnect(ws); });
    },
  };
  return server;
}

/**
 * A second bridge over the server's session manager that serves one more agent
 * besides the project default, so a session bound to that agent can start a
 * query. The agent's init() advertises `advertised` as its live capabilities.
 * Returns the bridge, the options each of the agent's queries was created with,
 * and everything the bridge broadcast.
 */
function serveVendor(server, vendorId, advertised) {
  var created = [];
  var sent = [];
  var served = {
    vendor: vendorId,
    init: function () { return Promise.resolve({ models: [], skills: [], capabilities: advertised }); },
    supportedModels: function () { return Promise.resolve([]); },
    createToolServer: function () { return {}; },
    createQuery: function (queryOpts) {
      created.push(queryOpts);
      var handle = {
        pushMessage: function () {}, endInput: function () {}, close: function () {}, abort: function () {},
        setPermissionMode: function () { return Promise.resolve(); },
      };
      handle[Symbol.asyncIterator] = function () {
        return { next: function () { return Promise.resolve({ value: undefined, done: true }); } };
      };
      return Promise.resolve(handle);
    },
  };
  var primary = {
    vendor: "claude",
    init: function () { return Promise.resolve({ models: [], skills: [] }); },
    supportedModels: function () { return Promise.resolve([]); },
  };
  var adapters = { claude: primary };
  adapters[vendorId] = served;
  var bridge = require(libPath("sdk-bridge")).createSDKBridge({
    cwd: server.home,
    slug: "serves-" + vendorId,
    sessionManager: server.sm,
    send: function (m) { sent.push(m); },
    adapter: primary,
    adapters: adapters,
    onProcessingChanged: function () {},
  });
  return { bridge: bridge, created: created, sent: sent };
}

function removeHome(home) {
  fs.rmSync(home, { recursive: true, force: true });
}

/** An in-memory WS client: the socket to connect and the messages it received. */
function client() {
  var inbox = [];
  return { inbox: inbox, ws: { readyState: 1, _clagenticUser: null, send: function (data) { inbox.push(JSON.parse(data)); } } };
}

/** Runs fn against a server with a live query, then tears it down. */
async function withServer(fn) {
  var server = await createServer();
  try {
    await server.startQuery();
    await fn(server);
  } finally {
    server.shutdown();
    removeHome(server.home);
  }
}

/**
 * Tracks whether a promise has ended. A rejection ends it too: a detector that
 * only watched fulfilment would read a failed call as one still waiting.
 */
function isSettled(promise) {
  var state = { settled: false, rejected: false };
  promise.then(function () { state.settled = true; }, function () { state.settled = true; state.rejected = true; });
  return state;
}

module.exports = {
  client: client,
  withServer: withServer,
  isSettled: isSettled,
  LIB_ROOT: LIB_ROOT,
  overridesLib: !!process.env.CLAGENTIC_CONSOLE_PROMPT_HARNESS_LIB,
  createServer: createServer,
  serveVendor: serveVendor,
  removeHome: removeHome,
  flush: flush,
};
