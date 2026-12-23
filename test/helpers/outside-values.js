// Rows shared by the tests of values a client or a request supplies. Not a test
// file (the suite globs test/*.test.js).
//
// Quotes and angle brackets are put together from their character codes.

"use strict";

var net = require("net");

var QUOTE = String.fromCharCode(34);
var OPEN = String.fromCharCode(60);
var CLOSE = String.fromCharCode(62);
var SET = "window.__ran=1";

function element(name, attribute) {
  return OPEN + name + " " + attribute + CLOSE;
}

var IMAGE = element("img", "src=x on" + "error=" + SET);

var NOT_COLORS = {
  "an attribute after the value": "#fff" + QUOTE + " on" + "mouseover=" + QUOTE + SET,
  "an element after the value": "#fff" + QUOTE + CLOSE + IMAGE,
  "an address after the value": "#fff;background-image:url(https://elsewhere.example.test/x.png)",
  "an address alone": "url(https://elsewhere.example.test/x.png)",
};

var HOSTS = [];
[
  ["full name", "console.example.test"],
  ["plain name", "console"],
  ["underscore", "my_console"],
  ["dot at the end", "console.example.test."],
  ["IPv4", "192.0.2.7"],
  ["bracketed IPv6", "[2001:db8::1]"],
  ["bracketed IPv6 loopback", "[::1]"],
].forEach(function (pair) {
  ["", ":2633", ":8443"].forEach(function (port) {
    HOSTS.push({ name: pair[0] + (port || " without a port"), host: pair[1] + port, hostname: pair[1] });
  });
});

var NOT_HOSTS = {
  "a path": "console.example.test/x",
  "a space": "console example",
  "a port that is no number": "console:port",
  "two ports": "console:1:2",
  "brackets around no address": "[console]",
  "an IPv6 address without brackets": "2001:db8::1",
  "a quote": "console" + QUOTE + "x",
  "an element": "console" + IMAGE,
  "a user name": "someone@console",
};

// One request as it is written here: HTTP/1.0, so that it can go without a
// Host header. `opts.host` undefined sends none.
function rawRequest(port, opts) {
  return new Promise(function (resolve, reject) {
    var headers = Object.assign({}, opts.headers || {});
    if (opts.host !== undefined) headers.Host = opts.host;
    var body = opts.json === undefined ? "" : JSON.stringify(opts.json);
    if (body) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = Buffer.byteLength(body);
    }
    var head = (opts.method || "GET") + " " + opts.path + " HTTP/1.0\r\n" +
      Object.keys(headers).map(function (k) { return k + ": " + headers[k] + "\r\n"; }).join("") + "\r\n";
    var socket = net.connect(port, "127.0.0.1", function () { socket.write(head + body); });
    var chunks = [];
    socket.on("data", function (c) { chunks.push(c); });
    socket.on("error", reject);
    socket.on("end", function () {
      var text = Buffer.concat(chunks).toString("utf8");
      var cut = text.indexOf("\r\n\r\n");
      var lines = text.slice(0, cut).split("\r\n");
      var got = {};
      lines.slice(1).forEach(function (line) {
        var colon = line.indexOf(":");
        got[line.slice(0, colon).toLowerCase()] = line.slice(colon + 1).trim();
      });
      resolve({ status: Number(lines[0].split(" ")[1]), headers: got, text: text.slice(cut + 4) });
    });
  });
}

module.exports = {
  QUOTE: QUOTE,
  IMAGE: IMAGE,
  NOT_COLORS: NOT_COLORS,
  HOSTS: HOSTS,
  NOT_HOSTS: NOT_HOSTS,
  rawRequest: rawRequest,
};
