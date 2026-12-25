// Certificates made with openssl while a test runs, so that no key is kept in
// the repository. The CA is named as mkcert names its own.

"use strict";

var fs = require("fs");
var os = require("os");
var path = require("path");
var { execFileSync } = require("child_process");

var MKCERT_NAME = "/O=mkcert development CA/CN=mkcert test";

function openssl(args) {
  try {
    return execFileSync("openssl", args, { stdio: "pipe", encoding: "utf8" });
  } catch (e) {
    throw new Error("openssl is needed to make the test certificates: " + e.message);
  }
}

// { dir, cert, key, pem } of a new certificate: a CA, or with `issuer` a leaf.
function make(name, subject, issuer) {
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-trial-ca-"));
  var cert = path.join(dir, name + ".pem");
  var key = path.join(dir, name + "-key.pem");
  var args = ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2",
    "-keyout", key, "-out", cert, "-subj", subject];
  if (issuer) {
    args.push("-CA", issuer.cert, "-CAkey", issuer.key,
      "-addext", "basicConstraints=critical,CA:FALSE", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1");
  } else {
    args.push("-addext", "basicConstraints=critical,CA:TRUE");
  }
  openssl(args);
  return { dir: dir, cert: cert, key: key, pem: fs.readFileSync(cert, "utf8") };
}

// openssl's own SHA-256 fingerprint of a certificate file.
function fingerprint(file) {
  return openssl(["x509", "-in", file, "-noout", "-fingerprint", "-sha256"]).trim().split("=")[1];
}

module.exports = { MKCERT_NAME: MKCERT_NAME, make: make, fingerprint: fingerprint };
