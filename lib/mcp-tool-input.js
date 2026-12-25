// mcp-tool-input.js - recreates an in-process MCP tool from a descriptor (the
// worker process, the proxies for browser-extension and local MCP servers).
//
// Two jobs, kept apart on purpose:
//   - describing the parameters to the model uses a zod schema built by zod's
//     own converter (z.fromJSONSchema), which never strips or alters arguments;
//   - deciding whether a call's arguments are valid uses ajv on the tool's
//     original JSON schema, applied to the arguments exactly as received.
// zod's converter is documented as semi-experimental and widens some schemas
// (a `required` list next to no `properties`, an enum next to a `type`), so it
// never decides validity. A tool whose schema either
// library cannot read is left out and reported by the caller; nothing is
// registered with a looser schema than the one the tool declared.

var vm = require("vm");
var Ajv2020 = require("ajv/dist/2020");

// A schema comes from outside, and its pattern can backtrack without end on the
// thread that serves everyone. vm's timeout is what ends a running pattern.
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
var DOCUMENT_KEYS = ["$schema", "$id"];

/**
 * The zod schema an SDK tool() call registers: one field per top-level
 * property, plus a catchall so every other argument passes through unchanged.
 * Built from the properties, required list and definitions only; root-level
 * composition cannot be expressed and is enforced by the validator instead.
 *
 * It is a full zod object, not a raw shape, on purpose: the SDK wraps a raw
 * shape in a plain z.object, which drops every key the shape does not name
 * before the handler (and so ajv) sees the call. A zod schema is registered
 * as given, so the catchall is what keeps the arguments as the model sent them.
 */
function describeSchema(z, inputSchema) {
  if (!inputSchema.properties) return passThrough(z, {});
  if (typeof z.fromJSONSchema !== "function") {
    throw UnsupportedSchemaError("the installed zod has no fromJSONSchema");
  }
  var described = { type: "object", properties: inputSchema.properties };
  ["required", "$defs", "definitions"].forEach(function (key) {
    if (inputSchema[key] !== undefined) described[key] = inputSchema[key];
  });
  var converted = z.fromJSONSchema(asWords(described, JSON.stringify(described).indexOf('"pattern') !== -1));
  if (!converted || typeof converted.shape !== "object" || converted.shape === null) {
    throw UnsupportedSchemaError("zod did not produce an object schema for the tool's properties");
  }
  return passThrough(z, converted.shape);
}

// Keys whose value maps names to schemas, so a name in them is no keyword; and
// keys whose value is data.
var NAME_MAPS = ["properties", "$defs", "definitions", "dependentSchemas"];
var DATA_KEYS = ["default", "const", "enum", "examples"];

// zod turns "format" and the patterns into checks. Neither may run there: a
// format is an annotation the validator ignores, and a pattern runs only in the
// validator, under its limit. A pattern goes into the description instead. With
// a looser member a "oneOf" or an upper count would refuse what the schema
// accepts, so those are loosened too. A property of one of these names stays.
function asWords(node, patterned) {
  if (Array.isArray(node)) return node.map(function (item) { return asWords(item, patterned); });
  if (!node || typeof node !== "object") return node;
  var words = [];
  var out = Object.fromEntries(Object.entries(node).flatMap(function (entry) {
    var key = entry[0];
    var value = entry[1];
    if (key === "format" && typeof value === "string") return [];
    if (key === "pattern" && typeof value === "string") {
      words.push("Must match the pattern " + value);
      return [];
    }
    if (key === "patternProperties" && Object.values(value).every(function (v) { return typeof v === "object" || typeof v === "boolean"; })) {
      words.push("Keys matching " + Object.keys(value).join(" or ") + " have their own rules");
      return [];
    }
    if (DATA_KEYS.indexOf(key) !== -1) return [entry];
    if (NAME_MAPS.indexOf(key) !== -1) {
      return [[key, Object.fromEntries(Object.entries(value).map(function (named) { return [named[0], asWords(named[1], patterned)]; }))]];
    }
    if (patterned && key === "maxContains") return [];
    return [[patterned && key === "oneOf" ? "anyOf" : key, asWords(value, patterned)]];
  }));
  if (words.length === 0) return out;
  // Without the patterns zod cannot tell which other keys are allowed.
  if (node.patternProperties) delete out.additionalProperties;
  out.description = [out.description].concat(words).filter(Boolean).join(". ");
  return out;
}

function passThrough(z, shape) {
  if (typeof z.object !== "function" || typeof z.unknown !== "function") {
    throw UnsupportedSchemaError("the installed zod has no object/unknown to describe the parameters");
  }
  return z.object(shape).catchall(z.unknown());
}

function compileValidator(inputSchema) {
  var copy = Object.assign({}, inputSchema);
  DOCUMENT_KEYS.forEach(function (key) { delete copy[key]; });
  // format is an annotation unless a validator opts in (JSON Schema 2020-12
  // section 7.2.1); strict:false lets keywords ajv does not know pass as the
  // annotations they are, while a malformed schema still throws on compile.
  var ajv = new Ajv2020({ strict: false, validateFormats: false });
  var validate = withinLimit(function () { return ajv.compile(copy); });
  return function (args) {
    if (withinLimit(function () { return validate(args); })) return null;
    return ajv.errorsText(validate.errors);
  };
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
 * @throws {Error} when either library cannot read the schema; the caller leaves
 *   the tool out and reports it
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
