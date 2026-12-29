import { iconHtml, refreshIcons } from './icons.js';
import { escapeHtml, showToast } from './utils.js';
import { store } from './store.js';
import { showOverlay } from './overlay.js';
import { cleanContentHtml } from './clean-html.js';
import { formatBytes } from './app-panels.js';

var modal;
var modalHandle = null;
var contentEl;
var activeTab = "all";
var currentView = "list"; // "list" or "detail"
var skillsData = {}; // cache per tab
var installedSkills = {}; // { skillName: { scope: "global"|"project"|"both" } }
var searchQuery = "";
var searchTimer = null;
var searchCache = {}; // cache per query
var view = null; // the open detail view: { source, skill, look, failed, note, listed }

function basePath() { return store.get('basePath') || ""; }

export function initSkills() {

  modal = document.getElementById("skills-modal");
  contentEl = document.getElementById("skills-content");
  var btn = document.getElementById("skills-btn");
  var backBtn = document.getElementById("skills-back-btn");

  if (btn) {
    btn.addEventListener("click", function () {
      openSkillsModal();
    });
  }

  if (backBtn) {
    backBtn.addEventListener("click", showListView);
  }

  // Search input
  var searchInput = document.getElementById("skills-search-input");
  var searchHint = document.getElementById("skills-search-hint");
  var searchClear = document.getElementById("skills-search-clear");

  function updateSearchControls() {
    var hasValue = searchInput && searchInput.value.length > 0;
    if (searchHint) searchHint.style.display = hasValue ? "none" : "";
    if (searchClear) {
      if (hasValue) { searchClear.classList.remove("hidden"); }
      else { searchClear.classList.add("hidden"); }
    }
  }

  if (searchInput) {
    searchInput.addEventListener("input", function () {
      var q = searchInput.value.trim();
      searchQuery = q;
      updateSearchControls();
      if (searchTimer) clearTimeout(searchTimer);
      if (!q) {
        // Clear search — restore tab view
        var tabsEl = modal.querySelector(".skills-tabs");
        if (tabsEl) tabsEl.style.display = "";
        loadSkills(activeTab);
        return;
      }
      // Hide tabs during search
      var tabsEl2 = modal.querySelector(".skills-tabs");
      if (tabsEl2) tabsEl2.style.display = "none";
      searchTimer = setTimeout(function () {
        loadSearchResults(q);
      }, 300);
    });
  }

  if (searchClear) {
    searchClear.addEventListener("click", function () {
      if (searchInput) { searchInput.value = ""; }
      searchQuery = "";
      updateSearchControls();
      if (searchTimer) clearTimeout(searchTimer);
      var tabsEl = modal.querySelector(".skills-tabs");
      if (tabsEl) tabsEl.style.display = "";
      loadSkills(activeTab);
      if (searchInput) searchInput.focus();
    });
  }

  // "/" key focuses search when modal is open
  document.addEventListener("keydown", function (e) {
    if (e.key === "/" && modal && !modal.classList.contains("hidden") && currentView === "list") {
      if (document.activeElement !== searchInput) {
        e.preventDefault();
        if (searchInput) searchInput.focus();
      }
    }
  });

  // Tab clicks
  var tabs = modal ? modal.querySelectorAll(".skills-tab") : [];
  for (var i = 0; i < tabs.length; i++) {
    (function (tab) {
      tab.addEventListener("click", function () {
        var tabName = tab.dataset.tab;
        if (tabName === activeTab && currentView === "list" && !searchQuery) return;
        activeTab = tabName;
        currentView = "list";
        // Clear search when switching tabs
        searchQuery = "";
        var si = document.getElementById("skills-search-input");
        if (si) si.value = "";
        updateSearchControls();
        updateTabUI();
        loadSkills(tabName);
      });
    })(tabs[i]);
  }

}

// Escape steps back from a skill's detail to the list; from the list it closes the
// modal (the shared overlay component does that).
function onSkillsEscape() {
  if (currentView !== "detail") return false;
  showListView();
  return true;
}

function fetchInstalledSkills() {
  return fetch(basePath() + "api/installed-skills")
    .then(function (res) { return res.json(); })
    .then(function (data) {
      installedSkills = data.installed || {};
    })
    .catch(function () {
      installedSkills = {};
    });
}

function isKept(info, scope) { return !!info.kept && info.kept.indexOf(scope) !== -1; }
function keptNote(info) { return info && info.kept && info.kept.length ? '<div class="skills-audit-note">Only in .agents/skills (' + info.kept.map(scopeLabel).join(", ") + '), not put there by the console, so it cannot be uninstalled here.</div>' : ''; }

function getInstalledInfo(skillId) {
  return installedSkills[skillId] || null;
}

function scopeLabel(scope) {
  if (scope === "both") return "Global + Project";
  if (scope === "project") return "Project";
  return "Global";
}

function openSkillsModal() {
  if (!modal) return;
  modalHandle = showOverlay({ kind: "modal", el: modal, onEscape: onSkillsEscape, onRemove: leaveDetail });
  refreshIcons(modal);
  currentView = "list";
  var backBtn = document.getElementById("skills-back-btn");
  if (backBtn) backBtn.classList.add("hidden");
  var tabsEl = modal.querySelector(".skills-tabs");
  if (tabsEl) tabsEl.style.display = "";
  var searchEl = document.getElementById("skills-search");
  if (searchEl) searchEl.style.display = "";
  var searchInput = document.getElementById("skills-search-input");
  if (searchInput) { searchInput.value = ""; searchQuery = ""; }
  // Always refresh installed status on open
  fetchInstalledSkills().then(function () {
    loadSkills(activeTab);
  });
}

function updateTabUI() {
  var tabs = modal.querySelectorAll(".skills-tab");
  for (var i = 0; i < tabs.length; i++) {
    if (tabs[i].dataset.tab === activeTab) {
      tabs[i].classList.add("active");
    } else {
      tabs[i].classList.remove("active");
    }
  }
}

function loadSkills(tab) {
  // Always ensure tabs and search are visible when loading list view
  var tabsEl = modal.querySelector(".skills-tabs");
  if (tabsEl && !searchQuery) tabsEl.style.display = "";
  var searchEl = document.getElementById("skills-search");
  if (searchEl) searchEl.style.display = "";

  // Installed tab — uses local data, not skills.sh
  if (tab === "installed") {
    loadInstalledSkills();
    return;
  }

  // Check cache
  if (skillsData[tab]) {
    renderList(skillsData[tab], tab);
    return;
  }

  contentEl.innerHTML = '<div class="skills-loading"><div class="skills-spinner"></div> Loading skills...</div>';

  fetch("/api/skills?tab=" + encodeURIComponent(tab))
    .then(function (res) { return res.json(); })
    .then(function (data) {
      var skills = data.skills || [];
      skillsData[tab] = skills;
      renderList(skills, tab);
    })
    .catch(function (err) {
      contentEl.innerHTML = '<div class="skills-empty">Failed to load skills</div>';
    });
}

function loadInstalledSkills() {
  contentEl.innerHTML = '<div class="skills-loading"><div class="skills-spinner"></div> Loading installed skills...</div>';

  fetch(basePath() + "api/installed-skills")
    .then(function (res) { return res.json(); })
    .then(function (data) {
      installedSkills = data.installed || {};
      renderInstalledList(installedSkills);
    })
    .catch(function () {
      contentEl.innerHTML = '<div class="skills-empty">Failed to load installed skills</div>';
    });
}

function renderInstalledList(installed) {
  var names = Object.keys(installed);
  if (!names.length) {
    contentEl.innerHTML = '<div class="skills-empty">No skills installed<div class="skills-empty-hint">Browse the other tabs to discover and install skills</div></div>';
    return;
  }

  var html = '<div class="skills-list">';

  for (var i = 0; i < names.length; i++) {
    var name = names[i];
    var info = installed[name];
    var desc = info.description || "";

    html += '<div class="skills-installed-item">' +
      '<div class="skills-installed-item-info">' +
        '<div class="skills-installed-item-header">' +
          '<span class="skills-installed-item-name">' + escapeHtml(name) + '</span>' +
          '<span class="skills-installed-badge">' + iconHtml("check") + ' ' + scopeLabel(info.scope) + '</span>' +
        '</div>' +
        (desc ? '<div class="skills-installed-item-desc">' + escapeHtml(desc) + '</div>' : '') +
        keptNote(info) +
      '</div>' +
      '<div class="skills-installed-item-actions">' +
        buildUninstallButtons(name, info.scope) +
      '</div>' +
    '</div>';
  }

  html += '</div>';
  contentEl.innerHTML = html;
  refreshIcons(contentEl);

  // Attach uninstall handlers
  var unBtns = contentEl.querySelectorAll(".skills-uninstall-btn");
  for (var j = 0; j < unBtns.length; j++) {
    (function (btn) {
      if (isKept(installed[btn.dataset.skill], btn.dataset.scope)) return btn.remove();
      btn.addEventListener("click", function () {
        uninstallSkill(btn.dataset.skill, btn.dataset.scope);
      });
    })(unBtns[j]);
  }
}

function buildUninstallButtons(skillName, scope) {
  var html = '';
  if (scope === "both") {
    html += '<button class="skills-uninstall-btn" data-skill="' + escapeHtml(skillName) + '" data-scope="project" title="Uninstall (Project)">' + iconHtml("x") + '</button>';
    html += '<button class="skills-uninstall-btn" data-skill="' + escapeHtml(skillName) + '" data-scope="global" title="Uninstall (Global)">' + iconHtml("x") + '</button>';
  } else {
    html += '<button class="skills-uninstall-btn" data-skill="' + escapeHtml(skillName) + '" data-scope="' + escapeHtml(scope) + '" title="Uninstall">' + iconHtml("x") + '</button>';
  }
  return html;
}

function loadSearchResults(q) {
  // Stale check — if query changed since this was scheduled, skip
  if (q !== searchQuery || currentView !== "list") return;

  // Check cache
  if (searchCache[q]) {
    renderList(searchCache[q], "search");
    return;
  }

  contentEl.innerHTML = '<div class="skills-loading"><div class="skills-spinner"></div> Searching...</div>';

  fetch("/api/skills/search?q=" + encodeURIComponent(q))
    .then(function (res) { return res.json(); })
    .then(function (data) {
      if (q !== searchQuery || currentView !== "list") return; // stale
      var skills = data.skills || [];
      searchCache[q] = skills;
      renderList(skills, "search");
    })
    .catch(function (err) {
      if (q !== searchQuery || currentView !== "list") return;
      contentEl.innerHTML = '<div class="skills-empty">Search failed</div>';
    });
}

function formatInstalls(n) {
  if (typeof n !== "number") return n || "0";
  if (n >= 1000000) return (n / 1000000).toFixed(1).replace(/\.0$/, "") + "M";
  if (n >= 1000) return (n / 1000).toFixed(1).replace(/\.0$/, "") + "K";
  return n.toString();
}

function renderList(skills, tab) {
  if (!skills.length) {
    contentEl.innerHTML = '<div class="skills-empty">' + (searchQuery ? "No matching skills" : "No skills found") + '</div>';
    return;
  }

  var isHot = tab === "hot";
  var html = '<div class="skills-list">';

  for (var i = 0; i < skills.length; i++) {
    var s = skills[i];
    var info = getInstalledInfo(s.skillId || s.name);
    var changeHtml = "";
    if (isHot && typeof s.change === "number" && s.change !== 0) {
      var cls = s.change > 0 ? "" : " negative";
      changeHtml = '<span class="skills-item-change' + cls + '">' +
        (s.change > 0 ? "+" : "") + formatInstalls(s.change) + '</span>';
    }

    var installedBadge = "";
    if (info) {
      installedBadge = '<span class="skills-installed-badge">' + iconHtml("check") + ' ' + scopeLabel(info.scope) + '</span>';
    }

    html += '<div class="skills-item' + (info ? " installed" : "") + '" data-source="' + escapeHtml(s.source) + '" data-skill="' + escapeHtml(s.skillId) + '">' +
      '<span class="skills-item-rank">' + (i + 1) + '</span>' +
      '<div class="skills-item-info">' +
        '<div class="skills-item-name">' + escapeHtml(s.name) + installedBadge + '</div>' +
        '<div class="skills-item-source">' + escapeHtml(s.source) + '</div>' +
      '</div>' +
      '<div class="skills-item-stats">' +
        '<span class="skills-item-installs">' + formatInstalls(s.installs) + '</span>' +
        changeHtml +
      '</div>' +
    '</div>';
  }

  html += '</div>';
  contentEl.innerHTML = html;
  refreshIcons(contentEl);

  // Attach click handlers
  var items = contentEl.querySelectorAll(".skills-item");
  for (var j = 0; j < items.length; j++) {
    (function (item) {
      item.addEventListener("click", function () {
        var source = item.dataset.source;
        var skill = item.dataset.skill;
        loadDetail(source, skill);
      });
    })(items[j]);
  }
}

function loadDetail(source, skill) {
  currentView = "detail";

  // Hide tabs and search
  var tabsEl = modal.querySelector(".skills-tabs");
  if (tabsEl) tabsEl.style.display = "none";
  var searchEl = document.getElementById("skills-search");
  if (searchEl) searchEl.style.display = "none";

  contentEl.innerHTML = '<div class="skills-loading"><div class="skills-spinner"></div> Loading skill details...</div>';

  leaveDetail();
  var shown = view = { source: source, skill: skill };
  fetch("/api/skills/detail?source=" + encodeURIComponent(source) + "&skill=" + encodeURIComponent(skill))
    .then(function (res) { return res.json(); })
    .then(function (data) {
      if (shown !== view) return;
      data._source = source;
      data._skill = skill;
      renderDetail(data);
    })
    .catch(function (err) {
      if (shown === view) contentEl.innerHTML = '<div class="skills-empty">Failed to load skill details</div>';
    });
  lookUp(shown);
}

var looking = null; // ends the look that was asked for last
function leaveDetail() { view = null; if (looking) looking.abort(); }

// An answer for a view the person has left is not shown.
function lookUp(shown) {
  looking = new AbortController();
  shown.look = shown.failed = null;
  paint();
  fetch("/api/skills/source?source=" + encodeURIComponent(shown.source) + "&skill=" + encodeURIComponent(shown.skill), { signal: looking.signal })
    .then(function (res) { return res.json(); })
    .then(function (data) {
      if (!data.commit) throw new Error(data.error || "The repository could not be read.");
      shown.look = data;
    })
    .catch(function (err) { shown.failed = err.message; })
    .then(function () { if (shown === view) paint(); })
    .catch(function (err) { showToast(err.message, "error"); });
}

function showListView() {
  currentView = "list";
  leaveDetail();
  var tabsEl = modal.querySelector(".skills-tabs");
  if (tabsEl) tabsEl.style.display = searchQuery ? "none" : "";
  var searchEl = document.getElementById("skills-search");
  if (searchEl) searchEl.style.display = "";
  var backBtn = document.getElementById("skills-back-btn");
  if (backBtn) backBtn.classList.add("hidden");
  if (searchQuery) {
    loadSearchResults(searchQuery);
  } else {
    loadSkills(activeTab);
  }
}

function renderDetail(data) {
  var name = data.name || data._skill || "Unknown";
  var desc = data.description || "";

  // Show back button in header
  var backBtn = document.getElementById("skills-back-btn");
  if (backBtn) backBtn.classList.remove("hidden");

  var html = '<div class="skills-detail">';

  // --- Main content (left) ---
  html += '<div class="skills-detail-main">';
  html += '<div class="skills-detail-name">' + escapeHtml(name) + '</div>';

  if (desc) {
    html += '<div class="skills-detail-desc">' + escapeHtml(desc) + '</div>';
  }

  html += '<div class="skills-detail-md-wrap skills-source"></div>';

  html += '</div>'; // end main

  // --- Sidebar (right) ---
  html += '<div class="skills-detail-sidebar">';

  // Weekly installs
  if (data.weeklyInstalls) {
    html += '<div class="skills-meta-block">' +
      '<div class="skills-meta-label">Weekly Installs</div>' +
      '<div class="skills-meta-value">' + escapeHtml(data.weeklyInstalls) + '</div>' +
    '</div>';
  }

  // Repository
  if (data.repository || data._source) {
    var repo = data.repository || data._source;
    html += '<div class="skills-meta-block">' +
      '<div class="skills-meta-label">Repository</div>' +
      '<div class="skills-meta-value small">' +
        '<div class="skills-meta-repo">' +
          iconHtml("external-link") +
          '<a href="https://github.com/' + escapeHtml(repo) + '" target="_blank" rel="noopener">' + escapeHtml(repo) + '</a>' +
        '</div>' +
      '</div>' +
    '</div>';
  }

  // GitHub stars
  if (data.githubStars) {
    html += '<div class="skills-meta-block">' +
      '<div class="skills-meta-label">GitHub Stars</div>' +
      '<div class="skills-meta-value">' + escapeHtml(data.githubStars) + '</div>' +
    '</div>';
  }

  // First seen
  if (data.firstSeen) {
    html += '<div class="skills-meta-block">' +
      '<div class="skills-meta-label">First Seen</div>' +
      '<div class="skills-meta-value small">' + escapeHtml(data.firstSeen) + '</div>' +
    '</div>';
  }

  // Security audits
  if (data.audits && data.audits.length) {
    html += '<div class="skills-meta-block">' +
      '<div class="skills-meta-label">Security Audits</div>' +
      '<div class="skills-audit-list">';
    var passReplaced = false;
    for (var a = 0; a < data.audits.length; a++) {
      var audit = data.audits[a];
      // An audit names no version, so a pass may belong to another one than the
      // version installed. A warning or a failure is still worth showing.
      var passed = audit.status === "pass";
      if (passed) passReplaced = true;
      var look = audit.status === "warn" || audit.status === "fail" ? audit.status : "unknown";
      html += '<div class="skills-audit-item">' +
        '<span>' + escapeHtml(audit.name) + '</span>' +
        '<span class="skills-audit-badge ' + look + '">' + escapeHtml(passed ? "Version unknown" : audit.status.toUpperCase()) + '</span>' +
      '</div>';
    }
    html += '</div>';
    if (passReplaced) {
      html += '<div class="skills-audit-note">skills.sh does not say which version an audit checked, so a pass is not shown here. The version you install may be a different one.</div>';
    }
    html += '</div>';
  }

  // Installed on
  if (data.installedOn && data.installedOn.length) {
    html += '<div class="skills-meta-block">' +
      '<div class="skills-meta-label">Installed On</div>' +
      '<div class="skills-platform-list">';
    for (var p = 0; p < data.installedOn.length; p++) {
      var plat = data.installedOn[p];
      html += '<div class="skills-platform-item">' +
        '<span>' + escapeHtml(plat.name) + '</span>' +
        '<span class="skills-platform-count">' + escapeHtml(plat.installs) + '</span>' +
      '</div>';
    }
    html += '</div></div>';
  }

  html += '<div class="skills-meta-block skills-install-box" aria-live="polite"></div>';

  html += '</div>'; // end sidebar
  html += '</div>'; // end detail

  contentEl.innerHTML = html;
  refreshIcons(contentEl);

  view.listed = data.skillMd;
  paint();
}

// Text from outside, escaped, with every character that cannot be seen drawn as its code.
function drawn(text) {
  return escapeHtml(text).replace(/(?![\n\r\t])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu, function (c) {
    return '<span class="skills-unseen">U+' + c.codePointAt(0).toString(16).toUpperCase().padStart(4, "0") + '</span>';
  });
}
// The whole SKILL.md as the agent reads it. The console makes no list of the tools.
function asText(text) {
  var shown = drawn(text).replace(/allowed-tools/gi, '<mark>$&</mark>');
  var note = /allowed-tools/i.test(text) ? '<div class="skills-source-line">This skill names allowed-tools: tools the agent may then use without asking. They are marked in the text.</div>' : '';
  // The parser drops a first line end of a <pre>, so it is given one to drop.
  return note + '<pre class="skills-raw" tabindex="0">\n' + shown + '</pre>';
}

// The commit, its files and its SKILL.md. Everything in it is text from outside
// and is escaped.
function sourceHtml() {
  var look = view.look;
  if (!look) {
    if (!view.failed) return '<div class="skills-audit-note">Reading the repository...</div>';
    return view.listed ? '<div class="skills-detail-section-title">SKILL.md as skills.sh shows it</div><div class="skills-detail-md">' + cleanContentHtml(view.listed) + '</div>' : '';
  }
  var scripts = look.files.filter(function (f) { return f.script; }).length;
  var total = look.files.reduce(function (sum, f) { return sum + f.size; }, 0);
  function tag(word) { return word ? ' <span class="skills-audit-badge unknown">' + word + '</span>' : ''; }
  var rows = look.files.map(function (f) {
    return '<li><span>' + drawn(f.path) + tag(f.script && "script") + tag(f.executable && "executable") + '</span><span>' + formatBytes(f.size) + '</span></li>';
  }).join("");
  return '<div class="skills-source-line">Commit <a href="' + escapeHtml("https://github.com/" + view.source + "/tree/" + look.commit) + '" target="_blank" rel="noopener noreferrer">' + escapeHtml(look.commit.slice(0, 7)) + '</a></div>' +
    (look.folder ? '' : '<div class="skills-source-line">This skill is the root of its repository: every file of the repository is installed.</div>') +
    '<details class="skills-files"' + (window.matchMedia("(max-width: 768px)").matches ? '' : ' open') + '><summary>Files: ' + look.files.length + ', ' + formatBytes(total) + '. Scripts: ' + scripts + '.</summary><ul>' + rows + '</ul></details>' +
    (look.leftOut.length ? '<div class="skills-source-line">Left out, never written: ' + drawn(look.leftOut.map(function (l) { return l.path + " (" + l.why + ")"; }).join(", ")) + '</div>' : '') +
    '<div class="skills-detail-section-title">SKILL.md</div>' + asText(look.skillMd);
}

function paint() {
  var source = contentEl.querySelector(".skills-source");
  var box = contentEl.querySelector(".skills-install-box");
  if (!view || !source || !box) return;
  source.innerHTML = sourceHtml();
  box.innerHTML = buildInstallButtonsHtml();
  refreshIcons(box);
  attachInstallHandlers(box, view.source, view.skill);
}

function installSkill(source, skill, scope, commit) {
  // Set all install buttons in the detail view to installing state
  var btns = contentEl.querySelectorAll(".skills-install-btn:not(.installed-state)");
  for (var i = 0; i < btns.length; i++) {
    btns[i].disabled = true;
    btns[i].classList.add("installing");
    btns[i].innerHTML = '<div class="skills-btn-spinner"></div> Installing...';
  }

  function refused(why) { handleSkillInstalled({ skill: skill, scope: scope, success: false, error: why }); }
  fetch(basePath() + "api/install-skill", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ source: source, skill: skill, commit: commit, scope: scope }),
  }).then(function (res) {
    if (!res.ok) return res.json().then(function (data) { refused(data.error); });
  }).catch(function () { refused("the console did not answer"); });
}

export function handleSkillInstalled(msg) {
  var skill = msg.skill;
  var scope = msg.scope;
  var success = msg.success;

  if (success) {
    // Update installedSkills cache
    var existing = installedSkills[skill];
    if (existing) {
      if (existing.kept) existing.kept = existing.kept.filter(function (s) { return s !== scope; });
      if (existing.scope !== scope && existing.scope !== "both") {
        existing.scope = "both";
      }
    } else {
      installedSkills[skill] = { scope: scope };
    }

    // Invalidate skills data cache so list refreshes with updated badges
    skillsData = {};

    // If we're on the installed tab, refresh it
    if (activeTab === "installed" && currentView === "list") {
      loadInstalledSkills();
    }
  } else {
    // Show error toast
    showToast("Failed to install " + skill + (msg.error ? ": " + msg.error : ""), "error");
  }
  if (msg.warning) showToast(msg.warning, "warn");
  if (view && view.skill === skill) {
    view.note = success ? msg.warning : "Not installed: " + msg.error;
    paint();
  }
}

function uninstallSkill(skill, scope) {
  // Set the uninstall button to loading state
  var unBtn = contentEl.querySelector('.skills-uninstall-btn[data-scope="' + scope + '"]');
  if (unBtn) {
    unBtn.disabled = true;
    unBtn.classList.add("uninstalling");
    unBtn.innerHTML = '<div class="skills-btn-spinner small"></div>';
  }

  fetch(basePath() + "api/uninstall-skill", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ skill: skill, scope: scope }),
  }).catch(function () {
    if (unBtn) {
      unBtn.disabled = false;
      unBtn.classList.remove("uninstalling");
      unBtn.innerHTML = iconHtml("x");
    }
  });
}

export function handleSkillUninstalled(msg) {
  var skill = msg.skill;
  var scope = msg.scope;
  var success = msg.success;

  if (success) {
    // Invalidate skills data cache so list refreshes
    skillsData = {};

    fetchInstalledSkills().then(paint);

    // If we're on the installed tab, refresh it
    if (activeTab === "installed" && currentView === "list") {
      loadInstalledSkills();
    }
  } else {
    showToast("Failed to uninstall " + skill + (msg.error ? ": " + msg.error : ""), "error");
    // Re-enable the uninstall button
    var unBtn = contentEl.querySelector('.skills-uninstall-btn[data-scope="' + scope + '"]');
    if (unBtn) {
      unBtn.disabled = false;
      unBtn.classList.remove("uninstalling");
      unBtn.innerHTML = iconHtml("x");
      refreshIcons(unBtn);
    }
  }
}

// Both places are always offered: one that holds the skill says that it is replaced.
function buildInstallButtonsHtml() {
  var info = getInstalledInfo(view.skill);
  var look = view.look;
  var html = '<div class="skills-install-actions">';
  ["project", "global"].forEach(function (scope) {
    var has = info && (info.scope === scope || info.scope === "both");
    var label = scopeLabel(scope);
    if (has) {
      html += '<div class="skills-installed-row"><div class="skills-installed-status compact">' + iconHtml("circle-check") + ' Installed (' + label + ')</div>' +
        (isKept(info, scope) ? '' : '<button class="skills-uninstall-btn" data-scope="' + scope + '" title="Uninstall (' + label + ')" aria-label="Uninstall (' + label + ')">' + iconHtml("x") + '</button>') + '</div>';
    }
    if (view.failed) return;
    html += '<button class="skills-install-btn' + (has || scope === "global" ? ' secondary' : '') + '" data-scope="' + scope + '"' + (look ? ' data-commit="' + escapeHtml(look.commit) + '"' : ' disabled') + '>' +
      iconHtml("download") + (has ? ' Replace the installed skill (' : ' Install (') + label + ')</button>';
  });
  if (view.failed) html += '<div class="skills-audit-note">' + escapeHtml(view.failed) + '</div><button class="skills-install-btn secondary skills-retry">Try again</button>';
  else if (!look) html += '<div class="skills-audit-note">Install waits until the repository has been read.</div>';
  if (view.note) html += '<div class="skills-audit-note">' + escapeHtml(view.note) + '</div>';
  return html + keptNote(info) + '</div>';
}

function attachInstallHandlers(container, source, skill) {
  var btns = container.querySelectorAll(".skills-install-btn");
  for (var i = 0; i < btns.length; i++) {
    (function (btn) {
      btn.addEventListener("click", function () {
        if (btn.classList.contains("skills-retry")) lookUp(view);
        else installSkill(source, skill, btn.dataset.scope, btn.dataset.commit);
      });
    })(btns[i]);
  }
  var unBtns = container.querySelectorAll(".skills-uninstall-btn");
  for (var j = 0; j < unBtns.length; j++) {
    (function (btn) {
      btn.addEventListener("click", function () {
        var scope = btn.dataset.scope;
        uninstallSkill(skill, scope);
      });
    })(unBtns[j]);
  }
}
