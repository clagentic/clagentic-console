// project-unread.js - Clear cross-project unread counts from the UI.
// The server owns the counts: mark_cross_project_read zeroes this client's
// entries for a slug and re-broadcasts the project list, so every badge
// refreshes from that broadcast. Nothing here sets a local count.

import { store } from './store.js';
import { getWs } from './ws-ref.js';

// Slugs of the projects that have unread, in list order. `excludeSlug` leaves
// out the open project, whose unread the badges never show.
export function unreadSlugs(projects, excludeSlug, folderName) {
  var out = [];
  for (var i = 0; i < projects.length; i++) {
    var p = projects[i];
    if (!(p.unread > 0) || p.slug === excludeSlug) continue;
    if (folderName !== undefined && p.folderName !== folderName) continue;
    out.push(p.slug);
  }
  return out;
}

// One mark_cross_project_read per slug, behind the send guard the other menu
// items use. Returns how many were sent.
export function markProjectsRead(slugs) {
  var ws = getWs();
  if (!ws || !store.get('connected')) return 0;
  for (var i = 0; i < slugs.length; i++) {
    ws.send(JSON.stringify({ type: "mark_cross_project_read", slug: slugs[i] }));
  }
  return slugs.length;
}
