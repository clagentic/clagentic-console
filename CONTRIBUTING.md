# Contributing

Bug fixes and documentation improvements are welcome — open a PR directly.

Feature PRs require an issue first: https://github.com/clagentic/clagentic-console/issues

Large refactors and new dependencies need prior discussion before any code is written.

## Stands alone

Clagentic: Console requires no other tool. Integrations are optional and detected at runtime. Nothing specific to one deployment or one consumer goes in the product. The README lists the requirements.

## Pull request checklist

- [ ] If this change adds or changes an agent-facing feature (a verb, flag, address form, result code, sender field or session behaviour that agents can see), it updates [docs/guides/AGENT-GUIDE.md](docs/guides/AGENT-GUIDE.md), the canonical place where agent-facing features are documented.

## Tests

A test run has a home of its own: `test/helpers/per-process-tmpdir.js` gives every test process a temporary `HOME` and `USERPROFILE` and takes `SUDO_USER` and your console home and config variables away, and the test files that start the console or open its store require it themselves, so running one of them with `node --test` is safe too. Any other direct call of `node` that loads something under `lib/` needs a throwaway `HOME`, `USERPROFILE` and `CLAGENTIC_CONSOLE_HOME` and no `SUDO_USER`, because loading the configuration looks for older data in the home and copies it.

## Before a release

Run `node scripts/check-os-users-install.js <account>` on a Linux host, as root, with an existing account that is not root. It packs and installs this checkout into a throwaway prefix with a throwaway home, starts the console in os-users mode and says for each step whether an agent of a person with that account ran as it, and whether the account could connect to the control socket or read the data folder. It needs npm, git and the network for the install. It is a check for people: no workflow runs it and nothing waits on it.

Contributions are accepted under FSL-1.1-MIT, the project license (see `LICENSE`).

