// mcp-tool-input.js - recreates an in-process MCP tool from a descriptor (the
// worker process, the proxies for browser-extension and local MCP servers).
//
// Two jobs, kept apart on purpose:
//   - describing the parameters to the model uses a zod object that checks
//     nothing, so it never strips, alters or rejects arguments, and carries the
//     tool's own JSON schema as its metadata;
//   - deciding whether a call's arguments are valid uses ajv on the tool's
//     original JSON schema, applied to the arguments exactly as received.
// A tool whose schema ajv cannot compile is left out and reported by the
// caller.

var vm = require("vm");
var Ajv2020 = require("ajv/dist/2020");

// A schema comes from outside, and its pattern can backtrack without end on the
// serving thread; vm's timeout ends it. With $async, ajv would run outside it.
var CHECK_LIMIT_MS = 250;
var limiter = vm.createContext(Object.create(null));
var RUN = new vm.Script("run()");

function withinLimit(run) {
  limiter.run = run;
  try {
    return RUN.runInContext(limiter, { timeout: CHECK_LIMIT_MS });
  } finally {
    limiter.run = null;
  }
}

function UnsupportedSchemaError(what) {
  var err = new Error(what);
  err.code = "UNSUPPORTED_SCHEMA";
  return err;
}

// Keys that name the document, not a constraint; ajv refuses a second schema
// with the same $id and an unknown $schema, so neither is passed on.
var DOCUMENT_KEYS = ["$schema", "$id", "$async"];

/**
 * The zod schema an SDK tool() call registers. What it lists is the schema's
 * properties, required list and definitions; root-level composition stays out
 * of the listing and is enforced by the validator. The type stays zod's
 * "object" and a boolean property is listed as a schema object: a client
 * refuses a server's whole list over either.
 *
 * It is a full zod object, not a raw shape, on purpose: the SDK wraps a raw
 * shape in a plain z.object, which drops every key the shape does not name
 * before the handler (and so ajv) sees the call. A zod schema is registered
 * as given, so the catchall is what keeps the arguments as the model sent them.
 */
function describeSchema(z, inputSchema) {
  if (typeof z.object !== "function" || typeof z.unknown !== "function") {
    throw UnsupportedSchemaError("the installed zod has no object/unknown to describe the parameters");
  }
  var words = {};
  ["properties", "required", "$defs", "definitions"].forEach(function (key) {
    if (inputSchema[key] !== undefined) words[key] = inputSchema[key];
  });
  if (words.properties) words.properties = Object.fromEntries(Object.entries(words.properties).map(function (entry) {
    return typeof entry[1] === "boolean" ? [entry[0], entry[1] ? {} : { not: {} }] : entry;
  }));
  return z.object({}).catchall(z.unknown()).meta(words);
}

// The compiled checks by the schema's text, as one tool is prepared again for
// every session and every list; past the bound the oldest go.
var MAX_KEPT = 500;
var MAX_KEPT_TEXT = 16384; // a longer text is compiled each time, so the kept ones stay bounded in memory too
var compiled = new Map();

function compileValidator(inputSchema) {
  var copy = Object.assign({}, inputSchema);
  DOCUMENT_KEYS.forEach(function (key) { delete copy[key]; });
  var text = JSON.stringify(copy);
  if (compiled.has(text)) return compiled.get(text);
  // format is an annotation unless a validator opts in (JSON Schema 2020-12
  // section 7.2.1); strict:false lets keywords ajv does not know pass as the
  // annotations they are, while a malformed schema still throws on compile.
  var ajv = new Ajv2020({ strict: false, validateFormats: false });
  var validate = ajv.compile(JSON.parse(text)); // exactly what the key says, nothing it left out
  var check = function (args) {
    if (withinLimit(function () { return validate(args); }) === true) return null;
    return ajv.errorsText(validate.errors);
  };
  if (text.length <= MAX_KEPT_TEXT) compiled.set(text, check);
  if (compiled.size > MAX_KEPT) compiled.delete(compiled.keys().next().value);
  return check;
}

/**
 * @param {object} z               zod
 * @param {?object} inputSchema    the tool's JSON input schema (none: no parameters)
 * @param {function} handler       (args, extra) -> result or promise
 * @param {WeakSet} [gaveUp]       the schemas whose check ran out of time before,
 *   for a caller that prepares the same tool again in one session
 * @returns {{inputSchema: (object), handler: function}} what to pass to the
 *   SDK's tool() as the input schema (a zod object that keeps every argument,
 *   or an empty raw shape for a tool with no parameters) and a handler that
 *   answers invalid arguments with an error result and otherwise calls `handler`
 * @throws {Error} when the schema cannot be described or compiled; the caller
 *   leaves the tool out and reports it
 */
function prepareTool(z, inputSchema, handler, gaveUp) {
  if (inputSchema === undefined || inputSchema === null) return { inputSchema: {}, handler: handler };
  if (typeof inputSchema !== "object" || Array.isArray(inputSchema)) {
    throw UnsupportedSchemaError("an input schema that is not an object");
  }
  var described = describeSchema(z, inputSchema);
  var invalid = compileValidator(inputSchema);
  var givenUp = gaveUp || new WeakSet();
  function refused(text) {
    return Promise.resolve({ isError: true, content: [{ type: "text", text: text }] });
  }
  function outOfTime() {
    return refused("The arguments could not be checked in time against the tool's schema, so the tool was not called.");
  }
  return {
    inputSchema: described,
    handler: function (args, extra) {
      if (givenUp.has(inputSchema)) return outOfTime();
      var problem;
      try {
        problem = invalid(args);
      } catch (e) {
        if (e.code !== "ERR_SCRIPT_EXECUTION_TIMEOUT") throw e;
        givenUp.add(inputSchema);
        return outOfTime();
      }
      if (problem === null) return handler(args, extra);
      return refused("Invalid arguments: " + problem);
    },
  };
}

module.exports = {
  prepareTool: prepareTool,
  UnsupportedSchemaError: UnsupportedSchemaError,
};
