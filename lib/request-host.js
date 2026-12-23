// The host a request names in its Host header, for the links and addresses the
// console writes back.

var net = require("net");

// A host name or IPv4 address, or an IPv6 address in brackets, and a port.
var HOST_RE = /^([a-z0-9._-]+|\[([0-9a-f:.]+)\])(?::\d{1,5})?$/i;

var HOST_REFUSED_MESSAGE = "This address is not a valid host name. Open Clagentic: Console by its IP address or by a host name of letters, digits, dots, hyphens and underscores.";

// null without a Host header, { refused: true } when the header is not a host,
// else { host, hostname }: with the port as sent, and without it.
function requestHost(req) {
  var header = req.headers.host;
  if (!header) return null;
  var match = HOST_RE.exec(header);
  if (!match || (match[2] !== undefined && !net.isIPv6(match[2]))) return { refused: true };
  return { host: header, hostname: match[1] };
}

module.exports = { requestHost: requestHost, HOST_REFUSED_MESSAGE: HOST_REFUSED_MESSAGE };
