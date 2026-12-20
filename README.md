# Agent Trails

| ✅ Quickstart | 📦 Output |
| --- | --- |
| `npm run demo` | Grouped synthetic listings, all `unverified` |
| `npm run rank:demo` | Synthetic picks with assessments and reasons |
| `node src/cli.ts setup preview --demo --public-cleared --json` | Three synthetic profiles, no writes |

Requires Node.js 24 or newer. No install is needed for the demo because the CLI has no runtime dependencies. In this quickstart, `--public-cleared` only unlocks the synthetic `free-public` profile; it is not an attestation about real data. See [CONTRIBUTING.md](CONTRIBUTING.md) and [LICENSE](LICENSE).

```mermaid
flowchart LR
  A[📦 pinned exports] --> H[🔐 SHA-256 pins]
  H --> V[✅ allowlist validation]
  V --> C[🧾 catalog JSON]
  C --> J[🔗 exact group and ID joins]
  P[💲 price sidecar] --> J
  E[🧪 evidence sidecar] --> J
  J --> R[🏁 role status and picks]
  D[🧪 synthetic demo] --> V
```

## Commands

| Command | Result |
| --- | --- |
| `node src/cli.ts --pylon DIR --perks FILE [--perkules FILE] [--mine FILE] [--inventory FILE] [--plan ID] [--json]` | Preview pinned exports |
| `node src/cli.ts rank --catalog FILE --prices FILE [--evidence FILE] [filters] [--public-cleared] [--json]` | Rank local catalog and sidecars |

For detailed synthetic JSON, run `node src/cli.ts --demo --json` or `node src/cli.ts rank --demo --json`. Ranking filters also work with `--demo`.

In catalog mode, `--pylon DIR` expects `plans.json` and `logins.json` directly inside `DIR`. Both `--pylon` and `--perks` are required outside catalog `--demo`; ranking mode uses its own inputs. Catalog `--demo` cannot be combined with input flags. `--plan` may repeat. Ranking flags do not repeat.

## ACP setup projection and sandbox

| Mode | Command pattern | Writes | Proof boundary |
| --- | --- | --- | --- |
| Synthetic projection | `node src/cli.ts setup preview --demo --public-cleared [--full] [--json]` | None | Offline synthetic projection |
| Real projection | `node src/cli.ts setup preview --catalog FILE --inventory FILE --prices FILE [--evidence FILE] [--acp FILE] [--public-cleared] [--full] [--json]` | None | Aggregate-only output, even with `--json` |
| Sandbox preview | `node src/cli.ts setup preview --demo --public-cleared --sandbox DIR --port N --json` | None | Digest plus redacted field diffs |
| Sandbox apply | `node src/cli.ts setup apply --demo --public-cleared --sandbox DIR --port N --digest HEX --json` | Three managed files in `DIR` | Static verification of installed JSON |
| Sandbox rollback | `node src/cli.ts setup rollback --demo --sandbox DIR --port N --digest HEX --json` | Restores the recorded prior state | Receipt-bound undo |
| Optional probe | `node tests/desktop-probe.mjs` | Disposable workspace writes | macOS-only local ACP binary probe with a loopback recorder, not a UI test |

Real setup output redacts model identifiers and input paths. `--public-cleared` is a per-run public-data attestation. `--full` shows every role-qualified row; ranked mode shows the union of qualified role picks.

### Sandbox reproduction

Requires Python 3 for digest extraction.

```sh
root=$(mktemp -d "${TMPDIR:-/tmp}/agent-trails-demo-XXXXXX")
mkdir -m 700 "$root/workspace"
preview=$(node src/cli.ts setup preview --demo --public-cleared --sandbox "$root" --port 49152 --json)
digest=$(printf '%s' "$preview" | python3 -c 'import json,sys; print(json.load(sys.stdin)["digest"])')
node src/cli.ts setup apply --demo --public-cleared --sandbox "$root" --port 49152 --digest "$digest" --json
node src/cli.ts setup rollback --demo --sandbox "$root" --port 49152 --digest "$digest" --json
```

Use a fresh private temporary directory with a real `workspace` subdirectory. Do not point `--sandbox` at a real settings directory or project workspace.

| Contract | Meaning |
| --- | --- |
| Observed snapshot | `examples/acp.example.json` is data-only local input, not a live ACP read or entitlement proof |
| Pinned plugin | `adapters/devin-acp/index.js` is pinned by SHA-256 before rendering and again during static verification |
| Loopback endpoint | Loopback endpoint only. No provider credentials. |
| Static verification | Checks installed JSON structure, policies, defaults, labels, variants, scope, overrides, and plugin hash |
| Protocol proof | Not performed by setup apply; rollback remains independent of evidence and override files |
| Integration boundary | Live preview only; no native integration or upgrade path. The offline CLI never starts a server; the opt-in macOS loopback probes below are separate diagnostics |
| Desktop probe | Optional macOS ACP binary diagnostic over a loopback recorder, not a UI probe; it proves nothing about Devin UI behavior |
| Manual effort | Synthetic manual effort selection is required before a prompt |
| Undo depth | Sandbox rollback is one-step receipt undo |
| Local paths | Keep local catalogs, evidence, observations, sandboxes, and transcripts out of Git |

The sandbox rejects non-demo input, non-synthetic providers, profile blockers, unsafe roots, missing workspaces, override files, and real OpenCode configuration locations.

## Opt-in real-input workspace setup

| Mode | Command pattern | Writes | Proof boundary |
| --- | --- | --- | --- |
| Workspace preview | `node src/cli.ts setup preview --desktop GROUP --workspace DIR --catalog FILE --inventory FILE --prices FILE [--evidence FILE] [--acp FILE] [--public-cleared] [--full] [--json]` | None | Aggregate counts and digest only (profiles with blockers are rejected before preview) |
| Workspace apply | `node src/cli.ts setup apply --desktop GROUP --workspace DIR --digest HEX --catalog FILE --inventory FILE --prices FILE [--evidence FILE] [--acp FILE] [--public-cleared] [--full] [--json]` | `DIR/opencode.json` and receipt | Static verification of installed JSON and plugin SHA-256 |
| Workspace rollback | `node src/cli.ts setup rollback --desktop GROUP --workspace DIR --digest HEX [--json]` | Restores the recorded prior state | Receipt-bound, group-checked one-step undo |

| Contract | Meaning |
| --- | --- |
| Target scope | Requires an existing non-symlink directory owned by the current user with no group/other permission bits (`0700` or stricter); rejects root and home directories |
| Global settings guard | Unconditionally rejects real OpenCode global settings directories (`~/.config/opencode`, `~/.opencode`, `~/Library/Application Support/opencode`, `$XDG_CONFIG_HOME/opencode`, and children) because project-scoped `opencode.json` binds the plugin to one workspace directory and would block models in other projects |
| Activation (fail-closed) | OpenCode `2.6.3` or `2.6.6` must be launched with `AGENT_TRAILS_CLIENT=opencode-desktop` for the scoped workspace config; unmarked Desktop launches intentionally fail closed by removing all models and blocking all requests so unmanaged launches cannot bypass profile scope |
| Policy & plugin | Denies `provider.use`, `mcp.use`, and `websearch.use`, allows only verified providers from the chosen group, sets `update: "disable"`, and pins `adapters/devin-acp/` by SHA-256 with `client: "opencode-desktop"` |
| Strict redaction | Text and `--json` stdout/stderr remain aggregate-only and omit model IDs, provider names, labels, and paths |
| Overrides & undo | Rejects `opencode.jsonc`, `.opencode`, unmanaged `opencode.json`, and `OPENCODE_*CONFIG*` environment overrides on preview/apply; rollback bypasses overlays while enforcing receipt integrity and group match |

## Opt-in real-input Devin Desktop ACP profiles

| Mode | Command pattern | Writes | Proof boundary |
| --- | --- | --- | --- |
| ACP preview | `node src/cli.ts setup preview --acp-dir DIR --workspace DIR [--group GROUP] --catalog FILE --inventory FILE --prices FILE [--evidence FILE] [--acp FILE] [--public-cleared] [--full] [--json]` | None | Aggregate counts and digest only (blocked profiles fail closed) |
| ACP apply | `node src/cli.ts setup apply --acp-dir DIR --workspace DIR [--group GROUP] --digest HEX --catalog FILE --inventory FILE --prices FILE [--evidence FILE] [--acp FILE] [--public-cleared] [--full] [--json]` | `DIR/acp-*.json` (`0600`) and receipt | Static verification of mode `0600`, least-privilege policies, absence of `providers`, and plugin SHA-256 |
| ACP rollback | `node src/cli.ts setup rollback --acp-dir DIR [--group GROUP] --digest HEX [--json]` | Restores the recorded prior state | Receipt-bound, client-checked, group-checked one-step undo |

| Contract | Meaning |
| --- | --- |
| Target scope | Requires existing non-symlink `DIR` and `--workspace` owned by the current user with no group/other permission bits (`0700` or stricter); rejects root and home directories |
| Global settings guard | Unconditionally rejects global OpenCode, Devin, and Windsurf directories (`~/.config/opencode`, `~/.opencode`, `~/Library/Application Support/opencode`, `$XDG_CONFIG_HOME/opencode`, `~/.windsurf`, `~/.devin`, `~/Library/Application Support/Devin`, `~/Library/Application Support/Windsurf`, and children) |
| Group selection | Omitting `--group` targets all three `acp-{free-private,free-public,included-private}.json` files via per-file atomic replace and fails closed if any group is blocked (an abrupt `SIGKILL` mid-commit leaves `.agent-trails.lock` and fails closed for manual cleanup); passing `--group GROUP` targets only `acp-GROUP.json` with an isolated receipt (`.agent-trails-acp-GROUP.json`) |
| Least-privilege policies | Denies `provider.use`, `mcp.use`, and `websearch.use`, allows only verified providers from the group, sets `update: "disable"`, omits any `providers` block, and pins `adapters/devin-acp/` by SHA-256 with `client: "devin-acp"` |
| Activation (fail-closed) | OpenCode `2.6.3` or `2.6.6` must be launched with `AGENT_TRAILS_CLIENT=devin-acp` for the scoped workspace; unmarked launches fail closed by removing all models and blocking all requests |
| Strict redaction | Text and `--json` stdout/stderr remain aggregate-only and omit model IDs, provider names, labels, and paths |
| Overrides & undo | Rejects `opencode.json`, `opencode.jsonc`, `.opencode`, unmanaged selected `acp-*.json`, and desktop `OPENCODE_*` config environment overrides on preview/apply; rollback bypasses overlays while enforcing receipt integrity, `client: "devin-acp"`, and group match |

### Real-input Team workspace

| Mode | Command pattern | Writes | Proof boundary |
| --- | --- | --- | --- |
| Team preview | `node src/cli.ts setup preview --desktop GROUP --workspace DIR --team --roster FILE --port N [--client opencode-desktop\|devin-acp] --catalog FILE --inventory FILE --prices FILE [--evidence FILE] [--acp FILE] [--public-cleared] [--json]` | None | Aggregate counts and digest only (validates top-5 picks, version/effort match, and disjoint reviewer family) |
| Team apply | `node src/cli.ts setup apply --desktop GROUP --workspace DIR --team --roster FILE --port N [--client opencode-desktop\|devin-acp] --digest HEX --catalog FILE --inventory FILE --prices FILE [--evidence FILE] [--acp FILE] [--public-cleared] [--json]` | `DIR/opencode.json` and receipt | Static verification of installed JSON, permissions, policies, and plugin SHA-256 |
| Team rollback | `node src/cli.ts setup rollback --desktop GROUP --workspace DIR --team [--client opencode-desktop\|devin-acp] --digest HEX [--json]` | Restores the recorded prior state | Receipt-bound undo requiring matching group, client, and team mode |

The roster file is `{ "version": 1, "workers": [...] }` where each worker has exact keys `agent`, `group`, `id`, `version`, `effort`, `family`, and `pool` (for example `alpha-vendor/lead-a`, `beta-vendor/writer-a`, `gamma-vendor/reviewer-a`). Extra fields such as `trials` and duplicate worker IDs are rejected.

| Contract | Meaning |
| --- | --- |
| Fail-closed gate | `adapters/devin-acp/` requires OpenCode `2.6.3` or `2.6.6`, matching `AGENT_TRAILS_CLIENT`, exact workspace directory, exact `(agent, id, effort)` match, and HTTP `204` from `POST http://127.0.0.1:<port>/team/authorize` (`createTeamGate` in `src/team.ts`) |
| Least-privilege policies | Denies `provider.use`, `mcp.use`, and `websearch.use`, allowing only providers referenced by the validated roster; omits any `providers` block |
| Agent permissions | `team` denies all tools (`steps: 1`); `research` and `reviewer` allow `read` only; `writer` allows `edit` only; `shell`, `subagent`, and `external_directory` remain denied across all specialist and manual modes |
| Strict redaction | Text and `--json` stdout/stderr remain aggregate-only and omit model IDs, provider names, families, pools, and paths |
| Rollback isolation | Ordinary rollback cannot undo a team workspace, and team rollback requires matching `group`, `client`, and team mode |

### Real-input Team run

| Mode | Command pattern | Writes | Proof boundary |
| --- | --- | --- | --- |
| Team run | `node src/cli.ts team run --desktop GROUP --workspace DIR --roster FILE --intent simple\|research\|change --prompt TEXT [--test-cmd CMD] [--client opencode-desktop\|devin-acp] [--timeout-ms N] --catalog FILE --inventory FILE --prices FILE [--evidence FILE] [--acp FILE] [--public-cleared] [--json]` | Scoped `DIR/opencode.json` for the run duration, rolled back in `finally` | Aggregate trace, step count, `$0` cost check, gate counters, and rollback status |

| Contract | Meaning |
| --- | --- |
| Loopback gate | Starts `createTeamGate(0)` on `127.0.0.1`, applies the team workspace with the bound port, and closes the gate before rollback |
| Fresh primary sessions | Runs `opencode run --standalone --archived --session <id> --agent <agent> --model <model> --format json` per handoff on verified OpenCode `2.6.3` or `2.6.6` with `AGENT_TRAILS_CLIENT` matching `--client`; appends `#<effort>` only for non-default effort |
| Bounded host test | Optional `--test-cmd` (allowed only on `--intent change`) is tokenized without a shell, rejects unquoted shell metacharacters, strips `OPENCODE_*` and `AGENT_TRAILS_CLIENT`, limits stdout and stderr volume (aborts past 64 KiB), and stops before review on failure |
| Strict zero-cost abort | Every `step_finish` event must report finite numeric `cost === 0`; any nonzero, null, or missing cost disarms the gate, terminates the child process immediately, and exits with `status: "stopped"` and `reason: "nonzero-cost"` |
| Strict redaction | Text and `--json` stdout/stderr remain aggregate-only and omit model IDs, provider names, families, pools, prompts, test commands, and paths |
| Guaranteed rollback | Restores prior workspace state via `rollbackTeamWorkspace` inside `finally`, including on errors, failed checks, cost aborts, and `SIGINT`/`SIGTERM` |

## OpenCode Desktop synthetic workspace

| Boundary | Contract |
| --- | --- |
| Workspace | One synthetic private workspace with one managed `workspace/opencode.json` |
| Group | Exactly `free-private`, `free-public`, or `included-private` |
| Public clearance | `--public-cleared` is required for `free-public` preview and apply, never for rollback |
| Client marker | Managed plugin options use `opencode-desktop`; the pin is checked before use |
| Endpoint | Loopback only, with no provider credentials |
| Default effort | Unchanged default effort stays blocked until an explicit qualified effort is selected |
| Undo | One-step undo only, scoped by the receipt inside the same private workspace |
| Probe | `node tests/opencode-probe.mjs` runs two projects on one isolated macOS Desktop backend, with separate loopback recorders |
| Expected diagnostic | On OpenCode 2.6.3 or 2.6.6, the synthetic loopback probe passes profile switch, reload, restart, session checks and rollback with 15 allowed requests and 0 prohibited requests. |
| Native proof | Not established. The probe sets `AGENT_TRAILS_CLIENT=opencode-desktop` only in its test process and does not test the native picker, favorites, or UI behavior. |
| Scope | Synthetic loopback fixtures only, never a real project or provider. |

Never point these commands at real projects, real settings directories, reused sessions, or existing OpenCode state. Use fresh temporary workspaces and fresh sessions only. Requires Python 3 for digest extraction.

```sh
root=$(mktemp -d "${TMPDIR:-/tmp}/agent-trails-desktop-XXXXXX")
mkdir -m 700 "$root/workspace"
group=free-private
preview=$(node src/cli.ts setup preview --desktop "$group" --demo --sandbox "$root" --port 49152 --json)
digest=$(printf '%s' "$preview" | python3 -c 'import json,sys; print(json.load(sys.stdin)["digest"])')
node src/cli.ts setup apply --desktop "$group" --demo --sandbox "$root" --port 49152 --digest "$digest" --json
node src/cli.ts setup rollback --desktop "$group" --demo --sandbox "$root" --port 49152 --digest "$digest" --json
```

For `group=free-public`, add `--public-cleared` to the preview and apply commands only. Rollback uses the digest and group already bound in the managed receipt. On reapply, use the undo digest returned by apply, not the new preview digest. A null digest means no undo remains.

## Synthetic Team handoffs

| Run from the repository root | Scope on OpenCode 2.6.3 or 2.6.6 |
| --- | --- |
| `node tests/desktop-probe.mjs --team` | Devin ACP protocol, not the native picker |
| `node tests/opencode-probe.mjs --team` | OpenCode Desktop backend, not the native UI |
| Expected diagnostic | 19 scenarios, 36 recorded model requests, 0 prohibited completions, and one expected stale-session rejection before dispatch. |

These counts are synthetic diagnostic expectations, not readiness evidence. Native product behavior is not established.

Team is the default only in the disposable `free-private` demo. Ordinary profiles still default to Build and deny child agents. The local coordinator starts a fresh primary session per handoff and selects the exact model and effort. Build and Plan remain manual controls.

| Scripted path | Model requests | Proof |
| --- | ---: | --- |
| Direct answer | 1 | No specialist |
| Research | 3 | A read-only worker returns a fixture marker |
| Change | 5 | One writer, one host content check and a different-family reviewer reading the result |

The remaining requests exercise failures and controls. A missing reviewer or exhausted pool stops before dispatch. A failed check, blocked review or timeout never replays an edit. No agent gets a shell. The fixture uses [explicit families and shared pools](examples/team.example.json), not live access claims. Budgets and the 60-second cooldown are local to one coordinator. Only one same-group alternate can be selected before work begins.

The loopback recorder scripts model replies, including throttling and review. It does not test a provider's rate limits or replace independent code review. Each probe rolls back its project config and removes its own disposable home. Real inputs stay preview-only.

## Ranking inputs

| File | Shape | Required rules |
| --- | --- | --- |
| Catalog | `{items, selectedPlanIds, listings}` | Only `listings` are read. Each row has a legitimate group, opaque ID, and `access: "unverified"` |
| Prices | `{checkedAt, scope, rows[]}` | One snapshot date and scope. Rows carry `group`, `id`, HTTPS `source`, `classification`, `input`, `output`, and `request` |
| Evidence | `{version: 1, rows[]}` | Rows carry identity, optional metadata, `checks`, and per-role trial `roles` |

Sidecar examples: [`examples/prices.example.json`](examples/prices.example.json) and [`examples/evidence.example.json`](examples/evidence.example.json). Local schemas: [`examples/inventory.json`](examples/inventory.json) and [`examples/mine.example.json`](examples/mine.example.json). Treat captures, local selections, transcripts, and JSON output as private. Keep them outside Git.

### Price validity

| Rule | Effect |
| --- | --- |
| Any positive input, output, or request rate | `nonzero`, blocked |
| Missing or null text input or output rate | `uncertain`, blocked |
| Zero text rates with missing or null request rate | `incomplete`, research only |
| Zero text and request rates | `zero`, eligible when evidence qualifies |
| Rates disagree with stated classification | `conflict`, blocked |
| Missing price row | Research gap, never zero |

Accepted `classification` strings are exactly `zero listed text rates`, `nonzero list price`, and `uncertain`. Rates are finite nonnegative numbers or unsigned decimal strings. Strings are scanned lexically for zero. In string rates, exponents, signs, and malformed values are rejected. Negative and nonfinite numeric rates are rejected. Dates are calendar dates interpreted as UTC, or ISO times with `Z` or an explicit offset, including fractional seconds.

### Evidence validity and trial attestation

| Input kind | Confidence | Allowed attestation |
| --- | --- | --- |
| `coding-agent` | High | Normalized comparable coding-agent trials, such as the methodology documented by [Artificial Analysis](https://artificialanalysis.ai/methodology/coding-agents-benchmarking) |
| `role` | Medium | Normalized comparable trials for the stated role, with the same task suite, seed policy, budget, tools, and scoring |
| `synthetic` | Low | Synthetic or seeded review trials that are explicitly labeled and still normalized |
| missing | None | Research gap |

| Check | Meaning when `true` |
| --- | --- |
| `entitlement` | Entitlement policy is independently confirmed as met |
| `costCoverage` | Cost and quota coverage policy is independently confirmed as met |
| `hardStop` | Hard-stop or overage protection policy is independently confirmed as met |
| `region` | Regional availability and use policy is independently confirmed as met |
| `retention` | Retention policy is independently confirmed as met |
| `training` | Training policy is independently confirmed as satisfied |
| `tools` | Tool-use policy and required tool posture are independently confirmed as met |
| `context` | Context and prompt-size policy is independently confirmed as met |

A true check means the policy is independently confirmed as met. In particular, `training` means the applicable training policy is satisfied; it does not mean permission to train.

The person preparing evidence attests that only normalized comparable role trials are entered. A lead, coder, or reviewer result must mean the same role across rows. Role runs can inspect the produced patch, debugging trace, and seeded review outcome. Do not mix unlike benchmarks, copy outcomes across roles, infer capability from marketing offers, or transfer evidence across model aliases. Version, effort, source, snapshot date, expiry, checks, and role results are all required before qualification.

## Ranking policy

| Condition | Status |
| --- | --- |
| Nonzero, uncertain, or conflicting price | Blocked |
| Explicit `false` safety or access check | Blocked |
| Future price, evidence, or result date | Blocked |
| Evidence expiry at or before the run time | Blocked |
| Public group without `--public-cleared` | Blocked |
| Auto, free-router, or latest alias | Blocked |
| Zero passed trials | Blocked |
| Missing price, request rate, true check, metadata, source, date, expiry, or role result | Research |
| Everything present, current, zero priced, and passing | Qualified |

`--public-cleared` is a per-run attestation that the workspace, attachments, tools, and history are all nonconfidential. It is never saved in data. Evidence older than the price snapshot or older than a result is stale and research only. There is no arbitrary TTL; expiry applies to the complete evidence snapshot.

Picks are verified qualified rows only. Within each group and role, picks sort by result kind (`coding-agent`, then `role`, then `synthetic`), pass fraction descending, and sample total descending. Ties break by exact ID ascending in JavaScript string order, not locale rules. At most five picks appear per group and role. Rows always retain the complete filtered list.

## Ranking flags

| Flag | Meaning |
| --- | --- |
| `--id TEXT` | Case-sensitive substring match on the opaque model ID |
| `--provider NAME` | Exact provider prefix before the first slash |
| `--group GROUP` | Exact `free-private`, `free-public`, or `included-private` |
| `--role ROLE` | One of `lead`, `coder`, or `reviewer`; default is all |
| `--status STATUS` | Keep only matching role assessments and drop empty rows |
| `--public-cleared` | Per-run public-data clearance attestation |
| `--json` | Emit detailed machine-readable output |

Text output is intentionally privacy-preserving for real inputs: aggregate counts only, no model IDs. The synthetic demo is detailed because it contains no private data. Use `--json` only when detailed local output is intended. Failures emit no partial output and no input paths.

## Input pins

| Input | Upstream pin | Required SHA-256 |
| --- | --- | --- |
| Pylon `plans.json` | [`08b4e0aa8f5c3e56e15fd8d118c9bae523b59716`](https://github.com/SoulCraft-Org/pylon/blob/08b4e0aa8f5c3e56e15fd8d118c9bae523b59716/catalog/plans.json) | `2f7d0e7955ec9062d9282956ebbc1d597af0d25e0ed13116b45e055ed4587957` |
| Pylon `logins.json` | [`08b4e0aa8f5c3e56e15fd8d118c9bae523b59716`](https://github.com/SoulCraft-Org/pylon/blob/08b4e0aa8f5c3e56e15fd8d118c9bae523b59716/catalog/logins.json) | `2384a10244530ba9f5a2f152c051f264b18adf51053a1c3149061c8080d4d5b6` |
| Perks `dist/perks.json` | [`eb56ab955eee081fad9071b5c7979a21c64f9ca2`](https://github.com/Colorado-Startups/perks/blob/eb56ab955eee081fad9071b5c7979a21c64f9ca2/dist/perks.json) | `22978c8b2e380ee96c20f092549d48c0566c29cf931aaa9ce3d1a76c41c8ccf3` |
| Perkules response contract | [`1918dc629daa75ce010cd27788c68e822a4270d5`](https://github.com/Colorado-Startups/perkules/blob/1918dc629daa75ce010cd27788c68e822a4270d5/worker/src/index.ts) | Public `GET /api/perks` shape |

## Output contract

| Field | Rule |
| --- | --- |
| `items` | Allowlisted `plan`, `guide`, `perk`, or `hub` rows only |
| `selectedPlanIds` | Sorted union of `have === true` plus `status === "use"` rows and repeated `--plan` IDs |
| `listings` | Inventory entries grouped only under `free-private`, `free-public`, and `included-private` |
| `access` | Always `unverified`; the CLI never infers access |
| Ranking `rows` | One row per filtered listing, with projected evidence metadata and per-role assessments |
| Ranking `picks` | Up to five verified qualified rows per group and role |
| Ranking `summary` | Counts by group, price kind, role, and status after filters |
| Failure | No partial output, no input paths, no raw parser errors |

## Design influences

| Source | Influence |
| --- | --- |
| [Artificial Analysis coding-agent methodology](https://artificialanalysis.ai/methodology/coding-agents-benchmarking) | Comparable coding-agent trial concepts |
| [OpenCode router design](https://github.com/s-berdia/Opencode_router) | Routing-policy design influence only |
| [Switchback design](https://github.com/Harville-Labs/switchback) | Model-selection design influence only |
| [OpenCode v2.6.3 ACP `config-option.ts`](https://github.com/anomalyco/opencode/blob/v2.6.3/packages/cli/src/acp/config-option.ts) | ACP config-option design influence only |
| [oz-acp `config-options.ts`](https://github.com/tariqwest/oz-acp/blob/main/src/config-options.ts) | ACP effort-option design influence only |
| [OpenCode v2.6.3 agents documentation](https://github.com/anomalyco/opencode/blob/v2.6.3/services/site/src/docs/content/agents.mdx) | Agent mode and permission-rule design influence only |

No data or code is copied from those projects.

## Limitations

| Limitation | Meaning |
| --- | --- |
| Offline only | Prepare pinned exports and sidecars elsewhere; this CLI never downloads them |
| Preview only | Selection is not entitlement and triggers no activation |
| Evidence bound | Ranking cannot verify access, measure quality, or fill missing evidence |
| Alias conservative | Auto, free-router, dynamic, and latest aliases are blocked because evidence cannot transfer safely |
| Additive Perkules import | An empty Perkules response never removes bundled perk rows |
| Public fields only | Login posture, membership data, redemption codes, transcripts, captures, and unrelated fields are discarded |
| Synthetic demo | `examples/` data is demonstrative and not a live catalog |
