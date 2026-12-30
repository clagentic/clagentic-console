// A stand-in for @anthropic-ai/claude-agent-sdk, loaded by a real
// claude-worker.js process in test/claude-worker-process.test.js (see
// register.mjs). Its Query has the control surface the real 0.3.x Query has
// and none it lacks: applyFlagSettings and setPermissionMode, and no
// setEffort. Every control call is reported back as a fake_probe event on the
// query's stream, which the worker forwards to the test over its channel.
//
// A user message whose text is "ask" makes the query ask its canUseTool
// callback for permission, carrying the presentation hints an SDK ask can
// carry, and report the answer it got.

export function query({ prompt, options }) {
  // The real SDK hands the Claude Code subprocess options.env when it is set
  // and REPLACES the inherited environment with it; without it the subprocess
  // inherits process.env. This is the environment that subprocess would get.
  const effectiveEnv = options.env === undefined ? { ...process.env } : { ...options.env };
  globalThis.__fakeAgentSdkQueries = globalThis.__fakeAgentSdkQueries || [];
  const record = {
    env: effectiveEnv,
    hasEnvOption: options.env !== undefined,
    cwd: options.cwd,
    model: options.model,
    // The options the SDK was called with: they decide the CLI's argv.
    options: options,
    // Every user message the query was handed, as the SDK received it.
    messages: [],
  };
  globalThis.__fakeAgentSdkQueries.push(record);

  const events = [];
  // A user message "auth-error" makes the stream fail the way a rejected
  // credential does, with the text the classifier looks for.
  let failure = null;
  let wake = null;
  let closed = false;
  function emit(event) {
    events.push(event);
    if (wake) {
      const w = wake;
      wake = null;
      w();
    }
  }

  (async function readPrompt() {
    for await (const message of prompt) {
      record.messages.push(message);
      emit({ type: "fake_probe", call: "message", message });
      const parts = message && message.message && message.message.content;
      const text = Array.isArray(parts) && parts[0] ? parts[0].text : "";
      // A title request: answer it so the caller's loop ends.
      if (typeof text === "string" && text.indexOf("Below is a conversation") === 0) {
        emit({ type: "result", subtype: "success" });
        continue;
      }
      if (text === "auth-error") {
        failure = new Error("Authentication failed: the provider rejected the credentials");
        if (wake) {
          const w = wake;
          wake = null;
          w();
        }
        continue;
      }
      // "done" ends the stream, as a turn's end does, so the query finishes.
      if (text === "done") {
        closed = true;
        if (wake) {
          const w = wake;
          wake = null;
          w();
        }
        continue;
      }
      // "child" starts a long-running process the way the SDK starts its CLI:
      // through the spawn hook the host handed it.
      if (text === "child") {
        const child = options.spawnClaudeCodeProcess({
          command: process.execPath,
          args: ["-e", "setTimeout(() => {}, 30000)"],
          env: { ...process.env },
          cwd: options.cwd,
        });
        emit({ type: "fake_probe", call: "child", pid: child.pid });
        continue;
      }
      if (text !== "ask") continue;
      const abort = new AbortController();
      const result = await options.canUseTool("Bash", { command: "make" }, {
        toolUseID: "tu-fake",
        decisionReason: "a rule asks",
        signal: abort.signal,
        suppressAlwaysAllowRule: true,
        defaultToNo: true,
        matchedAskRule: { source: "projectSettings", toolName: "Bash", ruleContent: "make:*" },
      });
      emit({ type: "fake_probe", call: "canUseTool", result });
    }
    // The end of the input ends the stream, as the real Query's does.
    closed = true;
    if (wake) {
      const w = wake;
      wake = null;
      w();
    }
  })();

  if (options.abortController) {
    options.abortController.signal.addEventListener("abort", () => emit({ type: "fake_probe", call: "abort" }));
  }

  emit({ type: "system", subtype: "init" });
  emit({ type: "fake_probe", call: "env", env: effectiveEnv, optionKeys: Object.keys(options) });

  return {
    async interrupt(interruptOptions) {
      emit({ type: "fake_probe", call: "interrupt", args: interruptOptions || null });
      return { still_queued: [] };
    },
    async applyFlagSettings(settings) {
      emit({ type: "fake_probe", call: "applyFlagSettings", args: settings });
      if (settings.effortLevel === "max") throw new Error("organization effort limit");
    },
    async rewindFiles(uuid, opts) {
      // Restores that are not a dry run are kept for a test to count.
      if (!(opts && opts.dryRun)) (globalThis.__fakeAgentSdkRewinds ||= []).push(uuid);
      return { canRewind: true, filesChanged: [], asked: { uuid, opts } };
    },
    async setPermissionMode(mode) {
      emit({ type: "fake_probe", call: "setPermissionMode", args: mode });
      if (mode === "bypassPermissions") {
        throw Object.assign(new Error("Cannot set permission mode to bypassPermissions: disabled by settings"), { errorClass: "control_request_failed" });
      }
    },
    async getContextUsage() {
      return null;
    },
    // Like the real Query, closing ends the stream.
    close() {
      closed = true;
      if (wake) {
        const w = wake;
        wake = null;
        w();
      }
    },
    [Symbol.asyncIterator]() {
      return {
        async next() {
          while (!events.length && !closed && !failure) await new Promise((resolve) => { wake = resolve; });
          if (failure && !events.length) throw failure;
          if (!events.length) return { value: undefined, done: true };
          return { value: events.shift(), done: false };
        },
      };
    },
  };
}
