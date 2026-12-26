var personFiles = require('./person-files');
var skillDiscovery = require('./sdk-skill-discovery');
var workflowDiscovery = require('./sdk-workflow-discovery');
var _defaultDiscoverSkillsWithMeta = require('./sdk-skill-discovery').discoverSkillsWithMeta;
var _defaultMergeSkillsWithMeta = require('./sdk-skill-discovery').mergeSkillsWithMeta;
var _defaultDiscoverWorkflows = require('./sdk-workflow-discovery').discoverWorkflows;

// Build enriched {name, desc, type, argumentHint?, aliases?}[] from three sources:
//   1. skillMeta (highest priority) — type:'skill'
//   2. workflowMeta               — type:'workflow'
//   3. CLI-emitted entries not covered above — type:'builtin'; desc, argumentHint
//      and aliases are what the agent reported (desc '' when it reported none)
//
// cliSlashCommands: string[] (init event) or SlashCommand-shaped objects
// {name, description, argumentHint, aliases, builtin} (supportedCommands() or a
// commands-changed push). `fns.hiddenBuiltins` names the built-ins the adapter
// declares terminal-only; `fns.known` is the previous palette list, whose
// details a later plain-name report keeps.
// cwd: working directory used for skill/workflow discovery
//
// The optional third argument `fns` allows callers to inject alternative
// discovery functions — used by sdk-message-processor.js to pass its
// context-injected mocks so tests remain hermetic. `fns.homeOverride`
// (lr-3ccc78) is forwarded to discoverSkillsWithMeta as the global skills
// home for a shared multi-user daemon — see that function's own doc comment.
//
// Both discovery calls are wrapped in try/catch so a missing .claude directory
// on disk never prevents slash commands from reaching the frontend.
function buildEnrichedSlashCommands(cliSlashCommands, cwd, fns) {
  var discoverSkillsWithMeta = (fns && fns.discoverSkillsWithMeta) || _defaultDiscoverSkillsWithMeta;
  var mergeSkillsWithMeta = (fns && fns.mergeSkillsWithMeta) || _defaultMergeSkillsWithMeta;
  var discoverWorkflows = (fns && fns.discoverWorkflows) || _defaultDiscoverWorkflows;
  var homeOverride = (fns && fns.homeOverride) || null;

  var fsSkillsMeta = [];
  try { fsSkillsMeta = discoverSkillsWithMeta(cwd, homeOverride); } catch (e) {}
  var skillMeta = [];
  try { skillMeta = mergeSkillsWithMeta([], fsSkillsMeta); } catch (e) {}

  var workflowMeta = [];
  try { workflowMeta = discoverWorkflows(cwd); } catch (e) {}

  var seen = new Set();
  var combined = [];

  // Priority 1: skills with descriptions
  for (var i = 0; i < skillMeta.length; i++) {
    var s = skillMeta[i];
    if (!seen.has(s.name)) {
      seen.add(s.name);
      combined.push({ name: s.name, desc: s.description || '', type: 'skill' });
    }
  }
  // Priority 2: workflows with descriptions
  for (var j = 0; j < workflowMeta.length; j++) {
    var w = workflowMeta[j];
    if (!seen.has(w.name)) {
      seen.add(w.name);
      combined.push({ name: w.name, desc: w.description || '', type: 'workflow' });
    }
  }
  // Priority 3: CLI-emitted entries not covered above (builtins). An object
  // entry carries what the agent reports; a plain name carries only itself.
  var hidden = new Set((fns && fns.hiddenBuiltins) || []);
  var known = knownByName((fns && fns.known) || []);
  var cli = cliSlashCommands || [];
  for (var k = 0; k < cli.length; k++) {
    var entry = cli[k];
    var isObject = typeof entry === 'object' && entry !== null;
    var name = isObject ? entry.name : entry;
    if (!name || seen.has(name)) continue;
    // A declared terminal-only name is dropped when the agent marks it as its
    // own built-in; a plain name has no marker, so the declaration decides.
    if (hidden.has(name) && (!isObject || entry.builtin === true)) continue;
    seen.add(name);
    var out = { name: name, desc: '', type: 'builtin' };
    var details = isObject ? entry : null;
    // A plain name (the init event's shape) falls back to what an earlier
    // object report said about the same name.
    if (!details && known[name]) details = known[name];
    if (details) {
      var desc = details.description || details.desc;
      if (typeof desc === 'string') out.desc = desc;
      if (typeof details.argumentHint === 'string' && details.argumentHint) out.argumentHint = details.argumentHint;
      if (Array.isArray(details.aliases) && details.aliases.length) out.aliases = details.aliases.slice();
    }
    combined.push(out);
  }
  return combined;
}

// The two discovery functions for a person in os-users mode, from one read as
// that account: a promise of `fns` members for buildEnrichedSlashCommands.
// The global part is the person's own home.
function discoveryAs(who, cwd) {
  var skillWants = skillDiscovery.skillWants(cwd, who.home);
  var wants = skillWants.concat(workflowDiscovery.workflowWants(cwd, who.home));
  return personFiles.readAs(who, 'skill and workflow lists', wants).then(function (answers) {
    var skills = skillDiscovery.skillsWithMeta(skillDiscovery.skillsIn(skillWants, answers.slice(0, skillWants.length)));
    var workflows = workflowDiscovery.workflowsIn(answers.slice(skillWants.length));
    return {
      discoverSkillsWithMeta: function () { return skills; },
      discoverWorkflows: function () { return workflows; },
    };
  });
}

// Index of an earlier palette list by name, for entries worth carrying forward.
function knownByName(list) {
  var byName = Object.create(null);
  for (var i = 0; i < list.length; i++) {
    var e = list[i];
    if (e && typeof e === 'object' && e.name && e.type === 'builtin') byName[e.name] = e;
  }
  return byName;
}

module.exports = { buildEnrichedSlashCommands: buildEnrichedSlashCommands, discoveryAs: discoveryAs };
