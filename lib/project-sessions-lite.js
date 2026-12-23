var childProcess = require("child_process");
var liteDetect = require("./lite-detect");
var { asUser } = require("./os-users");

/**
 * Attach the Clagentic: Lite integration handlers: enrollment status of the
 * project, and enroll or unenroll through the `clagentic-lite` command.
 * Enrolling changes the project, so both writes pass the project-settings gate
 * (owner or administrator of the project, as for every project setting). In
 * os-users mode the command runs as the Linux account of the person who asks.
 *
 * ctx fields:
 *   cwd, slug, sendTo, settingsGate, getProjectOwnerId, getOsUserInfoForWs
 */
function attachLiteIntegration(ctx) {
  var cwd = ctx.cwd;
  var slug = ctx.slug;
  var sendTo = ctx.sendTo;
  var settingsGate = ctx.settingsGate;
  var getProjectOwnerId = ctx.getProjectOwnerId;
  var getOsUserInfoForWs = ctx.getOsUserInfoForWs;

  function refused(ws, msg) {
    return settingsGate.refuse(ws, msg.type, slug, getProjectOwnerId ? getProjectOwnerId() : null);
  }

  function runLite(ws, args, done) {
    var spec = { command: "clagentic-lite", args: args, options: { timeout: 30000 } };
    try {
      var info = getOsUserInfoForWs(ws);
      // "/" is a working folder every account can enter; the project is named
      // in the arguments.
      if (info) spec = asUser(info, spec.command, args, { timeout: 30000, cwd: "/" });
      childProcess.execFile(spec.command, spec.args, spec.options, done);
    } catch (e) {
      done(e, "", "");
    }
  }

  function handleLiteMessage(ws, msg) {
    // get_lite_project_status — responds with lite_project_status { enrolled: bool }
    if (msg.type === "get_lite_project_status") {
      var liteEnrolled = liteDetect.isProjectEnrolled(cwd);
      sendTo(ws, { type: "lite_project_status", slug: slug, enrolled: liteEnrolled });
      return true;
    }

    // lite_enroll_project — shells out to `clagentic-lite enroll <projectDir>`
    if (msg.type === "lite_enroll_project") {
      if (refused(ws, msg)) return true;
      runLite(ws, ["enroll", cwd], function (err, stdout, stderr) {
        if (err) {
          sendTo(ws, {
            type: "lite_enroll_result",
            slug: slug,
            ok: false,
            error: (stderr && stderr.trim()) || (err.message || "enroll failed"),
          });
        } else {
          sendTo(ws, { type: "lite_enroll_result", slug: slug, ok: true });
          // Refresh enrollment status after successful enroll
          sendTo(ws, { type: "lite_project_status", slug: slug, enrolled: liteDetect.isProjectEnrolled(cwd) });
        }
      });
      return true;
    }

    // lite_unenroll_project — shells out to `clagentic-lite unenroll <projectDir>`
    if (msg.type === "lite_unenroll_project") {
      if (refused(ws, msg)) return true;
      runLite(ws, ["unenroll", cwd], function (err, stdout, stderr) {
        if (err) {
          sendTo(ws, {
            type: "lite_unenroll_result",
            slug: slug,
            ok: false,
            error: (stderr && stderr.trim()) || (err.message || "unenroll failed"),
          });
        } else {
          sendTo(ws, { type: "lite_unenroll_result", slug: slug, ok: true });
          // Refresh enrollment status after successful unenroll
          sendTo(ws, { type: "lite_project_status", slug: slug, enrolled: liteDetect.isProjectEnrolled(cwd) });
        }
      });
      return true;
    }

    return false;
  }

  return { handleLiteMessage: handleLiteMessage };
}

module.exports = { attachLiteIntegration: attachLiteIntegration };
