// The host of a request, from one table of Host headers.

"use strict";

var test = require("node:test");
var assert = require("node:assert/strict");
var values = require("./helpers/outside-values");
var { requestHost } = require("../lib/request-host");

function of(header) {
  return requestHost({ headers: header === undefined ? {} : { host: header } });
}

var ROWS = values.HOSTS.map(function (row) {
  return [row.name, row.host, { host: row.host, hostname: row.hostname }];
}).concat(Object.keys(values.NOT_HOSTS).map(function (name) {
  return [name, values.NOT_HOSTS[name], { refused: true }];
}), [
  ["no header", undefined, null],
  ["an empty header", "", null],
]);

ROWS.forEach(function (row) {
  test("host of a request: " + row[0], function () {
    assert.deepStrictEqual(of(row[1]), row[2]);
  });
});
