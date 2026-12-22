var fs = require("fs");
var path = require("path");
var fileScope = require("./project-file-scope");
var projectGit = require("./project-git");
var claudeSettingsEnv = require("./claude-settings-env");
var idleCompaction = require("./idle-compaction-setting");
var runtimeEnv = require("./runtime-env");
var { REAL_HOME } = require("./config");
var { createProjectSettingsGate } = require("./project-settings-gate");

// Settings that act on the whole machine (not on this project), so the
// per-user projectSettings permission is not enough: administrators only.
var ADMIN_ONLY_TYPES = {
  read_global_claude_md: true,
  write_global_claude_md: true,
  get_shared_env: true,
  set_shared_env: true,
};

/**
 * Attach filesystem-related message handlers to a project context.
 *
 * ctx fields:
 *   cwd, slug, osUsers
 *   sm (session manager)
 *   send, sendTo
 *   getOsUserInfoForWs (function)
 *   startFileWatch, stopFileWatch, startDirWatch (from _fileWatch; take the ws first)
 *   usersModule, projectAccess (lib/project-access.js resolver), fsAsUser
 *   validateEnvString (function)
 *   envSlug (slug whose environment text is read and written; a worktree's parent), getEnvOwnerId (function)
 *   opts (for onGetProjectEnv, onSetProjectEnv, onGetSharedEnv, onSetSharedEnv callbacks)
 *   fileAccess           from project-file-scope.createFileAccess
 *   IGNORED_DIRS, IMAGE_EXTS (constants)
 *
 * The slug every handler acts on is ctx.slug: the per-message gate in
 * project.js has already authorized it. A slug carried in a message is never
 * used.
 */
function attachFilesystem(ctx) {
  var cwd = ctx.cwd;
  var slug = ctx.slug;
  var osUsers = ctx.osUsers;
  var sm = ctx.sm;
  var send = ctx.send;
  var sendTo = ctx.sendTo;
  var getOsUserInfoForWs = ctx.getOsUserInfoForWs;
  var startFileWatch = ctx.startFileWatch;
  var stopFileWatch = ctx.stopFileWatch;
  var startDirWatch = ctx.startDirWatch;
  var usersModule = ctx.usersModule;
  var projectAccess = ctx.projectAccess;
  var fsAsUser = ctx.fsAsUser;
  var validateEnvString = ctx.validateEnvString;
  // The project's environment text lives on the project it is saved for: a
  // worktree reads and writes its parent's.
  var envSlug = ctx.envSlug || slug;
  var getEnvOwnerId = ctx.getEnvOwnerId || function () { return null; };
  var opts = ctx.opts;
  var IGNORED_DIRS = ctx.IGNORED_DIRS;
  var IMAGE_EXTS = ctx.IMAGE_EXTS;
  var fileAccess = ctx.fileAccess;
  var settingsGate = createProjectSettingsGate({
    projectAccess: projectAccess, usersModule: usersModule, osUsers: osUsers, sendTo: sendTo,
  });

  // Names a Settings text sets that the daemon user's Claude settings file
  // sets too; the file wins at the runtime, so the editor says so. The one file
  // is located from the daemon's own environment (claude-settings-env.js), never
  // from the text, and os-users mode reads none. configDirNote tells the editor
  // to say the check covers that file only when the text sets CLAUDE_CONFIG_DIR.
  function shadowInfoFor(text) {
    return {
      shadowedKeys: claudeSettingsEnv.shadowedKeys(text, { homeDir: REAL_HOME, osUsers: !!osUsers }),
      shadowConfigDirNote: claudeSettingsEnv.setsConfigDir(text),
    };
  }

  // In multi-user mode the project's environment text applies to the project
  // owner's sessions (lib/runtime-env.js projectEnvApplies), so only the owner
  // or an administrator may read or change it: anyone else would be writing
  // variables into the owner's runtime. Single-user mode has one owner.
  function mayManageProjectEnv(ws) {
    var multiUser = typeof projectAccess.isMultiUser === "function" ? projectAccess.isMultiUser() : true;
    if (!multiUser) return true;
    var user = ws._clagenticUser;
    if (!user) return false;
    if (user.role === "admin") return true;
    var ownerId = getEnvOwnerId();
    return !!ownerId && user.id === ownerId;
  }

  // The file policy applies to every fs_* message except fs_unwatch, which
  // only releases what the connection already holds.
  function isFileMessage(type) {
    return typeof type === "string" && type.indexOf("fs_") === 0 && type !== "fs_unwatch";
  }

  // Run read-only git inside the project, in os-users mode as the account of
  // the person on this connection (see project-git.js). Throws when that person
  // has no usable account; the connection was authorized before this handler ran.
  function gitFor(ws, args) {
    var account = osUsers ? getOsUserInfoForWs(ws) : null;
    return projectGit.runGit(args, { cwd: cwd, osUsers: osUsers, account: account });
  }

  function handleFilesystemMessage(ws, msg) {
    // --- Settings that act beyond this project: administrators only ---
    if (typeof msg.type === "string" && ADMIN_ONLY_TYPES[msg.type] === true) {
      if (!projectAccess.isAdmin(ws._clagenticUser, projectAccess.authOf(ws))) {
        console.warn("[project-filesystem] refused " + msg.type + " in " + slug + ": caller is not an admin");
        sendTo(ws, { type: "error", text: "Admin access required" });
        return true;
      }
    }

    // --- File policy gate (fileBrowser permission, OS identity) ---
    if (isFileMessage(msg.type)) {
      var fileError = fileAccess.authorize(ws);
      if (fileError) {
        sendTo(ws, { type: msg.type + "_result", path: msg.path, error: fileError });
        return true;
      }
    }

    // --- fs_list ---
    if (msg.type === "fs_list") {
      var fsListUserInfo = getOsUserInfoForWs(ws);
      var fsDir = fileScope.resolveReadPath(cwd, msg.path || ".", fsListUserInfo);
      if (!fsDir) {
        sendTo(ws, { type: "fs_list_result", path: msg.path, entries: [], error: "Access denied" });
        return true;
      }
      try {
        var entries = [];
        var items = fileAccess.listDir(ws, fsDir);
        for (var fi = 0; fi < items.length; fi++) {
          var item = items[fi];
          if (item.isDir && IGNORED_DIRS.has(item.name)) continue;
          entries.push({
            name: item.name,
            type: item.isDir ? "dir" : "file",
            path: path.relative(cwd, path.join(fsDir, item.name)).split(path.sep).join("/"),
          });
        }
        sendTo(ws, { type: "fs_list_result", path: msg.path || ".", entries: entries });
        // Auto-watch the directory for changes
        startDirWatch(ws, msg.path || ".");
      } catch (e) {
        sendTo(ws, { type: "fs_list_result", path: msg.path, entries: [], error: e.message });
      }
      return true;
    }

    // --- fs_search ---
    if (msg.type === "fs_search") {
      var query = (typeof msg.query === "string" ? msg.query : "").trim().toLowerCase();
      if (!query) {
        sendTo(ws, { type: "fs_search_result", query: msg.query, entries: [] });
        return true;
      }
      try {
        var searchResults = [];
        var MAX_RESULTS = 50;

        function walkDir(dir, relPrefix) {
          if (searchResults.length >= MAX_RESULTS) return;
          var items;
          try {
            items = fileAccess.listDir(ws, dir);
          } catch (e) { return; }
          for (var i = 0; i < items.length; i++) {
            if (searchResults.length >= MAX_RESULTS) return;
            var it = items[i];
            if (it.isDir && IGNORED_DIRS.has(it.name)) continue;
            var rel = relPrefix ? relPrefix + "/" + it.name : it.name;
            if (it.name.toLowerCase().indexOf(query) !== -1) {
              searchResults.push({ name: it.name, type: it.isDir ? "dir" : "file", path: rel });
            }
            if (it.isDir) {
              walkDir(path.join(dir, it.name), rel);
            }
          }
        }

        walkDir(cwd, "");
        sendTo(ws, { type: "fs_search_result", query: msg.query, entries: searchResults });
      } catch (e) {
        sendTo(ws, { type: "fs_search_result", query: msg.query, entries: [], error: e.message });
      }
      return true;
    }

    // --- fs_read ---
    if (msg.type === "fs_read") {
      var fsReadUserInfo = getOsUserInfoForWs(ws);
      var fsFile = fileScope.resolveReadPath(cwd, msg.path, fsReadUserInfo);
      if (!fsFile) {
        sendTo(ws, { type: "fs_read_result", path: msg.path, error: "Access denied" });
        return true;
      }
      try {
        var readResult = fileAccess.readFile(ws, fsFile);
        if (readResult.kind === "too_large") {
          sendTo(ws, { type: "fs_read_result", path: msg.path, binary: true, size: readResult.size, error: "File too large (" + (readResult.size / 1024 / 1024).toFixed(1) + " MB)" });
        } else if (readResult.kind === "binary") {
          var result = { type: "fs_read_result", path: msg.path, binary: true, size: readResult.size };
          if (IMAGE_EXTS.has(readResult.ext)) result.imageUrl = "api/file?path=" + encodeURIComponent(msg.path);
          sendTo(ws, result);
        } else {
          sendTo(ws, { type: "fs_read_result", path: msg.path, content: readResult.content, size: readResult.size });
        }
      } catch (e) {
        sendTo(ws, { type: "fs_read_result", path: msg.path, error: e.message });
      }
      return true;
    }

    // --- fs_write ---
    if (msg.type === "fs_write") {
      var fsWriteFile = fileScope.resolveProjectPath(cwd, msg.path, getOsUserInfoForWs(ws));
      if (!fsWriteFile) {
        sendTo(ws, { type: "fs_write_result", path: msg.path, ok: false, error: "Access denied" });
        return true;
      }
      try {
        var fsWriteUserInfo = getOsUserInfoForWs(ws);
        if (fsWriteUserInfo) {
          fsAsUser("write", { file: fsWriteFile, content: msg.content || "" }, fsWriteUserInfo);
        } else {
          fs.writeFileSync(fsWriteFile, msg.content || "", "utf8");
        }
        sendTo(ws, { type: "fs_write_result", path: msg.path, ok: true });
      } catch (e) {
        sendTo(ws, { type: "fs_write_result", path: msg.path, ok: false, error: e.message });
      }
      return true;
    }

    // --- Project settings permission gate ---
    if (msg.type === "get_project_env" || msg.type === "set_project_env" ||
        msg.type === "transfer_project_owner") {
      if (settingsGate.refuse(ws, msg.type, slug)) return true;
    }

    // --- Project environment variables ---
    if (msg.type === "get_project_env") {
      var envrc = "";
      var hasEnvrc = false;
      var canManageEnv = mayManageProjectEnv(ws);
      var envMultiUser = typeof projectAccess.isMultiUser === "function" ? projectAccess.isMultiUser() : true;
      if (canManageEnv && typeof opts.onGetProjectEnv === "function") {
        var envResult = opts.onGetProjectEnv(envSlug);
        envrc = envResult.envrc || "";
      }
      try {
        var envrcPath = path.join(cwd, ".envrc");
        hasEnvrc = fs.existsSync(envrcPath);
      } catch (e) {}
      // appliesTo tells the Settings page whom the text reaches; canEdit that
      // this user may see and change it. No value goes to a user who may not.
      sendTo(ws, Object.assign({
        type: "project_env_result", slug: slug, envrc: envrc, hasEnvrc: hasEnvrc,
        appliesTo: envMultiUser ? "owner" : "everyone", canEdit: canManageEnv,
      }, canManageEnv ? shadowInfoFor(envrc) : { shadowedKeys: [] }));
      return true;
    }

    if (msg.type === "set_project_env") {
      if (typeof opts.onSetProjectEnv === "function") {
        if (!mayManageProjectEnv(ws)) {
          sendTo(ws, { type: "set_project_env_result", ok: false, slug: slug, error: "Only the project owner or an administrator can change this project's environment variables" });
          return true;
        }
        if (msg.envrc != null && typeof msg.envrc !== "string") {
          sendTo(ws, { type: "set_project_env_result", ok: false, slug: slug, error: "Invalid value" });
          return true;
        }
        var envText = msg.envrc || "";
        var envError = validateEnvString(envText);
        if (envError) {
          sendTo(ws, { type: "set_project_env_result", ok: false, slug: slug, error: envError });
          return true;
        }
        var setResult = opts.onSetProjectEnv(envSlug, envText);
        sendTo(ws, Object.assign({ type: "set_project_env_result", ok: setResult.ok, slug: slug, error: setResult.error }, setResult.ok ? shadowInfoFor(envText) : { shadowedKeys: [] }));
      } else {
        sendTo(ws, { type: "set_project_env_result", ok: false, error: "Not supported" });
      }
      return true;
    }

    // --- Claude idleCompaction user setting ---
    // Acts on the requesting account's own settings file. Without OS-level
    // isolation every user shares the daemon account's one file, so changing it
    // is an administrator action there; reading is open.
    if (msg.type === "get_idle_compaction" || msg.type === "set_idle_compaction") {
      var isSet = msg.type === "set_idle_compaction";
      var resultType = isSet ? "set_idle_compaction_result" : "idle_compaction_result";
      var icMultiUser = typeof projectAccess.isMultiUser === "function" ? projectAccess.isMultiUser() : true;
      if (isSet && icMultiUser && !osUsers && !projectAccess.isAdmin(ws._clagenticUser, projectAccess.authOf(ws))) {
        sendTo(ws, { type: resultType, ok: false, error: "Only an administrator can change the shared Claude settings file" });
        return true;
      }
      var icOpts;
      try {
        icOpts = { osUsers: !!osUsers, osUserInfo: getOsUserInfoForWs(ws), homeDir: REAL_HOME };
      } catch (e) {
        // A refused identity is answered with its named reason; no settings
        // file is read or written for it.
        sendTo(ws, { type: resultType, ok: false, error: e.message });
        return true;
      }
      var icPending = isSet
        ? idleCompaction.applyForOwner("write", msg.value, icOpts)
        : idleCompaction.applyForOwner("read", null, icOpts);
      icPending.then(function (icResult) {
        sendTo(ws, { type: resultType, ok: icResult.ok, value: icResult.value, error: icResult.error });
      });
      return true;
    }

    // --- Global CLAUDE.md ---
    if (msg.type === "read_global_claude_md") {
      var globalMdPath = path.join(require("./config").REAL_HOME, ".claude", "CLAUDE.md");
      try {
        var globalMdContent = fs.readFileSync(globalMdPath, "utf8");
        sendTo(ws, { type: "global_claude_md_result", content: globalMdContent });
      } catch (e) {
        sendTo(ws, { type: "global_claude_md_result", error: e.message });
      }
      return true;
    }

    if (msg.type === "write_global_claude_md") {
      var globalMdDir = path.join(require("./config").REAL_HOME, ".claude");
      var globalMdWritePath = path.join(globalMdDir, "CLAUDE.md");
      try {
        if (!fs.existsSync(globalMdDir)) {
          fs.mkdirSync(globalMdDir, { recursive: true });
        }
        fs.writeFileSync(globalMdWritePath, msg.content || "", "utf8");
        sendTo(ws, { type: "write_global_claude_md_result", ok: true });
      } catch (e) {
        sendTo(ws, { type: "write_global_claude_md_result", ok: false, error: e.message });
      }
      return true;
    }

    // --- Shared environment variables ---
    if (msg.type === "get_shared_env") {
      var sharedEnvrc = "";
      if (typeof opts.onGetSharedEnv === "function") {
        var sharedResult = opts.onGetSharedEnv();
        sharedEnvrc = sharedResult.envrc || "";
      }
      sendTo(ws, Object.assign({ type: "shared_env_result", envrc: sharedEnvrc }, shadowInfoFor(sharedEnvrc)));
      return true;
    }

    if (msg.type === "set_shared_env") {
      if (typeof opts.onSetSharedEnv === "function") {
        if (msg.envrc != null && typeof msg.envrc !== "string") {
          sendTo(ws, { type: "set_shared_env_result", ok: false, error: "Invalid value" });
          return true;
        }
        var sharedEnvError = validateEnvString(msg.envrc || "");
        if (sharedEnvError) {
          sendTo(ws, { type: "set_shared_env_result", ok: false, error: sharedEnvError });
          return true;
        }
        var sharedSetResult = opts.onSetSharedEnv(msg.envrc || "");
        sendTo(ws, Object.assign({ type: "set_shared_env_result", ok: sharedSetResult.ok, error: sharedSetResult.error }, sharedSetResult.ok ? shadowInfoFor(msg.envrc || "") : { shadowedKeys: [] }));
      } else {
        sendTo(ws, { type: "set_shared_env_result", ok: false, error: "Not supported" });
      }
      return true;
    }

    // --- File watcher ---
    if (msg.type === "fs_watch") {
      if (msg.path) startFileWatch(ws, msg.path);
      return true;
    }

    if (msg.type === "fs_unwatch") {
      stopFileWatch(ws);
      return true;
    }

    // --- File edit history ---
    if (msg.type === "fs_file_history") {
      var histPath = msg.path;
      if (!histPath) {
        sendTo(ws, { type: "fs_file_history_result", path: histPath, entries: [] });
        return true;
      }
      var histRelPath = fileScope.resolveGitPath(cwd, histPath);
      if (!histRelPath) {
        sendTo(ws, { type: "fs_file_history_result", path: histPath, entries: [], error: "Access denied" });
        return true;
      }
      var absHistPath = path.resolve(cwd, histRelPath);
      var entries = [];

      // Collect session edits.
      // lr-2ea2a7: reads full history via a streaming disk scan
      // (sm.readSessionHistoryFromDisk) instead of session.history — the
      // heap array is now a bounded tail window and would silently miss
      // edits older than the trim point for a long-running session. The
      // disk read does not call loadSessionHistory() and does not mutate
      // session.history/_historyLoaded/LRU state.
      sm.sessions.forEach(function (session) {
        // Edits made in a session the caller cannot read stay unseen.
        if (!projectAccess.canReadSession(ws._clagenticUser, session, projectAccess.authOf(ws))) return;
        var sessionLocalId = session.localId;
        var sessionTitle = session.title || "Untitled";
        var history = sm.readSessionHistoryFromDisk(session);
        var histLen = history.length || 1;

        for (var hi = 0; hi < history.length; hi++) {
          var entry = history[hi];
          if (entry.type !== "tool_executing") continue;
          if (entry.name !== "Edit" && entry.name !== "Write") continue;
          if (!entry.input || !entry.input.file_path) continue;
          if (entry.input.file_path !== absHistPath) continue;

          // Find parent assistant UUID + message snippet by scanning backwards
          var assistantUuid = null;
          var uuidIndex = -1;
          for (var hj = hi - 1; hj >= 0; hj--) {
            if (history[hj].type === "message_uuid" && history[hj].messageType === "assistant") {
              assistantUuid = history[hj].uuid;
              uuidIndex = hj;
              break;
            }
          }

          // Find user prompt by scanning backwards from the assistant uuid
          var messageSnippet = "";
          var searchFrom = uuidIndex >= 0 ? uuidIndex : hi;
          for (var hk = searchFrom - 1; hk >= 0; hk--) {
            if (history[hk].type === "user_message" && history[hk].text) {
              messageSnippet = history[hk].text.trim().substring(0, 100);
              break;
            }
          }

          // Collect Claude's explanation: scan backwards from tool_executing
          // to find the nearest delta text block (skipping tool_start).
          // If no delta found immediately before this tool, scan past
          // intervening tool blocks to find the last delta text within
          // the same assistant turn.
          var assistantSnippet = "";
          var deltaChunks = [];
          for (var hd = hi - 1; hd >= 0; hd--) {
            var hEntry = history[hd];
            if (hEntry.type === "tool_start") continue;
            if (hEntry.type === "delta" && hEntry.text) {
              deltaChunks.unshift(hEntry.text);
            } else {
              break;
            }
          }
          if (deltaChunks.length === 0) {
            // No delta immediately before; scan past tool blocks
            // to find the nearest preceding delta in the same turn
            for (var hd2 = hi - 1; hd2 >= 0; hd2--) {
              var hEntry2 = history[hd2];
              if (hEntry2.type === "tool_start" || hEntry2.type === "tool_executing" || hEntry2.type === "tool_result") continue;
              if (hEntry2.type === "delta" && hEntry2.text) {
                // Found a delta before an earlier tool in the same turn.
                // Collect this contiguous block of deltas.
                for (var hd3 = hd2; hd3 >= 0; hd3--) {
                  var hEntry3 = history[hd3];
                  if (hEntry3.type === "tool_start") continue;
                  if (hEntry3.type === "delta" && hEntry3.text) {
                    deltaChunks.unshift(hEntry3.text);
                  } else {
                    break;
                  }
                }
                break;
              } else {
                // Hit message_uuid, user_message, etc. Stop.
                break;
              }
            }
          }
          assistantSnippet = deltaChunks.join("").trim().substring(0, 150);

          // Approximate timestamp: interpolate between session creation and last activity
          var tStart = session.createdAt || 0;
          var tEnd = session.lastActivity || tStart;
          var ts = tStart + Math.floor((hi / histLen) * (tEnd - tStart));

          var editRecord = {
            source: "session",
            timestamp: ts,
            sessionLocalId: sessionLocalId,
            sessionTitle: sessionTitle,
            assistantUuid: assistantUuid,
            toolId: entry.id,
            messageSnippet: messageSnippet,
            assistantSnippet: assistantSnippet,
            toolName: entry.name,
          };

          if (entry.name === "Edit") {
            editRecord.old_string = entry.input.old_string || "";
            editRecord.new_string = entry.input.new_string || "";
          } else {
            editRecord.isFullWrite = true;
          }

          entries.push(editRecord);
        }
      });

      // Collect git commits
      var gitError;
      try {
        // Each commit is a \x01-led header line followed by its name-status
        // line. --follow reports the file under the name it had at that
        // commit, which differs from the current path across a rename.
        var gitLog = gitFor(ws, ["log", "--format=%x01%H|%P|%at|%an|%s", "--name-status", "--relative", "--follow", "--", histRelPath]);
        var gitLines = gitLog.split("\n");
        var gitEntry = null;
        for (var gi = 0; gi < gitLines.length; gi++) {
          var gitLine = gitLines[gi];
          if (gitLine.charAt(0) === "\x01") {
            var parts = gitLine.slice(1).split("|");
            gitEntry = null;
            if (parts.length < 5) continue;
            gitEntry = {
              source: "git",
              hash: parts[0],
              // First parent only; empty for a root commit. The compare view
              // fetches the file at this hash for its "before" side.
              parent: parts[1].split(" ")[0],
              timestamp: parseInt(parts[2], 10) * 1000,
              author: parts[3],
              message: parts.slice(4).join("|"),
            };
            entries.push(gitEntry);
          } else if (gitEntry && gitLine && gitEntry.path === undefined) {
            // "M\tpath", or "R100\told\tnew" for the commit that renamed it.
            // A path git quoted (unusual characters) is left unset and the
            // client falls back to the open file's path.
            var cols = gitLine.split("\t");
            var isRename = cols[0].charAt(0) === "R" && cols.length >= 3;
            var atCommit = isRename ? cols[2] : cols[1];
            if (atCommit && atCommit.charAt(0) !== "\"" && cols[1].charAt(0) !== "\"") {
              gitEntry.path = atCommit;
              gitEntry.parentPath = cols[1];
            }
          }
        }
      } catch (e) {
        // No repository, or one without a commit, has no history to show.
        if (!projectGit.hasNoRepository(cwd) && !projectGit.hasNoCommits(e)) gitError = projectGit.failureText(e);
      }

      // Sort by timestamp descending (newest first)
      entries.sort(function (a, b) { return b.timestamp - a.timestamp; });

      sendTo(ws, { type: "fs_file_history_result", path: histPath, entries: entries, gitError: gitError });
      return true;
    }

    // --- Git diff for file history ---
    if (msg.type === "fs_git_diff") {
      var diffPath = msg.path;
      var hash = msg.hash;
      var hash2 = msg.hash2 || null;
      if (!diffPath || !hash) {
        sendTo(ws, { type: "fs_git_diff_result", hash: hash, path: diffPath, diff: "", error: "Missing params" });
        return true;
      }
      // A revision is an object name, never anything git could read as an option.
      var diffRelPath = fileScope.resolveGitPath(cwd, diffPath);
      if (!projectGit.isCommitHash(hash) || (hash2 && !projectGit.isCommitHash(hash2)) || !diffRelPath) {
        sendTo(ws, { type: "fs_git_diff_result", hash: hash, hash2: hash2, path: diffPath, diff: "", error: "Invalid params" });
        return true;
      }
      try {
        var diff;
        if (hash2) {
          diff = gitFor(ws, ["diff", hash, hash2, "--", diffRelPath]);
        } else {
          diff = gitFor(ws, ["show", hash, "--format=", "--", diffRelPath]);
        }
        sendTo(ws, { type: "fs_git_diff_result", hash: hash, hash2: hash2, path: diffPath, diff: diff || "" });
      } catch (e) {
        sendTo(ws, { type: "fs_git_diff_result", hash: hash, hash2: hash2, path: diffPath, diff: "", error: projectGit.failureText(e) });
      }
      return true;
    }

    // --- File content at a git commit ---
    if (msg.type === "fs_file_at") {
      var atPath = msg.path;
      var atHash = msg.hash;
      if (!atPath || !atHash) {
        sendTo(ws, { type: "fs_file_at_result", hash: atHash, path: atPath, content: "", error: "Missing params" });
        return true;
      }
      // git show wants hash:repo-relative-path
      var atRelPath = fileScope.resolveGitPath(cwd, atPath);
      if (!projectGit.isCommitHash(atHash) || !atRelPath) {
        sendTo(ws, { type: "fs_file_at_result", hash: atHash, path: atPath, content: "", error: "Invalid params" });
        return true;
      }
      try {
        var content = gitFor(ws, ["show", atHash + ":" + atRelPath]);
        sendTo(ws, { type: "fs_file_at_result", hash: atHash, path: atPath, content: content });
      } catch (e) {
        sendTo(ws, { type: "fs_file_at_result", hash: atHash, path: atPath, content: "", error: projectGit.failureText(e) });
      }
      return true;
    }

    return false;
  }

  return {
    handleFilesystemMessage: handleFilesystemMessage,
  };
}

module.exports = { attachFilesystem: attachFilesystem };
