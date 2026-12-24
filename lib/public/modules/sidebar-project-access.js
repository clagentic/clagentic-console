// sidebar-project-access.js - Project access popover (who may open a project) and the gate that decides who is offered it
// Extracted from sidebar-projects.js; it imports neither that module nor sidebar.js, so the import graph stays acyclic.
// sidebar-projects.js hands the popover to the project menus; sidebar-mobile.js imports it directly for the phone project sheet.

import { escapeHtml, showToast } from './utils.js';
import { iconHtml, refreshIcons } from './icons.js';
import { showOverlay } from './overlay.js';
import { showFileAccess } from './file-access-notice.js';
import { store } from './store.js';
import { askBeforeTaking, removeFromProjectQuestion, makePrivateQuestion } from './rights-questions.js';

// What a saved change says about the project's files. An answer that cannot be
// read has nothing to say.
function tellFiles(res, slug) {
  res.json().then(function (data) { showFileAccess(data.fileAccess, projectName(slug)); })
    .catch(function (e) { console.warn("[project-access] answer not read: " + e.message); });
}

// --- Project Access Popover ---
var projectAccessPopover = null;

// The name a question calls a project by; the project list is the icon strip's.
var projectName = function (slug) { return slug; };

export function configureProjectAccess(opts) {
  projectName = opts.projectName;
}

function closeProjectAccessPopover() {
  if (projectAccessPopover) {
    projectAccessPopover.close();
    projectAccessPopover = null;
  }
}

// Who is offered Manage Access for a project: the project's owner or an admin,
// never a worktree. The desktop project menu and the phone project sheet share it.
export function canManageProjectAccess(slug) {
  if (slug.indexOf("--") !== -1) return false;
  var isProjectOwner = store.get('myUserId') && store.get('currentProjectOwnerId') && store.get('myUserId') === store.get('currentProjectOwnerId');
  var isAdmin = store.get('permissions') && store.get('permissions').projectSettings !== false;
  return !!(isProjectOwner || isAdmin);
}

export function showProjectAccessPopover(anchorEl, slug) {
  closeProjectAccessPopover();

  // The shared close control is a child of the card, so the loaded content goes
  // in its own element: redrawing it never removes the control.
  var popover = document.createElement("div");
  popover.className = "project-access-body";
  popover.innerHTML = '<div class="project-access-loading">Loading...</div>';
  // 8px: the gap this popover has always kept from the project icon.
  projectAccessPopover = showOverlay({
    kind: "popover",
    className: "project-access-popover",
    content: popover,
    anchor: anchorEl,
    placement: "right",
    gap: 8,
    closeButton: true,
    closeLabel: "Close project access",
  });

  Promise.all([
    fetch("/api/admin/projects/" + encodeURIComponent(slug) + "/access").then(function (r) { return r.json(); }),
    fetch("/api/admin/users").then(function (r) { return r.json(); }),
  ]).then(function (results) {
    var access = results[0];
    var usersData = results[1];
    if (access.error || usersData.error) {
      popover.innerHTML = '<div class="project-access-loading">Failed to load</div>';
      return;
    }
    // Asks before a change that takes the project from somebody. The popover
    // lies over dialogs and takes Escape first, so it closes for the question
    // and is opened again, from the server, when that is answered.
    function ask(question, okLabel, setting, body, failure) {
      var card = projectAccessPopover.el;
      var at = { x: parseFloat(card.style.left) || 0, y: parseFloat(card.style.top) || 0 };
      function reopen() {
        showProjectAccessPopover(anchorEl.isConnected ? anchorEl : at, slug);
      }
      closeProjectAccessPopover();
      askBeforeTaking(question, okLabel, function () {
        fetch("/api/admin/projects/" + encodeURIComponent(slug) + "/" + setting, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }).then(function (res) {
          if (!res.ok) throw new Error("Request failed: " + res.status);
          tellFiles(res, slug);
        }).catch(function () {
          showToast(failure, "warn");
        }).then(reopen);
      }, reopen);
    }
    renderAccessPopover(popover, slug, access, usersData.users || [], ask);
  }).catch(function () {
    popover.innerHTML = '<div class="project-access-loading">Failed to load</div>';
  });
}

function renderAccessPopover(popover, slug, access, allUsers, ask) {
  var visibility = access.visibility || "public";
  var allowedUsers = access.allowedUsers || [];
  var ownerId = access.ownerId;

  var selectableUsers = allUsers.filter(function (u) { return u.id !== ownerId; });

  var html = '';
  html += '<div class="project-access-header">';
  html += '<span class="project-access-title">Project Access</span>';
  html += '</div>';

  html += '<div class="project-access-section">';
  html += '<label class="project-access-label">Visibility</label>';
  html += '<div class="project-access-vis-row">';
  html += '<button class="project-access-vis-btn' + (visibility === "private" ? ' active' : '') + '" data-vis="private">';
  html += iconHtml("lock") + ' Private';
  html += '</button>';
  html += '<button class="project-access-vis-btn' + (visibility === "public" ? ' active' : '') + '" data-vis="public">';
  html += iconHtml("globe") + ' Public';
  html += '</button>';
  html += '</div>';
  html += '</div>';

  html += '<div class="project-access-section project-access-users-section"' + (visibility !== "private" ? ' style="display:none"' : '') + '>';
  html += '<label class="project-access-label">Allowed Users</label>';
  html += '<div class="project-access-user-list">';
  for (var i = 0; i < selectableUsers.length; i++) {
    var u = selectableUsers[i];
    var checked = allowedUsers.indexOf(u.id) !== -1 ? " checked" : "";
    html += '<label class="project-access-user-item">';
    html += '<input type="checkbox" data-uid="' + u.id + '"' + checked + '>';
    html += '<span>' + escapeHtml(u.displayName || u.username || u.id) + '</span>';
    html += '</label>';
  }
  if (selectableUsers.length === 0) {
    html += '<div class="project-access-empty">No other users</div>';
  }
  html += '</div>';
  html += '</div>';

  popover.innerHTML = html;
  refreshIcons();

  popover.querySelectorAll(".project-access-vis-btn").forEach(function (btn) {
    btn.addEventListener("click", function () {
      var newVis = btn.dataset.vis;
      var prevVis = visibility;
      if (newVis === "private" && prevVis !== "private") {
        ask(makePrivateQuestion(projectName(slug)), "Make private", "visibility", { visibility: newVis }, "Failed to update project visibility");
        return;
      }
      var prevBtn = popover.querySelector(".project-access-vis-btn.active");
      popover.querySelectorAll(".project-access-vis-btn").forEach(function (b) { b.classList.remove("active"); });
      btn.classList.add("active");
      visibility = newVis;
      var usersSection = popover.querySelector(".project-access-users-section");
      if (usersSection) usersSection.style.display = newVis === "private" ? "" : "none";
      fetch("/api/admin/projects/" + encodeURIComponent(slug) + "/visibility", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ visibility: newVis }),
      }).then(function (res) {
        if (!res.ok) throw new Error("Request failed: " + res.status);
        tellFiles(res, slug);
      }).catch(function () {
        // Roll back the optimistic UI update so the popover reflects reality
        // instead of showing a visibility that was never actually applied.
        visibility = prevVis;
        popover.querySelectorAll(".project-access-vis-btn").forEach(function (b) { b.classList.remove("active"); });
        if (prevBtn) prevBtn.classList.add("active");
        if (usersSection) usersSection.style.display = prevVis === "private" ? "" : "none";
        showToast("Failed to update project visibility", "warn");
      });
    });
  });

  popover.querySelectorAll('.project-access-user-item input[type="checkbox"]').forEach(function (cb) {
    cb.addEventListener("change", function () {
      var selected = [];
      popover.querySelectorAll('.project-access-user-item input[type="checkbox"]:checked').forEach(function (c) {
        selected.push(c.dataset.uid);
      });
      // The browser already flipped this checkbox's checked state before
      // "change" fires — capture that as the optimistic value so a failed
      // request can be reverted below.
      var thisCb = cb;
      var wasChecked = !thisCb.checked;
      var user = selectableUsers.find(function (u) { return u.id === thisCb.dataset.uid; });
      // An administrator keeps the project either way.
      if (wasChecked && user.role !== "admin") {
        var question = removeFromProjectQuestion([user.displayName || user.username || user.id], projectName(slug));
        ask(question, "Remove from project", "users", { allowedUsers: selected }, "Failed to update allowed users");
        return;
      }
      fetch("/api/admin/projects/" + encodeURIComponent(slug) + "/users", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ allowedUsers: selected }),
      }).then(function (res) {
        if (!res.ok) throw new Error("Request failed: " + res.status);
        tellFiles(res, slug);
      }).catch(function () {
        thisCb.checked = wasChecked;
        showToast("Failed to update allowed users", "warn");
      });
    });
  });
}
