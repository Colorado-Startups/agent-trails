# Contributing

| ✅ Standard CI order | Command |
| --- | --- |
| 1 Install | `npm ci --ignore-scripts --no-audit --no-fund` |
| 2 Typecheck | `npm run typecheck` |
| 3 Test | `npm test` |
| 4 Catalog demo | `npm run demo` |
| 5 Ranking demo | `npm run rank:demo` |
| 6 Setup preview | `node src/cli.ts setup preview --demo --public-cleared --json` |

## Synthetic local probes

| Boundary | Rule |
| --- | --- |
| Scope | Follow [ACP setup projection and sandbox](README.md#acp-setup-projection-and-sandbox), [OpenCode Desktop synthetic workspace](README.md#opencode-desktop-synthetic-workspace), and [Synthetic Team handoffs](README.md#synthetic-team-handoffs) |
| Data | Protocol probes send scripted fixtures only to loopback. Never submit a prompt during native UI checks. |
| Native proof | Check picker IDs, effort and Build/Plan in isolation. Star a synthetic model, reload, verify persistence and remove only that star. Protocol checks cannot prove this. |
| Privacy | Keep catalogs, evidence, observations, transcripts, screenshots, sandboxes, outputs, private links, and private paths out of Git |
| Network | No upload or telemetry step exists; do not add one |

## Patch terms

| Topic | Requirement |
| --- | --- |
| Original work | Contribute original work and credit design influences in the README table; do not copy data or code |
| License | Contributions are Apache-2.0 |
| Identity | Use no personal details; sign off with `git commit -s` and your GitHub noreply address |
| Review | After checks pass, a fresh cross-family review at the pinned head SHA gives the verdict |
| Publication | Review is not approval to publish. Obtain separate approval before pushing or publishing |
