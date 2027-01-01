// Registers the Claude Code vendor with the YOKE registry.
//
// Kept apart from claude.js on purpose: that module does work when it is first
// loaded (it opens up the package directory for OS-user workers), so merely
// asking the registry which agents exist must not load it. The adapter module is
// required only when an adapter is actually created.

var registry = require("../registry");
var authChecks = require("../auth-checks");
var providerCredentials = require("../provider-credentials");
var claudeFeatures = require("./claude-features");
var claudeSettingsEnv = require("../../claude-settings-env");
var claudeBinary = require("../claude-binary");
var claudeCapabilities =require("./claude-capabilities").claudeCapabilities;

// The provider variables are Claude Code's, read after its settings file's env
// block is applied; so the classification is declared here, by the agent that
// reads them.
// osUsers: the daemon reads no settings file for another account's session.
function effectiveRuntimeEnv(env, osUsers) {
  return claudeSettingsEnv.applyUserSettingsEnv(env || {}, { osUsers: !!osUsers });
}

// The daemon's own check uses the resolver that picks the binary the console
// runs (CLAUDE_CODE_PATH first), so a host with claude only there is installed.
// An OS account is looked up as that account: CLAUDE_CODE_PATH is the daemon's
// environment and the worker resolves under its own.
function probeClaudeInstalled(ctx) {
  if (ctx.linuxUser) return ctx.lookupBinary("claude");
  return !!claudeBinary.findInstalledClaudeBinary();
}

registry.register({
  id: "claude",
  displayName: "Claude Code",
  icon: "/claude-code-avatar.png",
  resumeCommand: "claude --resume {sessionId}",
  usage: { href: "https://claude.ai/settings/usage", title: "Check usage on claude.ai" },
  accentColor: "#cc785c",
  priority: 10,
  binaryNames: ["claude"],
  probeInstalled: probeClaudeInstalled,
  checkAuth: authChecks.checkClaudeAuth,
  effectiveRuntimeEnv: effectiveRuntimeEnv,
  installHint: "Install Claude Code (npm install -g @anthropic-ai/claude-code), then sign in.",
  loginCommand: "claude auth login",
  // The login prints a sign-in URL and then asks for the code the sign-in
  // page shows.
  loginPatterns: {
    url: "https:\\/\\/[^\\s'\"\\]>)}{]+",
    codePrompt: "[Pp]aste code here",
  },
  osUsersSupported: true,
  needsRuntimeEnv: false,
  perProjectRuntime: false,
  activityTokens: false,
  ownedEnvNames: claudeFeatures.OTHER_LOGIN_ENV_NAMES,
  optionalFeatures: claudeFeatures.FEATURES,
  ownedEnvPrefixes: providerCredentials.allCredentialPrefixes(),
  credentialGroups: providerCredentials.CREDENTIAL_GROUPS,
  nativeInstructionFiles: ["CLAUDE.md"],
  interruptMessage: "Interrupted · What should Claude do instead?",
  capabilities: claudeCapabilities(),
  createAdapter: function(opts) { return require("./claude").createClaudeAdapter(opts); },
});
