// sidebar-worktree-modal.js - The Add Worktree dialog and its create_worktree_result reader.
// Split out of sidebar-projects.js. This module has no import edge back to
// sidebar-projects.js, sidebar.js or app-projects.js; the coordinator passes in
// one narrow dependency through configureWorktreeModal:
//   switchProject(slug) - open the project that was just created

import { showOverlay } from './overlay.js';
import { store } from './store.js';
import { getWs } from './ws-ref.js';

var switchProject = null;

export function configureWorktreeModal(deps) {
  switchProject = deps.switchProject;
}

// The open worktree modal, so a second request replaces it.
var worktreeModalHandle = null;

export function showWorktreeModal(parentSlug, parentName) {
  if (worktreeModalHandle) worktreeModalHandle.close();

  // What goes inside the dialog; the scrim, card, layer and close control are the
  // shared overlay component's.
  var modal = document.createElement("div");

  var title = document.createElement("div");
  title.className = "wt-modal-title";
  title.textContent = "Add Worktree — " + parentName;
  modal.appendChild(title);

  var branchLabel = document.createElement("label");
  branchLabel.className = "wt-modal-label";
  branchLabel.textContent = "Branch name";
  modal.appendChild(branchLabel);

  var branchInput = document.createElement("input");
  branchInput.type = "text";
  branchInput.className = "wt-modal-input";
  branchInput.placeholder = "feat/my-feature";
  branchInput.autocomplete = "off";
  branchInput.spellcheck = false;
  modal.appendChild(branchInput);

  var baseLabel = document.createElement("label");
  baseLabel.className = "wt-modal-label";
  baseLabel.textContent = "Base branch";
  modal.appendChild(baseLabel);

  var baseSelect = document.createElement("select");
  baseSelect.className = "wt-modal-input";
  var defaultOpt = document.createElement("option");
  defaultOpt.value = "main";
  defaultOpt.textContent = "main";
  baseSelect.appendChild(defaultOpt);
  modal.appendChild(baseSelect);

  fetch("/p/" + parentSlug + "/api/branches")
    .then(function (res) { return res.json(); })
    .then(function (data) {
      if (data.error) {
        showBranchError(data.error);
        return;
      }
      baseSelect.innerHTML = "";
      var branches = data.branches || ["main"];
      var defBranch = data.defaultBranch || "main";
      for (var i = 0; i < branches.length; i++) {
        var opt = document.createElement("option");
        opt.value = branches[i];
        opt.textContent = branches[i];
        if (branches[i] === defBranch) opt.selected = true;
        baseSelect.appendChild(opt);
      }
    })
    .catch(function (e) {
      showBranchError((e && e.message) || "the request failed");
    });

  var errorDiv = document.createElement("div");
  errorDiv.className = "wt-modal-error";
  modal.appendChild(errorDiv);

  function showBranchError(reason) {
    baseSelect.innerHTML = "";
    errorDiv.textContent = "Branches could not be listed: " + reason;
    errorDiv.classList.add("visible");
  }

  var actions = document.createElement("div");
  actions.className = "wt-modal-actions";

  var cancelBtn = document.createElement("button");
  cancelBtn.className = "wt-modal-btn";
  cancelBtn.textContent = "Cancel";
  actions.appendChild(cancelBtn);

  var createBtn = document.createElement("button");
  createBtn.className = "wt-modal-btn primary";
  createBtn.textContent = "Create";
  actions.appendChild(createBtn);

  modal.appendChild(actions);

  // Tracks the message listener + timeout for the in-flight create_worktree
  // request, so a modal close (or a second create attempt) can tear down the
  // previous listener instead of leaking it. Without this, a stacked, never-
  // removed handler from an earlier attempt could still be listening when a
  // later, unrelated create_worktree_result arrives and fire a stale
  // switchProject() for a worktree the user is no longer creating.
  var pendingCreate = null; // { dirName, handler, timeoutId } or null

  function clearPendingCreate() {
    if (!pendingCreate) return;
    var ws = getWs();
    if (ws) ws.removeEventListener("message", pendingCreate.handler);
    clearTimeout(pendingCreate.timeoutId);
    pendingCreate = null;
  }

  // Closing, however it happens (Escape, the scrim, the close control, Cancel or a
  // finished create), tears down the in-flight request.
  var handle = showOverlay({
    kind: "modal",
    id: "wt-modal-container",
    dialogClass: "wt-modal",
    content: modal,
    onRemove: function () {
      clearPendingCreate();
      if (worktreeModalHandle === handle) worktreeModalHandle = null;
    },
  });
  worktreeModalHandle = handle;
  branchInput.focus();

  function closeModal() {
    clearPendingCreate();
    handle.close();
  }

  function doCreate() {
    var branch = branchInput.value.trim();
    var base = baseSelect.value.trim() || null;
    if (!branch) {
      errorDiv.textContent = "Branch name is required";
      errorDiv.classList.add("visible");
      return;
    }
    var ws = getWs();
    if (!ws || !store.get('connected')) {
      errorDiv.textContent = "Not connected — cannot create worktree";
      errorDiv.classList.add("visible");
      return;
    }
    // Discard any previous in-flight attempt before starting a new one.
    clearPendingCreate();

    var dirName = branch.replace(/\//g, "-");
    createBtn.disabled = true;
    createBtn.textContent = "Creating...";
    errorDiv.classList.remove("visible");

    ws.send(JSON.stringify({
      type: "create_worktree",
      branch: branch,
      dirName: dirName,
      baseBranch: base
    }));

    function onFailure(message) {
      clearPendingCreate();
      createBtn.disabled = false;
      createBtn.textContent = "Create";
      errorDiv.textContent = message;
      errorDiv.classList.add("visible");
    }

    var handler = function (event) {
      var msg;
      try { msg = JSON.parse(event.data); } catch (e) { return; }
      if (msg.type !== "create_worktree_result") return;
      // Correlate on dirName — drop replies for a superseded request.
      if (msg.dirName && msg.dirName !== dirName) return;
      clearPendingCreate();
      if (msg.ok) {
        closeModal();
        if (msg.slug && switchProject) switchProject(msg.slug);
      } else {
        onFailure(msg.error || "Failed to create worktree");
      }
    };
    var timeoutId = setTimeout(function () {
      onFailure("Timed out waiting for worktree creation");
    }, 30000);
    pendingCreate = { dirName: dirName, handler: handler, timeoutId: timeoutId };
    ws.addEventListener("message", handler);
  }

  cancelBtn.addEventListener("click", closeModal);
  createBtn.addEventListener("click", doCreate);
  branchInput.addEventListener("keydown", function (e) {
    if (e.key === "Enter") doCreate();
  });
  baseSelect.addEventListener("keydown", function (e) {
    if (e.key === "Enter") doCreate();
  });
}
