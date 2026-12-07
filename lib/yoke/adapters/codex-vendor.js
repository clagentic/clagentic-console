// Registers the Codex vendor with the YOKE registry. Kept apart from codex.js so
// that asking the registry which agents exist does not load the adapter; it is
// required only when an adapter is actually created.

var registry = require("../registry");
var authChecks = require("../auth-checks");
var codexBinary = require("../codex-binary");
var codexCapabilities = require("./codex-capabilities").codexCapabilities;

// The console ships no Codex: the agent is installed when the user's own Codex
// resolves and is new enough. When it does not, the picker shows the reason
// (not installed, too old, an override that points nowhere) and, when one is
// usable, which binary and version will run.
function probeCodexInstalled() {
  return codexBinary.describe(codexBinary.resolveCached());
}

registry.register({
  id: "codex",
  displayName: "Codex",
  icon: "/codex-avatar.png",
  resumeCommand: "codex resume {sessionId}",
  usage: { href: "https://chatgpt.com/admin/usage", title: "Check usage on ChatGPT" },
  accentColor: "#10a37f",
  priority: 20,
  binaryNames: ["codex"],
  probeInstalled: probeCodexInstalled,
  recheck: codexBinary.invalidate,
  checkAuth: authChecks.checkCodexAuth,
  installHint: "Install the Codex CLI (npm install -g @openai/codex), then sign in.",
  loginCommand: "codex login --device-auth",
  // Device authorization: a short URL, and a one-time code the agent displays
  // for the user to type on that page. Nothing is pasted back into the terminal.
  loginPatterns: {
    url: "https:\\/\\/[^\\s'\"\\]>)}{]+",
    userCode: "one-time code[\\s\\S]{0,160}?\\s+([A-Z0-9]{4,}(?:-[A-Z0-9]{3,})+)",
  },
  // Under per-user isolation one app-server runs per mapped Linux account,
  // started through the shared as-account helper (os-users.js asUser).
  osUsersSupported: true,
  needsRuntimeEnv: true,
  perProjectRuntime: true,
  activityTokens: true,
  ownedEnvNames: ["OPENAI_API_KEY", "OPENAI_BASE_URL"],
  credentialGroups: [{ id: "openai-endpoint", envNames: ["OPENAI_API_KEY", "OPENAI_BASE_URL"] }],
  nativeInstructionFiles: ["AGENTS.md"],
  interruptMessage: "■ Conversation interrupted - tell the model what to do differently.",
  // Rewinding a Codex thread in place is not offered yet.
  capabilityReasons: {
    rewind: "Rewind is not available for Codex sessions yet",
    rollback: "Rewind is not available for Codex sessions yet",
    steering: "This Codex cannot take a message while it is working",
  },
  capabilities: codexCapabilities(),
  createAdapter: function(opts) { return require("./codex").createCodexAdapter(opts); },
});
