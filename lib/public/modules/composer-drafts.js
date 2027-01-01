// composer-drafts.js - text in the composer that was not sent, kept in this
// browser for one person, one project and one conversation. A conversation is
// named by its lasting id; while it has none, by the console's mark for this run
// and the session's number. No DOM here: input.js hands over the composer.

var PREFIX = "clagentic-console-draft:";
var GIVEN_BACK = "clagentic-console-given-back:";
var MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
var MAX_DRAFTS = 50;
var MAX_GIVEN_BACK = 200;

// key -> what storage refused to take, and everything while nobody is named.
var memory = new Map();
// new name -> old name, still stored because storage refused the new one.
var heldUnder = new Map();
// Text that went along to another session: {from, to}, until `to` is stored.
var carried = null;
var composer = null;
var person = null; // unknown until a connect names it; nothing is stored until then
var slug = "";
var mark = "";
var leaving = false;
// The draft on screen. sig is what the composer held when last written or read,
// so a page left behind does not write over a newer text.
var shown = null;
var looseAside = "";
var attachmentsLost = false;
var onPerson = [];

function warn(what, err) { console.warn("[composer-drafts] " + what + ":", (err && err.message) || err); }

function load(key) {
  try {
    var raw = memory.has(key) || person === null ? memory.get(key) : localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch (err) {
    warn("could not read", err);
    return null;
  }
}

// Whether storage took it. null removes the key.
function write(key, value) {
  memory.delete(key);
  if (person === null) {
    if (value !== null) memory.set(key, JSON.stringify(value));
    return false;
  }
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
    var old = heldUnder.get(key);
    if (old) { heldUnder.delete(key); write(old, null); }
    return true;
  } catch (err) {
    warn("could not save", err);
    if (value !== null) memory.set(key, JSON.stringify(value));
    return false;
  }
}

function save(key, draft) {
  var empty = !draft || !draft.text && !draft.pastes.length && !draft.aside;
  return write(key, empty ? null : Object.assign(draft, { at: Date.now() }));
}

function join(first, second) { return [first, second !== first && second].filter(Boolean).join("\n\n"); }
function keyOf(id, cli) { return PREFIX + JSON.stringify([person, slug, cli || [mark, id]]); }
function sigOf(c) { return JSON.stringify([c.text, c.pastes.map(function (p) { return p.text; }), c.attached]); }

function move(from, to) {
  // While the old name stands in for the new one, the page holds the later text.
  var draft = from !== to && heldUnder.get(to) !== from && load(from);
  if (!draft) return;
  // The old name first, which makes room for the new one.
  save(from, null);
  if (save(to, draft) || person === null) return;
  save(from, draft);
  heldUnder.set(to, from);
}

/** Hands over the composer: read() -> {text, pastes, attached}; write(text, pastes), pastes null leaves them; empty(). */
export function registerDraftComposer(c) {
  composer = c;
  window.addEventListener("pagehide", keepDraft);
}

/** Calls fn(person) once the person of this page is known. */
export function onDraftPerson(fn) {
  if (person !== null) fn(person);
  else onPerson.push(fn);
}

/** Whether the page is loading itself anew because another person signed in. */
export function isPageLeaving() { return leaving; }

function prune() {
  try {
    var mine = PREFIX + "[" + JSON.stringify(person) + ",";
    var found = [];
    for (var i = 0; i < localStorage.length; i++) {
      var key = localStorage.key(i);
      if (key && key.indexOf(mine) === 0) found.push({ key: key, at: (load(key) || {}).at || 0 });
    }
    found.sort(function (a, b) { return b.at - a.at; });
    found.forEach(function (f, n) { if (n >= MAX_DRAFTS || Date.now() - f.at > MAX_AGE_MS) write(f.key, null); });
  } catch (err) {
    warn("could not clear old drafts", err);
  }
}

/** The info message of a connect: who the page is, and in which project. */
export function identifyDrafts(info) {
  if (person !== null && info.userId !== person) {
    keepDraft();
    leaving = true;
    // A browser may put a field's content back after a reload.
    composer.empty();
    location.reload();
    return;
  }
  var first = person === null;
  person = info.userId;
  slug = info.slug;
  mark = info.draftMark || "";
  if (!first) return;
  prune();
  onPerson.splice(0).forEach(function (fn) { fn(person); });
}

/** Writes the composer to the draft on screen if it changed. Answers whether storage holds it. */
export function keepDraft() {
  if (!shown || shown.away || !composer || leaving) return false;
  var now = composer.read();
  var sig = sigOf(now);
  if (sig !== shown.sig) {
    shown.sig = sig;
    var was = load(shown.key);
    shown.stored = save(shown.key, { text: now.text, pastes: now.pastes, attached: now.attached, aside: was && was.aside });
    if (shown.stored || person === null) dropCarried();
  }
  return shown.stored;
}

/** The session on screen got or changed its lasting id. */
export function nameDraft(id, cli) {
  // Only the draft of that very session, away behind a direct message or not.
  if (!shown || shown.id !== id || shown.slug !== slug || shown.mark !== mark) return;
  var key = keyOf(shown.id, cli);
  move(shown.key, key);
  shown.key = key;
  shown.unnamed = !cli;
}

// The name a session's draft goes by now, with what is kept under an earlier one moved there.
function claim(id, cli) {
  var key = keyOf(id, cli);
  var same = !!shown && shown.id === id && shown.slug === slug && shown.mark === mark;
  // A restart under an open page: an unbegun session's draft goes to the next unbegun one.
  var reborn = !!shown && shown.unnamed && !cli && shown.slug === slug && shown.mark !== mark;
  if (same || reborn) move(shown.key, key);
  else if (cli) move(keyOf(id, null), key);
  return { key: key, same: same, reborn: reborn };
}

/** change(draft) alters the kept draft of a session that does not have the composer. */
export function changeKeptDraft(id, cli, change) {
  if (leaving) return;
  var key = claim(id, cli).key;
  var draft = load(key) || { text: "", pastes: [] };
  var result = change(draft);
  save(key, draft);
  return result;
}

/**
 * A session is on screen: puts its draft in the composer.
 * carriedText comes along behind it; keepPastes keeps the pending pastes too;
 * takePastes false leaves the pastes to the caller.
 */
export function restoreDraft(id, cli, carriedText, keepPastes, takePastes) {
  var now = composer.read();
  if (leaving) return;
  var claimed = claim(id, cli), key = claimed.key;
  var draft = load(key) || { text: "", pastes: [] };
  if (!claimed.same && !claimed.reborn && draft.aside) {
    draft.text = join(draft.aside, draft.text);
    delete draft.aside;
    save(key, draft);
  }
  if (carried && (key === carried.from || !carried.to && !carriedText)) carried = null;
  else if (carried && !carried.to) carried.to = key;
  shown = { key: key, id: id, slug: slug, mark: mark, stored: true, own: draft.text, unnamed: !cli };
  attachmentsLost = !!draft.attached;
  composer.write(join(draft.text, carriedText), takePastes ? draft.pastes.concat(keepPastes ? now.pastes : []) : null);
  shown.sig = sigOf({ text: draft.text, pastes: draft.pastes, attached: composer.read().attached });
}

/** True once, when the draft on screen came back without its pictures or files. */
export function takeLostAttachments() {
  var lost = attachmentsLost && !composer.read().attached;
  attachmentsLost = false;
  return lost;
}

/** The text the draft on screen had when it was put in the composer. */
export function ownDraft() { return shown ? shown.own : ""; }

/** What the composer holds now is not to be written: the page changed it, not the person. */
export function acceptComposer() {
  if (shown) shown.sig = sigOf(composer.read());
}

/** The composer's text goes to another session, so it is no draft of this one once it is stored there. */
export function discardDraft() {
  if (shown && !shown.away) carried = { from: shown.key };
}

function dropCarried() {
  if (!carried || carried.to !== shown.key) return;
  var was = load(carried.from);
  save(carried.from, { text: "", pastes: [], aside: was && was.aside });
  carried = null;
}

/** Puts the draft away and leaves the composer to something else. True when one was on screen. */
export function releaseDraft() {
  if (!shown || shown.away) return false;
  keepDraft();
  shown.away = true;
  return true;
}

/** input_sync: what another page of this person typed is now in the composer. */
export function receivedDraft(text) {
  if (!shown || shown.away) return;
  var was = load(shown.key);
  // Its own browser has written it already, with the pastes this page lacks.
  if (!text || !was || was.text !== text) {
    shown.stored = save(shown.key, { text: text, pastes: text && was ? was.pastes : [], aside: was && was.aside });
  }
  acceptComposer();
}

/** Shows the kept draft, unless this composer was changed since it last read or wrote it. */
export function refreshDraft() {
  if (!shown || shown.away || sigOf(composer.read()) !== shown.sig) return;
  var draft = load(shown.key) || { text: "", pastes: [] };
  composer.write(draft.text, draft.pastes);
  acceptComposer();
}

/** Keeps a draft that makes way for another text in the composer. */
export function setAsideDraft(text) {
  if (!shown) { looseAside = join(looseAside, text); return; }
  var draft = load(shown.key) || { text: "", pastes: [] };
  draft.aside = join(draft.aside, text);
  save(shown.key, draft);
}

export function takeAsideDraft() {
  if (!shown) {
    var loose = looseAside;
    looseAside = "";
    return loose;
  }
  var draft = load(shown.key);
  var text = draft && draft.aside;
  if (!text) return "";
  // One write, so that the stored text is never gone before it is stored anew.
  draft.text = text;
  delete draft.aside;
  save(shown.key, draft);
  return text;
}

function givenBackList() { return load(GIVEN_BACK + JSON.stringify(person)) || []; }

/** Whether a page of this person already has the text of a handed-back message. */
export function isGivenBack(messageId) { return givenBackList().indexOf(messageId) !== -1; }

/** Remembers a handed-back message, only once its text is kept. */
export function rememberGivenBack(messageId) {
  if (!keepDraft() || isGivenBack(messageId)) return;
  write(GIVEN_BACK + JSON.stringify(person), givenBackList().concat(messageId).slice(-MAX_GIVEN_BACK));
}
