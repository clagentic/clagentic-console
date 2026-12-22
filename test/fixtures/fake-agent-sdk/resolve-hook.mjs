// Resolves the Claude Agent SDK's package name to the stand-in beside this file.
// Two environment variables shape the load, for tests of what happens around it:
// FAKE_AGENT_SDK_LOAD_MS delays it, and FAKE_AGENT_SDK_FAIL_ONCE names a file
// that, while it exists, makes one load fail (the hook removes it).
import { rmSync } from "node:fs";

const FAKE = new URL("./sdk.mjs", import.meta.url).href;

export async function resolve(specifier, context, nextResolve) {
  if (specifier === "@anthropic-ai/claude-agent-sdk") {
    const delay = Number(process.env.FAKE_AGENT_SDK_LOAD_MS || 0);
    if (delay) await new Promise((done) => setTimeout(done, delay));
    const failOnce = process.env.FAKE_AGENT_SDK_FAIL_ONCE;
    if (failOnce && consume(failOnce)) throw new Error("the stand-in SDK was told to fail this load");
    return { url: FAKE, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}

function consume(file) {
  try {
    rmSync(file);
    return true;
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
    return false;
  }
}
