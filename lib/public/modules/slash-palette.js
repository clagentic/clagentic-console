// slash-palette.js - which slash commands the composer palette offers for what
// is typed, and how one row reads. Pure: no DOM, no store.

import { escapeHtml } from './escape-html.js';

/**
 * The commands the palette draws from. What the agent reported is used as it
 * is. The console's own fallback list is used only while the agent has reported
 * no built-in at all (before its first report, or an agent that has none), and
 * never for a name the agent did report.
 * @param {Array<{name:string,type?:string}>} fallback
 * @param {Array<{name:string,type?:string}>} reported
 */
export function paletteCommands(fallback, reported) {
  var list = reported || [];
  var reportsBuiltins = list.some(function (c) { return c.type === 'builtin'; });
  if (reportsBuiltins) return list.slice();
  var reportedNames = new Set(list.map(function (c) { return c.name; }));
  return fallback.filter(function (c) { return !reportedNames.has(c.name); }).concat(list);
}

/**
 * Commands whose name, or one of whose aliases, contains the typed text.
 * @param {Array<{name:string,aliases?:string[]}>} commands
 * @param {string} filter  text after the slash
 */
export function matchSlashCommands(commands, filter) {
  var query = String(filter || '').toLowerCase();
  return commands.filter(function (c) {
    if (c.name.toLowerCase().indexOf(query) !== -1) return true;
    return Array.isArray(c.aliases) && c.aliases.some(function (a) {
      return typeof a === 'string' && a.toLowerCase().indexOf(query) !== -1;
    });
  });
}

/**
 * The inner markup of one palette row: the command, its argument hint when the
 * agent gave one, and its description.
 */
export function slashItemHtml(c) {
  var hint = c.argumentHint ? '<span class="slash-hint">' + escapeHtml(c.argumentHint) + '</span>' : '';
  return '<span class="slash-cmd">/' + escapeHtml(c.name) + '</span>' + hint +
    '<span class="slash-desc">' + escapeHtml(c.desc || '') + '</span>';
}
