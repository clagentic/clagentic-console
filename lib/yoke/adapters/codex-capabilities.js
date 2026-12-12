"use strict";

// What a Codex session can do: the declaration the Codex adapter registers and
// the capabilities its init advertises. Every key is one of the YOKE
// capability ledger (lib/yoke/interface.js). A Codex thread is resumed and
// forked through the app-server; it has no thinking budget, file checkpoints,
// beta switches or subagents, and no permission modes beyond the approval
// policy Codex owns, so those are declared off and the UI shows them disabled.
//
// steering is declared on and narrowed by the adapter's init to what the running
// app-server answers to a probe of turn/steer (never to its version).
//
// A thread is listed, renamed, archived and deleted through the app-server
// (thread/list, thread/name/set, thread/archive, thread/delete). The schema has
// no thread pin, so there is no pin capability and Favorites stays the console's.
// Only a name the operator chose is sent to Codex: the console's first-line title
// is a placeholder (provisionalTitleSync off). A thread the console did not
// start is listed but not imported: the console has no reader of a Codex
// thread's history yet (sessionImport off).
//
// Rewind is a fork: the session moves to a copy of its thread cut before the
// target (thread/fork with lastTurnId), and the source thread is never changed,
// so no turn another writer appends can be lost. rollback, an in-place rewind of
// the thread, is not offered: thread/rollback was removed from the supported
// releases and thread/revert, its replacement, takes no expected-state argument.

function codexCapabilities() {
  return {
    thinking: false,
    betas: false,
    effort: true,
    rewind: true,
    fork: true,
    rollback: false,
    sessionResume: true,
    sessionList: true,
    sessionRename: true,
    sessionArchive: true,
    sessionDelete: true,
    sessionImport: false,
    provisionalTitleSync: false,
    promptSuggestions: true,
    elicitation: true,
    fileCheckpointing: false,
    contextCompacting: false,
    mcpPanel: true,
    backgroundTasks: false,
    mcpRuntime: false,
    extensibility: false,
    steering: true,
    agentInjection: false,
    queuedMessageCancel: false,
    executionPolicy: true,
    toolPolicy: ["ask", "allow-all"],
    permissionModes: [],
    additiveSettings: false,
    effortLevels: ["minimal", "low", "medium", "high", "xhigh"],
    costReporting: false,
    rateLimitScheduling: false,
    modelFamilyAliases: false,
    terminalOnlyCommands: [],
  };
}

module.exports = { codexCapabilities: codexCapabilities };
