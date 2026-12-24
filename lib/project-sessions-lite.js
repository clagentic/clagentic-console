var liteDetect = require("./lite-detect");
var liteRun = require("./lite-run");

// Told before an enrollment in a shared project starts, in os-users mode.
var SHARED_PROJECT_NOTICE = "Clagentic: Lite writes into the project's folder with the owner's account, and other people can change this folder.";

/**
 * Attach the Clagentic: Lite integration handlers: enrollment status of the
 * project, and enroll or unenroll through the `clagentic-lite` command.
 * Enrolling changes the project, so both writes pass the project-settings gate
 * (owner or administrator of the project, as for every project setting). In
 * os-users mode only the project's owner and administrators may ask, and the
 * command runs as the owner's Linux account whoever asks, so that both verbs
 * use one account.
 *
 * ctx fields:
 *   cwd, slug, osUsers, sendTo, settingsGate, getProjectOwnerId,
 *   projectAccess, usersModule
 */
function attachLiteIntegration(ctx) {
  var cwd = ctx.cwd;
  var slug = ctx.slug;
  var osUsers = !!ctx.osUsers;
  var sendTo = ctx.sendTo;
  var settingsGate = ctx.settingsGate;
  var getProjectOwnerId = ctx.getProjectOwnerId;
  var projectAccess = ctx.projectAccess;
  var usersModule = ctx.usersModule;

  function refused(ws, msg) {
    return settingsGate.refuse(ws, msg.type, slug, getProjectOwnerId ? getProjectOwnerId() : null);
  }

  // Why this person cannot have an os-users project enrolled or unenrolled,
  // or null.
  function mayNot(user, access) {
    if (!user || !user.id) return "Sign in to change the Clagentic: Lite enrollment of a project";
    if (!access) return "Who owns this project could not be asked, so nothing was started";
    // A project without an owner is answered by liteRun, with what to do.
    if (!access.ownerId || user.id === access.ownerId || user.role === "admin") return null;
    return "Only the project's owner or an administrator can enroll or unenroll it in Clagentic: Lite";
  }

  function change(ws, msg, verb) {
    if (refused(ws, msg)) return;
    var type = "lite_" + verb + "_result";
    function tell(answer) {
      sendTo(ws, Object.assign({ type: type, slug: slug }, answer));
    }
    var access = null;
    if (osUsers) {
      access = projectAccess.resolve(slug);
      var why = mayNot(ws._clagenticUser, access);
      if (why) return tell({ ok: false, error: why });
      // Whether it is shared is asked now; the page sends the request again,
      // confirmed, after a yes. Without an owner nothing would start.
      if (verb === "enroll" && msg.confirmed !== true && access.ownerId && liteRun.sharedWithOthers(access)) {
        return tell({ ok: false, confirm: SHARED_PROJECT_NOTICE });
      }
    }
    liteRun.start({
      verb: verb, dir: cwd, osUsers: osUsers, ownerId: access && access.ownerId,
      findUserById: usersModule && usersModule.findUserById,
    }, function (failure) {
      if (failure) return tell({ ok: false, error: failure.message });
      tell({ ok: true });
      sendTo(ws, { type: "lite_project_status", slug: slug, enrolled: liteDetect.isProjectEnrolled(cwd) });
    });
  }

  function handleLiteMessage(ws, msg) {
    // get_lite_project_status — responds with lite_project_status { enrolled: bool }
    if (msg.type === "get_lite_project_status") {
      var liteEnrolled = liteDetect.isProjectEnrolled(cwd);
      sendTo(ws, { type: "lite_project_status", slug: slug, enrolled: liteEnrolled });
      return true;
    }

    // lite_enroll_project — runs `clagentic-lite enroll <projectDir>`
    if (msg.type === "lite_enroll_project") {
      change(ws, msg, "enroll");
      return true;
    }

    // lite_unenroll_project — runs `clagentic-lite unenroll <projectDir>`
    if (msg.type === "lite_unenroll_project") {
      change(ws, msg, "unenroll");
      return true;
    }

    return false;
  }

  return { handleLiteMessage: handleLiteMessage };
}

module.exports = { attachLiteIntegration: attachLiteIntegration };
