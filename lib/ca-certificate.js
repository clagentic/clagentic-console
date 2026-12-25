// The CA certificate a console offers to a new device. It is offered only if it
// issued the certificate in use, and what is served is the certificate as read
// and written out again, never the file, which may hold a key.

var crypto = require("crypto");
var fs = require("fs");
var os = require("os");
var path = require("path");

// Where mkcert keeps its CA when CAROOT does not name another folder.
function mkcertPlace() {
  var env = process.env;
  if (env.CAROOT) return path.join(env.CAROOT, "rootCA.pem");
  var base = process.platform === "win32" ? env.LocalAppData
    : env.XDG_DATA_HOME || (process.platform === "darwin"
      ? path.join(os.homedir(), "Library", "Application Support")
      : path.join(os.homedir(), ".local", "share"));
  return path.join(base || "", "mkcert", "rootCA.pem");
}

// `inUse` is the certificate the server presents, `saved` the CA path of the
// config, if it has one. Returns { pem, fingerprint } or null.
function load(inUse, saved, log) {
  var file = saved || mkcertPlace();
  var leaf = null;
  var reason;
  try {
    leaf = new crypto.X509Certificate(inUse);
    var ca = new crypto.X509Certificate(fs.readFileSync(file));
    if (!ca.ca) reason = "is not a CA certificate";
    else if (!leaf.checkIssued(ca) || !leaf.verify(ca.publicKey)) reason = "did not issue the certificate in use";
    else return { pem: ca.toString(), fingerprint: ca.fingerprint256 };
  } catch (e) {
    reason = "cannot be read as a certificate (" + (e.code || e.message) + ")";
  }
  if (saved) {
    log("[daemon] No CA download: " + file + " " + reason);
  } else if (leaf && /^O=mkcert development CA$/m.test(leaf.issuer)) {
    log("[daemon] No CA download: no CA certificate found for the certificate in use, which mkcert issued");
  }
  return null;
}

module.exports = { load: load };
