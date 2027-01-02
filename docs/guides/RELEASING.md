# Releasing

Every release is a run of the `Release` workflow (GitHub Actions, "Run workflow").

## Beta

Run it on `main` with type `beta`. It publishes `X.Y.Z-beta.N` to npm's `beta`
tag and makes a pre-release page.

## Stable

Run it on `main` with type `release`. The second field names the beta to promote;
empty takes the latest promotable one. The run builds `X.Y.Z` from that beta's
commit, publishes it as `latest`, and brings the version files back to `main`.

## Order

Cut a beta, try it, then promote it. A stable release is built from the chosen
beta's own commit, including its `release.config.js` and `release.yml`. A change
to how releases are made must be in the beta that becomes stable, not only on
`main`.

## The release page

It holds the install command and a link to `CHANGELOG.md` at the tag, not the
list of changes. For a stable release, `docs/releases/X.Y.Z.md` (at most 60,000
characters) in the promoted beta's commit is the text of the page, before the link.

## When a run is red

Read which step failed. Never start the same release again.

- No tag was pushed: nothing is out. Fix the cause and release as usual.
- Tag and package are out: run the workflow on `main` with type `finish` and the
  tag (`v1.2.3` or `v1.2.3-beta.4`) in the second field. It makes the missing
  page and, for the newest stable tag, brings what the release changed to
  `main`. It tags nothing and publishes nothing to npm. npm can take a quarter
  of an hour to show a new version.
- Tag is out but npm never shows the version: `finish` refuses. Release again.
