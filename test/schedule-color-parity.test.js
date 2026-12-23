// The server copy (lib/schedule-color.js) and the page module
// (lib/public/modules/schedule-color.js) give the same answer for one table of
// values.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const cjs = require("../lib/schedule-color.js");
const values = require("./helpers/outside-values");
const esm = await import("../lib/public/modules/schedule-color.js");

const ROWS = [
  ["3 digits", "#fff", "#fff"],
  ["4 digits", "#ffff", "#ffff"],
  ["6 digits", "#ffb86c", "#ffb86c"],
  ["8 digits", "#ffb86c80", "#ffb86c80"],
  ["upper case", "#FFB86C", "#FFB86C"],
  ["5 digits", "#fffff", null],
  ["7 digits", "#fffffff", null],
  ["a colour name", "red", null],
  ["more behind the digits", "#fff;top:0", null],
  ["a line break behind the digits", "#fff\n", null],
  ["an array", ["#fff"], null],
  ["a number", 255, null],
  ["nothing", undefined, null],
].concat(Object.keys(values.NOT_COLORS).map((name) => [name, values.NOT_COLORS[name], null]));

for (const [name, value, expected] of ROWS) {
  test("schedule colour, both copies: " + name, () => {
    assert.strictEqual(cjs.scheduleColor(value), expected);
    assert.strictEqual(esm.scheduleColor(value), expected);
  });
}
