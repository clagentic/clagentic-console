"use strict";

// Reads of a session's subagents: the ids it has spawned and one subagent's
// transcript. A live query answers through its own handle (a worker session's
// transcripts belong to the OS user the worker runs as), and a session with no
// query running (idle-reaped, or resumed after a daemon restart) is answered by
// its agent's adapter from the transcript files. An agent that has neither
// method has no subagents to show.

/**
 * @param {object} deps
 * @param {function(object): ?object} deps.optionsFor how a session's files are
 *   looked up ({ dir } and whose they are), or null when nobody may read them
 * @param {function(object): ?object} deps.adapterFor adapter serving a session
 */
function createSubagentReader(deps) {
  function readerFor(session, method) {
    var query = session.queryInstance;
    if (query && typeof query[method] === "function") return query;
    var adapter = deps.adapterFor(session);
    return adapter && typeof adapter[method] === "function" ? adapter : null;
  }

  /** @returns {Promise<string[]>} */
  async function listSubagents(session) {
    if (!session || !session.cliSessionId) return [];
    var reader = readerFor(session, "listSubagents");
    if (!reader) return [];
    var options = deps.optionsFor(session);
    if (!options) return [];
    var ids = await reader.listSubagents(session.cliSessionId, options);
    return Array.isArray(ids) ? ids.filter(function (id) { return typeof id === "string" && id; }) : [];
  }

  /**
   * @param {object} session
   * @param {string} agentId
   * @param {{limit?: number, offset?: number}} [range]
   * @returns {Promise<object[]>} the SDK's session messages
   */
  async function getSubagentMessages(session, agentId, range) {
    if (!session || !session.cliSessionId || typeof agentId !== "string" || !agentId) return [];
    var reader = readerFor(session, "getSubagentMessages");
    if (!reader) return [];
    var options = deps.optionsFor(session);
    if (!options) return [];
    if (range && Number.isInteger(range.limit) && range.limit > 0) options.limit = range.limit;
    if (range && Number.isInteger(range.offset) && range.offset >= 0) options.offset = range.offset;
    var messages = await reader.getSubagentMessages(session.cliSessionId, agentId, options);
    return Array.isArray(messages) ? messages : [];
  }

  return { listSubagents: listSubagents, getSubagentMessages: getSubagentMessages };
}

module.exports = { createSubagentReader: createSubagentReader };
