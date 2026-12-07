var childProcess = require("child_process");
var liteDetect = require("./lite-detect");

/**
 * Attach the Clagentic: Lite integration handlers: enrollment status of the
 * project, and enroll or unenroll through the `clagentic-lite` command.
 * Enrolling changes the project, so both writes pass the project-settings gate
 * (owner or administrator of the project, as for every project setting).
 *
 * ctx fields:
 *   cwd, slug, sendTo, settingsGate, getProjectOwnerId
 */
function attachLiteIntegration(ctx) {
  var cwd = ctx.cwd;
  var slug = ctx.slug;
  var sendTo = ctx.sendTo;
  var settingsGate = ctx.settingsGate;
  var getProjectOwnerId = ctx.getProjectOwnerId;

  function refused(ws, msg) {
    return settingsGate.refuse(ws, msg.type, slug, getProjectOwnerId ? getProjectOwnerId() : null);
  }

  function handleLiteMessage(ws, msg) {
    // get_lite_project_status — responds with lite_project_status { enrolled: bool }
    if (msg.type === "get_lite_project_status") {
      var liteEnrolled = liteDetect.isProjectEnrolled(cwd);
      sendTo(ws, { type: "lite_project_status", enrolled: liteEnrolled });
      return true;
    }

    // lite_enroll_project — shells out to `clagentic-lite enroll <projectDir>`
    if (msg.type === "lite_enroll_project") {
      if (refused(ws, msg)) return true;
      childProcess.execFile("clagentic-lite", ["enroll", cwd], { timeout: 30000 }, function (err, stdout, stderr) {
        if (err) {
          sendTo(ws, {
            type: "lite_enroll_result",
            ok: false,
            error: (stderr && stderr.trim()) || (err.message || "enroll failed"),
          });
        } else {
          sendTo(ws, { type: "lite_enroll_result", ok: true });
          // Refresh enrollment status after successful enroll
          sendTo(ws, { type: "lite_project_status", enrolled: liteDetect.isProjectEnrolled(cwd) });
        }
      });
      return true;
    }

    // lite_unenroll_project — shells out to `clagentic-lite unenroll <projectDir>`
    if (msg.type === "lite_unenroll_project") {
      if (refused(ws, msg)) return true;
      childProcess.execFile("clagentic-lite", ["unenroll", cwd], { timeout: 30000 }, function (err, stdout, stderr) {
        if (err) {
          sendTo(ws, {
            type: "lite_unenroll_result",
            ok: false,
            error: (stderr && stderr.trim()) || (err.message || "unenroll failed"),
          });
        } else {
          sendTo(ws, { type: "lite_unenroll_result", ok: true });
          // Refresh enrollment status after successful unenroll
          sendTo(ws, { type: "lite_project_status", enrolled: liteDetect.isProjectEnrolled(cwd) });
        }
      });
      return true;
    }

    return false;
  }

  return { handleLiteMessage: handleLiteMessage };
}

module.exports = { attachLiteIntegration: attachLiteIntegration };
