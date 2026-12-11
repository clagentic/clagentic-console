// The shape of the SDK's getContextUsage() result that the console depends on.
//
// getContextUsage() is not documented upstream (see the Context meter section
// of docs/guides/architecture.md), so every consumer judges what it received
// against the one list below instead of trusting it: the daemon before it
// stores or sends a result, the browser before it renders one, and the canary
// test against the SDK's declared types.
//
// Plain script on purpose, like theme-core.js: Node loads it with require()
// and the browser loads it as a script, so no copy of the list exists
// anywhere else. It also sets globalThis.ClagenticContextUsageShape.
(function (root, factory) {
  var shape = factory();
  root.ClagenticContextUsageShape = shape;
  if (typeof module === "object" && module && module.exports) module.exports = shape;
})(typeof self !== "undefined" ? self : globalThis, function () {
  "use strict";

  // `required` fields decide whether a result is usable at all; the others are
  // sections the renderers omit when they are absent or mistyped. `optional`
  // marks a field the SDK's own types declare optional: its absence is normal
  // and is not reported as drift.
  var FIELDS = [
    { name: "maxTokens", type: "number", required: true },
    { name: "totalTokens", type: "number" },
    { name: "percentage", type: "number" },
    { name: "model", type: "string" },
    { name: "categories", type: "array" },
    { name: "messageBreakdown", type: "object", optional: true },
    { name: "memoryFiles", type: "array" },
    { name: "isAutoCompactEnabled", type: "boolean" },
    { name: "autoCompactThreshold", type: "number", optional: true },
  ];

  function typeOf(v) {
    if (v === null) return "null";
    if (Array.isArray(v)) return "array";
    return typeof v;
  }

  // True when the value is the type the field is declared with. A number must
  // be finite: NaN and Infinity are never a size.
  function hasType(v, type) {
    if (type === "number") return typeof v === "number" && isFinite(v);
    return typeOf(v) === type;
  }

  // A window size is a positive finite number; anything else is "unknown".
  function isUsableWindow(v) {
    return typeof v === "number" && isFinite(v) && v > 0;
  }

  /**
   * @param {*} data  a getContextUsage() result
   * @returns {{usable: boolean, problems: string[]}} usable only when data is an
   *   object with a usable maxTokens; problems names each missing or
   *   wrong-typed field ("name (missing)", "name (expected T, got U)")
   */
  function checkContextUsage(data) {
    var problems = [];
    if (typeOf(data) !== "object") {
      return { usable: false, problems: ["result (expected object, got " + typeOf(data) + ")"] };
    }
    for (var i = 0; i < FIELDS.length; i++) {
      var f = FIELDS[i];
      var v = data[f.name];
      if (v === undefined) {
        if (!f.optional) problems.push(f.name + " (missing)");
      }
      else if (!hasType(v, f.type)) problems.push(f.name + " (expected " + f.type + ", got " + typeOf(v) + ")");
    }
    return { usable: isUsableWindow(data.maxTokens), problems: problems };
  }

  return {
    CONTEXT_USAGE_FIELDS: FIELDS,
    typeOf: typeOf,
    hasType: hasType,
    isUsableWindow: isUsableWindow,
    checkContextUsage: checkContextUsage,
  };
});
