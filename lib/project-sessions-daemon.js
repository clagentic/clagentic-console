var { readMemAvailableMB } = require("./sdk-bridge");
var { composeRestartingNotice } = require("./build-update-offer");
var { notifyFor } = require("./notify");

// lr-2016fe: the process_stats WS response is split into a base tier (sent
// to any authenticated caller) and an admin-only diagnostic tier (see the
// process_stats handler below). This is the allowlist of base-tier field
// keys — the ONLY keys the base-tier projection may emit. It is the
// structural guard: a field added to the handler's raw base object without
// also being added here is silently dropped from every response rather than
// silently shipped to a non-admin. Exported for test/ws-process-stats-role-
// gate-lr-2016fe.test.js, which asserts the exact base-tier key set of a
// real (non-admin) response equals this list — so adding a key here is a
// deliberate, reviewed decision, not something that happens by accident.
var PROCESS_STATS_BASE_FIELD_KEYS = [
  "pid",
  "uptime",
  "memory",
  "sessions",
  "processing",
  "clients",
  "terminals",
  "memAvailableMB",
];

// The WebSocket messages that set a keyed setting (lib/settings-registry.js
// entries that announce): the registry key each one writes and the type of the
// reply to the sender. The message types and reply shapes are the client's
// contract, so they stay as they are.
var KEYED_SETTING_MESSAGES = {
  set_mem_available_threshold: { key: "memAvailableMinMB", result: "set_mem_available_threshold_result" },
  set_tokens_per_mb_headroom: { key: "tokensPerMbHeadroom", result: "set_tokens_per_mb_headroom_result" },
  set_lite_auto_enroll: { key: "liteAutoEnroll", result: "set_lite_auto_enroll_result" },
  set_prompt_reminders: { key: "promptReminders", result: "set_prompt_reminders_result" },
  set_outbound_retention_days: { key: "outboundRetentionDays", result: "set_outbound_retention_days_result" },
};

function keyedSettingFor(type) {
  return Object.prototype.hasOwnProperty.call(KEYED_SETTING_MESSAGES, type) ? KEYED_SETTING_MESSAGES[type] : null;
}

/**
 * Attach the daemon-level handlers: update checks, the update channel,
 * process stats, process kill, and the daemon settings and server lifecycle
 * messages (admin-only in multi-user mode).
 *
 * ctx fields:
 *   slug, sm, sdk, tm, clients, send, sendTo, opts, pushModule,
 *   currentVersion, fetchVersion, isNewer,
 *   getLatestVersion, setLatestVersion, getUpdateChannel, setUpdateChannel,
 *   refuseNonAdminServerWide
 */
function attachDaemonSettings(ctx) {
  var slug = ctx.slug;
  var sm = ctx.sm;
  var sdk = ctx.sdk;
  var tm = ctx.tm;
  var clients = ctx.clients;
  var send = ctx.send;
  var sendTo = ctx.sendTo;
  var opts = ctx.opts;
  var pushModule = ctx.pushModule;
  var currentVersion = ctx.currentVersion;
  var fetchVersion = ctx.fetchVersion;
  var isNewer = ctx.isNewer;
  var getLatestVersion = ctx.getLatestVersion;
  var setLatestVersion = ctx.setLatestVersion;
  var refuseNonAdminServerWide = ctx.refuseNonAdminServerWide;

  function handleDaemonMessage(ws, msg) {
    if (msg.type === "set_update_channel") {
      if (refuseNonAdminServerWide(ws, "set_update_channel", "Only admins can change the update channel.")) return true;
      var channel = msg.channel === "beta" ? "beta" : "stable";
      ctx.setUpdateChannel && ctx.setUpdateChannel(channel);
      return true;
    }

    if (msg.type === "check_update") {
      var updateChannel = ctx.getUpdateChannel ? ctx.getUpdateChannel() : "stable";
      fetchVersion(updateChannel).then(function (latest) {
        if (latest && isNewer(latest, currentVersion)) {
          setLatestVersion(latest);
          // The asking client's settings button reads the reply; the feed's item
          // and the push for every admin come from the core, which collapses the
          // repeat from each client's hourly check into one.
          sendTo(ws, { type: "update_available", version: latest, current: currentVersion });
          var updateText = { title: "Update available", body: "Clagentic: Console v" + latest + " is available" };
          notifyFor(pushModule).notify("update_available", { slug: null, sessionId: null }, {
            push: updateText,
            banner: Object.assign({ version: latest, current: currentVersion }, updateText),
          }, {});
        } else {
          sendTo(ws, { type: "up_to_date", version: currentVersion });
        }
      });
      return true;
    }

    if (msg.type === "update_now") {
      if (!ws._clagenticUser || ws._clagenticUser.role !== "admin") return true;
      send({ type: "update_started", version: getLatestVersion() || "" });
      var _ipc = require("./ipc");
      var _config = require("./config");
      _ipc.sendIPCCommand(_config.socketPath(), { cmd: "update" });
      return true;
    }

    if (msg.type === "process_stats") {
      var sessionCount = sm.sessions.size;
      var processingCount = 0;
      sm.sessions.forEach(function (s) {
        if (s.isProcessing) processingCount++;
      });
      var mem = process.memoryUsage();
      var memAvailMB = readMemAvailableMB();
      // lr-2016fe: the base/admin split here is STRUCTURAL, not a
      // developer-discipline convention, because that convention already
      // failed twice (PR #403 briefly added a session-identifying field
      // with no gate at all; this handler's first fix moved the gate down
      // but still let a future field land in the wrong tier by hand-typing
      // it onto statsResp). PROCESS_STATS_BASE_FIELD_KEYS is the allowlist
      // of what any authenticated caller — admin or not — may receive. The
      // projection loop below is the only place that may populate the
      // response's base-tier keys: it reads only keys named in the
      // allowlist off rawBase, so a field added to rawBase without also
      // adding its key to PROCESS_STATS_BASE_FIELD_KEYS is silently
      // dropped from every response rather than silently shipped
      // (test/ws-process-stats-role-gate-lr-2016fe.test.js asserts the
      // exact base-tier key set). The admin-only
      // diagnostic fields (sourced from sdk.getMemoryStats(), which is
      // daemon-wide — module-scope counters shared across every project's
      // bridge instance, not scoped to this project) are built as a wholly
      // separate named object and merged in only inside the admin branch,
      // so the base object's own shape is never touched by admin-tier work.
      var rawBase = {
        pid: process.pid,
        uptime: process.uptime(),
        memory: {
          rss: mem.rss,
          heapUsed: mem.heapUsed,
          heapTotal: mem.heapTotal,
          external: mem.external,
        },
        sessions: sessionCount,
        processing: processingCount,
        clients: clients.size,
        terminals: tm.list().length,
        memAvailableMB: memAvailMB,
      };
      var baseFields = {};
      for (var pbi = 0; pbi < PROCESS_STATS_BASE_FIELD_KEYS.length; pbi++) {
        var pbKey = PROCESS_STATS_BASE_FIELD_KEYS[pbi];
        baseFields[pbKey] = rawBase[pbKey];
      }
      var statsResp = Object.assign({ type: "process_stats" }, baseFields);
      // The fields below (activeLiveCount, maxConcurrentSessions,
      // activityDivergenceCount, activityDivergenceRecentSamples) are the
      // ones a future author is most likely to enrich with per-session
      // identifying data (that already happened once — see above), so
      // sdk.getMemoryStats() itself is only ever called for an admin.
      if (ws._clagenticUser && ws._clagenticUser.role === "admin") {
        var memStats = (sdk && typeof sdk.getMemoryStats === "function") ? sdk.getMemoryStats() : {};
        var diagnosticFields = {
          activeLiveCount: memStats.activeLiveCount !== undefined ? memStats.activeLiveCount : null,
          maxConcurrentSessions: memStats.maxConcurrentSessions !== undefined ? memStats.maxConcurrentSessions : null,
          activityDivergenceCount: memStats.activityDivergenceCount !== undefined ? memStats.activityDivergenceCount : null,
          activityDivergenceRecentSamples: memStats.activityDivergenceRecentSamples || [],
        };
        Object.assign(statsResp, diagnosticFields);
      }
      sendTo(ws, statsResp);
      return true;
    }

    if (msg.type === "kill_process") {
      // Restrict to admins in multi-user mode — any user could otherwise SIGTERM
      // another user's running claude subprocess (lr-eb1a).
      if (!ws._clagenticUser || ws._clagenticUser.role !== "admin") {
        // lr-93e3c8 (fnd-66af4e, item 7): app-messages.js's client-side
        // `error` handler reads msg.text (addSystemMessage(msg.text, true)),
        // not msg.message -- both admin-gate rejections in this file used
        // to send `message:`, so the frame arrived client-side but rendered
        // as addSystemMessage(undefined, true), effectively swallowed.
        sendTo(ws, { type: "error", text: "Admin access required" });
        return true;
      }
      var pid = msg.pid;
      if (!pid || typeof pid !== "number") return true;
      // Verify target is actually a claude process before killing
      if (!sdk.isClaudeProcess(pid)) {
        console.error("[project] Refused to kill PID " + pid + ": not a claude process");
        sendTo(ws, { type: "error", text: "Process " + pid + " is not a Claude process." });
        return true;
      }
      try {
        process.kill(pid, "SIGTERM");
        console.log("[project] Sent SIGTERM to conflicting Claude process PID " + pid);
        sendTo(ws, { type: "process_killed", pid: pid });
      } catch (e) {
        console.error("[project] Failed to kill PID " + pid + ":", e.message);
        sendTo(ws, { type: "error", text: "Failed to kill process " + pid + ": " + (e.message || e) });
      }
      return true;
    }

    // --- Daemon config / server management (admin-only in multi-user mode) ---
    if (msg.type === "get_daemon_config" || msg.type === "set_keep_awake" ||
        msg.type === "set_image_retention" || keyedSettingFor(msg.type) ||
        msg.type === "shutdown_server" || msg.type === "restart_server" || msg.type === "restart_for_build_update" ||
        msg.type === "build_update_decline") {
      var _wsUser = ws._clagenticUser;
      if (!_wsUser || _wsUser.role !== "admin") {
        // lr-93e3c8 (fnd-66af4e, item 7): app-messages.js's client-side
        // `error` handler reads msg.text (addSystemMessage(msg.text, true)),
        // not msg.message -- both admin-gate rejections in this file used
        // to send `message:`, so the frame arrived client-side but rendered
        // as addSystemMessage(undefined, true), effectively swallowed.
        console.warn("[project-sessions] refused " + msg.type + " in " + slug + ": caller is not an admin");
        sendTo(ws, { type: "error", text: "Admin access required" });
        return true;
      }
    }

    if (msg.type === "get_daemon_config") {
      if (typeof opts.onGetDaemonConfig === "function") {
        // lr-20e71c: ws._clagenticEffectiveProtocol was resolved once at WS-upgrade
        // time (server.js), where X-Forwarded-Proto is still in scope — this
        // per-message dispatch only has ws/msg, not the original req.
        var daemonConfig = opts.onGetDaemonConfig(ws._clagenticEffectiveProtocol);
        sendTo(ws, { type: "daemon_config", config: daemonConfig });
      }
      return true;
    }

    if (msg.type === "set_keep_awake") {
      if (typeof opts.onSetKeepAwake === "function") {
        var kaResult = opts.onSetKeepAwake(msg.value);
        sendTo(ws, { type: "set_keep_awake_result", ok: kaResult.ok, keepAwake: kaResult.keepAwake });
        send({ type: "keep_awake_changed", keepAwake: kaResult.keepAwake });
      }
      return true;
    }

    if (msg.type === "set_image_retention") {
      if (typeof opts.onSetImageRetention === "function") {
        var irResult = opts.onSetImageRetention(msg.days);
        sendTo(ws, { type: "set_image_retention_result", ok: irResult.ok, days: irResult.days });
      }
      return true;
    }

    // The keyed settings: one generic hook pair serves every entry of
    // KEYED_SETTING_MESSAGES. A refused edit is not announced, so it does not
    // tell the other connected clients a value changed when it did not.
    var keyedSetting = keyedSettingFor(msg.type);
    if (keyedSetting) {
      if (typeof opts.onSetSetting === "function") {
        var keyedResult = opts.onSetSetting(keyedSetting.key, msg.value);
        var keyedReply = { type: keyedSetting.result, ok: keyedResult.ok };
        keyedReply[keyedSetting.key] = keyedResult.value;
        if (keyedResult.error !== undefined) keyedReply.error = keyedResult.error;
        sendTo(ws, keyedReply);
        var keyedAnnouncement = keyedResult.ok && typeof opts.onGetSetting === "function" ? opts.onGetSetting(keyedSetting.key) : null;
        if (keyedAnnouncement) send(keyedAnnouncement);
      }
      return true;
    }

    if (msg.type === "shutdown_server") {
      if (typeof opts.onShutdown === "function") {
        sendTo(ws, { type: "shutdown_server_result", ok: true });
        send({ type: "toast", level: "warn", message: "Server is shutting down..." });
        // Small delay so the response has time to reach clients
        setTimeout(function () {
          opts.onShutdown();
        }, 500);
      } else {
        sendTo(ws, { type: "shutdown_server_result", ok: false, error: "Shutdown not supported" });
      }
      return true;
    }

    if (msg.type === "restart_server") {
      if (typeof opts.onRestart === "function") {
        sendTo(ws, { type: "restart_server_result", ok: true });
        send({ type: "toast", level: "info", message: "Server is restarting..." });
        // Small delay so the response has time to reach clients
        setTimeout(function () {
          opts.onRestart();
        }, 500);
      } else {
        sendTo(ws, { type: "restart_server_result", ok: false, error: "Restart not supported" });
      }
      return true;
    }

    // The admin declines the standing build-update offer: it is withdrawn for
    // every admin on every device and stays quiet for the cooldown. The offer's
    // Needs-you row goes through the feed, so nothing is answered here.
    if (msg.type === "build_update_decline") {
      // The decline names the build pair the admin saw (msg.build); the daemon
      // withdraws only the offer that stands for it.
      if (typeof opts.onDeclineBuildUpdate === "function") opts.onDeclineBuildUpdate(typeof msg.build === "string" ? msg.build : null);
      return true;
    }

    // Operator-initiated adoption of an installed-but-not-yet-running build.
    // Same admin gate as restart_server above, but two steps, because this
    // restart ends sessions the operator may not be thinking about. A message
    // without confirmToken only asks for the offer: the reply names both
    // builds, the commits between them and the live sessions and background
    // agents a restart would end, and nothing restarts. The restart is
    // scheduled only by a message carrying the token of an offer the daemon
    // issued, and only if that offer is still true (lib/build-update-restart.js).
    if (msg.type === "restart_for_build_update") {
      if (typeof opts.onRestartForBuildUpdate !== "function") {
        sendTo(ws, { type: "restart_for_build_update_result", requestId: typeof msg.requestId === "string" ? msg.requestId : undefined, ok: false, error: "Restart not supported" });
        return true;
      }
      var buildToken = typeof msg.confirmToken === "string" ? msg.confirmToken : null;
      // Echoed in every result so the client releases only the button that asked.
      var buildRequestId = typeof msg.requestId === "string" && msg.requestId.length <= 64 ? msg.requestId : undefined;
      var buildResult = function (fields) {
        return Object.assign({ type: "restart_for_build_update_result", requestId: buildRequestId }, fields);
      };
      Promise.resolve(opts.onRestartForBuildUpdate(buildToken)).then(function (outcome) {
        if (outcome.status === "not_stale") {
          var nothingToApply = "No newer build is installed, so there is nothing to apply.";
          sendTo(ws, buildResult({ ok: false, error: nothingToApply }));
          sendTo(ws, { type: "error", text: nothingToApply });
        } else if (outcome.status === "confirm") {
          var offer = outcome.offer;
          sendTo(ws, buildResult({ ok: false, needsConfirmation: true }));
          sendTo(ws, {
            type: "diagnostic",
            severity: "warning",
            source: "build-update",
            message: (outcome.note ? outcome.note + "\n" : "") + offer.interruptionText,
            buildUpdate: offer,
            actionable: { label: "Restart now", action: "confirm_build_update_restart" },
          });
        } else {
          // The requester always gets the pending state, including on a repeat
          // request: the offer is withdrawn and one card that does not close on a
          // timer takes its place. A timed toast here vanished before it could be
          // read and left the offer card clickable.
          sendTo(ws, buildResult({ ok: true }));
          sendTo(ws, { type: "diagnostic_retract", source: "build-update" });
          sendTo(ws, composeRestartingNotice());
        }
      }).catch(function (e) {
        console.error("[project] restart_for_build_update failed:", e && e.message ? e.message : e);
        sendTo(ws, buildResult({ ok: false, error: "Could not prepare the restart offer" }));
        sendTo(ws, { type: "error", text: "Could not prepare the restart offer. Nothing was restarted." });
      });
      return true;
    }

    return false;
  }

  return { handleDaemonMessage: handleDaemonMessage };
}

module.exports = {
  attachDaemonSettings: attachDaemonSettings,
  PROCESS_STATS_BASE_FIELD_KEYS: PROCESS_STATS_BASE_FIELD_KEYS,
};
