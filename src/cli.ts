import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { INVENTORY_GROUPS, InputError, PERKS_PIN, PYLON_PIN } from '../adapters/public.ts';
import { parseRanking } from '../adapters/ranking.ts';
import { assembleCatalogDetailed, type CatalogSection } from './catalog.ts';
import { rank, type RankOutput } from './rank.ts';
import { projectProfiles, type Profile } from './setup.ts';
import {
  applyAcpProfiles,
  applySandbox,
  applyTeamWorkspace,
  applyWorkspace,
  previewAcpProfiles,
  previewSandbox,
  previewTeamWorkspace,
  previewWorkspace,
  rollbackAcpProfiles,
  rollbackSandbox,
  rollbackTeamWorkspace,
  rollbackWorkspace,
  SandboxError,
  validateAcpDirScope,
  validateAcpWorkspaceScope,
  validateWorkspaceScope,
  type AcpProfilesPreview,
  type SandboxApplyResult,
  type SandboxRollbackResult,
  type TeamClient,
  type TeamWorkspacePreview,
  type WorkspacePreview,
} from './sandbox.ts';
import { parseTeamRoster, type Intent } from './team.ts';
import { runTeamDriver, TeamRunError, type TeamRunResult } from './team-run.ts';
import { TransactionError } from './transaction.ts';
import { ROLES, type Catalog, type Group, type Listing, type Role, type Status } from './types.ts';

class UsageError extends Error {
  readonly detail?: string;

  constructor(detail?: string) {
    super(detail);
    this.detail = detail;
  }
}
class ReadError extends Error {}
class IntegrityError extends Error {}

type CliOptions = {
  help: boolean;
  json: boolean;
  demo: boolean;
  pylon?: string;
  perks?: string;
  perkules?: string;
  mine?: string;
  inventory?: string;
  plan: string[];
};

const STRING_FLAGS = new Set(['pylon', 'perks', 'perkules', 'mine', 'inventory', 'plan']);
const BOOLEAN_FLAGS = new Set(['help', 'json', 'demo']);
const INPUT_FLAGS = ['pylon', 'perks', 'perkules', 'mine', 'inventory', 'plan'] as const;

function usageFail(detail?: string): never {
  throw new UsageError(detail);
}

function parseCliArgs(args: readonly string[]): CliOptions {
  const options: CliOptions = { help: false, json: false, demo: false, plan: [] };
  const seen = new Set<string>();

  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (!token.startsWith('--') || token === '--') usageFail();
    const equals = token.indexOf('=');
    const flag = token.slice(2, equals === -1 ? undefined : equals);
    const inlineValue = equals === -1 ? undefined : token.slice(equals + 1);

    if (BOOLEAN_FLAGS.has(flag)) {
      if (inlineValue !== undefined || seen.has(flag)) usageFail();
      seen.add(flag);
      if (flag === 'help') options.help = true;
      if (flag === 'json') options.json = true;
      if (flag === 'demo') options.demo = true;
      continue;
    }

    if (!STRING_FLAGS.has(flag)) usageFail();
    let value: string;
    if (inlineValue !== undefined) {
      value = inlineValue;
    } else {
      index += 1;
      if (index >= args.length) usageFail();
      value = args[index];
    }
    if (value.length === 0 || value.startsWith('--')) usageFail();

    if (flag === 'plan') {
      options.plan.push(value);
      continue;
    }
    if (seen.has(flag)) usageFail();
    seen.add(flag);
    if (flag === 'pylon') options.pylon = value;
    if (flag === 'perks') options.perks = value;
    if (flag === 'perkules') options.perkules = value;
    if (flag === 'mine') options.mine = value;
    if (flag === 'inventory') options.inventory = value;
  }
  return options;
}

function helpText(): string {
  return `Agent Trails offline catalog preview

Usage:
  node src/cli.ts --demo [--json]
  node src/cli.ts --pylon DIR --perks FILE [options]
  node src/cli.ts rank --demo
  node src/cli.ts rank --help
  node src/cli.ts setup preview --help
  node src/cli.ts team run --help

Required outside demo:
  --pylon DIR       Directory containing pinned plans.json and logins.json
  --perks FILE      Pinned perks JSON export

Optional inputs:
  --perkules FILE   Saved public GET /api/perks JSON
  --mine FILE       Local plan selection JSON
  --inventory FILE  Local inventory groups JSON
  --plan ID         Add a plan ID; repeatable

Output:
  --json            Emit exact Catalog JSON instead of text
  --help            Show this help

The CLI is offline. Access is unverified, selection is not entitlement, and no routing or activation is performed.`;
}

type RankCliOptions = {
  help: boolean;
  json: boolean;
  demo: boolean;
  publicCleared: boolean;
  catalog?: string;
  prices?: string;
  evidence?: string;
  id?: string;
  provider?: string;
  group?: Group;
  role?: Role;
  status?: Status;
};

const RANK_BOOLEAN_FLAGS = new Set(['help', 'json', 'demo', 'public-cleared']);
const RANK_STRING_FLAGS = new Set(['catalog', 'prices', 'evidence', 'id', 'provider', 'group', 'role', 'status']);
const STATUSES: readonly Status[] = ['blocked', 'research', 'qualified'];

function parseRankCliArgs(args: readonly string[]): RankCliOptions {
  const options: RankCliOptions = { help: false, json: false, demo: false, publicCleared: false };
  const seen = new Set<string>();

  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (!token.startsWith('--') || token === '--') usageFail();
    const equals = token.indexOf('=');
    const flag = token.slice(2, equals === -1 ? undefined : equals);
    const inlineValue = equals === -1 ? undefined : token.slice(equals + 1);

    if (RANK_BOOLEAN_FLAGS.has(flag)) {
      if (inlineValue !== undefined || seen.has(flag)) usageFail();
      seen.add(flag);
      if (flag === 'help') options.help = true;
      if (flag === 'json') options.json = true;
      if (flag === 'demo') options.demo = true;
      if (flag === 'public-cleared') options.publicCleared = true;
      continue;
    }

    if (!RANK_STRING_FLAGS.has(flag) || seen.has(flag)) usageFail();
    seen.add(flag);
    let value: string;
    if (inlineValue !== undefined) {
      value = inlineValue;
    } else {
      index += 1;
      if (index >= args.length) usageFail();
      value = args[index];
    }
    if (value.length === 0 || value.startsWith('--')) usageFail();

    if (flag === 'catalog') options.catalog = value;
    if (flag === 'prices') options.prices = value;
    if (flag === 'evidence') options.evidence = value;
    if (flag === 'id') options.id = value;
    if (flag === 'provider') options.provider = value;
    if (flag === 'group') {
      if (!INVENTORY_GROUPS.includes(value as Group)) usageFail();
      options.group = value as Group;
    }
    if (flag === 'role') {
      if (!ROLES.includes(value as Role)) usageFail();
      options.role = value as Role;
    }
    if (flag === 'status') {
      if (!STATUSES.includes(value as Status)) usageFail();
      options.status = value as Status;
    }
  }
  return options;
}

function rankHelpText(): string {
  return `Agent Trails offline ranking

Usage:
  node src/cli.ts rank --demo [filters] [--json]
  node src/cli.ts rank --catalog FILE --prices FILE [--evidence FILE] [filters] [--public-cleared] [--json]

Filters:
  --id TEXT           Case-sensitive substring of the opaque model ID
  --provider NAME     Exact provider prefix before the first slash
  --group GROUP       free-private, free-public, or included-private
  --role ROLE         lead, coder, or reviewer; default all roles
  --status STATUS     blocked, research, or qualified

Attestation:
  --public-cleared    Per-run attestation that workspace, attachments, tools, and history are all nonconfidential

Output:
  --json              Emit exact detailed ranking JSON
  --help              Show this help

Ranking is offline and evidence-bound. It never verifies access, activates a model, or treats unknown rates as zero.`;
}

function renderRankSummaryTable(output: RankOutput): string {
  const rows: string[][] = [
    ['rows', String(output.summary.rows)],
    ['picks', String(output.picks.length)],
  ];
  for (const group of INVENTORY_GROUPS) {
    rows.push([`group.${group}`, String(output.summary.groups[group])]);
  }
  for (const priceKind of ['zero', 'nonzero', 'uncertain', 'conflict', 'incomplete', 'missing'] as const) {
    rows.push([`price.${priceKind}`, String(output.summary.prices[priceKind])]);
  }
  for (const role of output.roles) {
    for (const status of STATUSES) {
      rows.push([`role.${role}.${status}`, String(output.summary.roles[role][status])]);
    }
  }
  return renderTable(['Metric', 'Count'], rows);
}

function renderRankRealText(output: RankOutput): string {
  return `Agent Trails rank summary
offline only | access unverified | no routing or activation

${renderRankSummaryTable(output)}

Privacy note: real-input text output is aggregate only. Use --json only when detailed local output is intended.`;
}

function renderRankDemoText(output: RankOutput): string {
  const pickRows = output.picks.map((pick) => [
    pick.group,
    pick.role,
    String(pick.rank),
    pick.label,
  ]);
  const assessmentRows = output.rows.flatMap((row) =>
    output.roles.flatMap((role) => {
      const assessment = row.roles[role];
      if (assessment === undefined) return [];
      return [[
        row.group,
        row.id,
        role,
        assessment.status,
        assessment.confidence,
        row.price?.kind ?? 'missing',
        assessment.reasons.join(',') || '(none)',
      ]];
    }),
  );
  return `Agent Trails synthetic rank demo
offline only | synthetic data | access unverified | no routing or activation

Picks
${pickRows.length === 0 ? '(none)' : renderTable(['group', 'role', 'rank', 'pick'], pickRows)}

Assessments and reasons
${assessmentRows.length === 0 ? '(none)' : renderTable(['group', 'id', 'role', 'status', 'confidence', 'price', 'reasons'], assessmentRows)}

${renderRankSummaryTable(output)}`;
}

function loadRankingDemo() {
  return {
    catalog: assembleCatalogDetailed(loadDemo()).catalog,
    prices: readJson(demoPath('prices.example.json')),
    evidence: readJson(demoPath('evidence.example.json')),
  };
}

function runRank(args: readonly string[]): number {
  try {
    const options = parseRankCliArgs(args);
    if (options.help) {
      if (args.length !== 1) throw new UsageError();
      console.log(rankHelpText());
      return 0;
    }

    const hasCatalog = options.catalog !== undefined;
    const hasPrices = options.prices !== undefined;
    const hasEvidence = options.evidence !== undefined;
    if (options.demo && (hasCatalog || hasPrices || hasEvidence)) throw new UsageError();
    if (!options.demo && (!hasCatalog || !hasPrices)) throw new UsageError();

    const inputs = options.demo
      ? loadRankingDemo()
      : {
          catalog: readJson(options.catalog ?? ''),
          prices: readJson(options.prices ?? ''),
          evidence: options.evidence === undefined ? undefined : readJson(options.evidence),
        };
    const parsed = parseRanking(inputs.catalog, inputs.prices, inputs.evidence);
    const output = rank(parsed, {
      id: options.id,
      provider: options.provider,
      group: options.group,
      role: options.role,
      status: options.status,
      publicCleared: options.publicCleared,
    });
    if (options.json) {
      console.log(JSON.stringify(output, null, 2));
    } else {
      console.log((options.demo ? renderRankDemoText : renderRankRealText)(output));
    }
    return 0;
  } catch (error) {
    if (error instanceof UsageError) {
      console.error('error: invalid arguments; run rank with --help for usage');
      return 2;
    }
    if (error instanceof ReadError) {
      console.error('error: input file could not be read; check that it exists and is readable');
      return 1;
    }
    console.error('error: invalid input; check the catalog, prices, evidence, dates, rates, and sources');
    return 1;
  }
}

type SetupCliOptions = {
  help: boolean;
  json: boolean;
  demo: boolean;
  publicCleared: boolean;
  full: boolean;
  team: boolean;
  catalog?: string;
  inventory?: string;
  prices?: string;
  evidence?: string;
  acp?: string;
  acpDir?: string;
  group?: string;
  roster?: string;
  client?: string;
  sandbox?: string;
  workspace?: string;
  port?: string;
  digest?: string;
  desktop?: string;
};

const SETUP_BOOLEAN_FLAGS = new Set(['help', 'json', 'demo', 'public-cleared', 'full', 'team']);
const SETUP_STRING_FLAGS = new Set(['catalog', 'inventory', 'prices', 'evidence', 'acp', 'acp-dir', 'group', 'roster', 'client', 'sandbox', 'workspace', 'port', 'digest', 'desktop']);

function parseSetupCliArgs(args: readonly string[]): SetupCliOptions {
  const options: SetupCliOptions = {
    help: false,
    json: false,
    demo: false,
    publicCleared: false,
    full: false,
    team: false,
  };
  const seen = new Set<string>();

  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (!token.startsWith('--') || token === '--') usageFail();
    const equals = token.indexOf('=');
    const flag = token.slice(2, equals === -1 ? undefined : equals);
    const inlineValue = equals === -1 ? undefined : token.slice(equals + 1);

    if (SETUP_BOOLEAN_FLAGS.has(flag)) {
      if (inlineValue !== undefined || seen.has(flag)) usageFail();
      seen.add(flag);
      if (flag === 'help') options.help = true;
      if (flag === 'json') options.json = true;
      if (flag === 'demo') options.demo = true;
      if (flag === 'public-cleared') options.publicCleared = true;
      if (flag === 'full') options.full = true;
      if (flag === 'team') options.team = true;
      continue;
    }

    if (!SETUP_STRING_FLAGS.has(flag) || seen.has(flag)) usageFail();
    seen.add(flag);
    let value: string;
    if (inlineValue !== undefined) {
      value = inlineValue;
    } else {
      index += 1;
      if (index >= args.length) usageFail();
      value = args[index];
    }
    if (value.length === 0 || value.startsWith('--')) usageFail();

    if (flag === 'catalog') options.catalog = value;
    if (flag === 'inventory') options.inventory = value;
    if (flag === 'prices') options.prices = value;
    if (flag === 'evidence') options.evidence = value;
    if (flag === 'acp') options.acp = value;
    if (flag === 'acp-dir') options.acpDir = value;
    if (flag === 'group') options.group = value;
    if (flag === 'roster') options.roster = value;
    if (flag === 'client') options.client = value;
    if (flag === 'sandbox') options.sandbox = value;
    if (flag === 'workspace') options.workspace = value;
    if (flag === 'port') options.port = value;
    if (flag === 'digest') options.digest = value;
    if (flag === 'desktop') options.desktop = value;
  }
  return options;
}

function setupHelpText(): string {
  return `Agent Trails offline ACP setup preview

Usage:
  node src/cli.ts setup preview --demo [--public-cleared] [--full] [--json]
  node src/cli.ts setup preview|apply|rollback --demo --public-cleared --sandbox DIR --port N [--json] [--digest HEX]
  node src/cli.ts setup preview|apply|rollback --desktop GROUP --demo --sandbox DIR --port N [--digest HEX] [--public-cleared] [--full] [--json]
  node src/cli.ts setup preview --catalog FILE --inventory FILE --prices FILE [--evidence FILE] [--acp FILE] [--public-cleared] [--full] [--json]
  node src/cli.ts setup preview --desktop GROUP --workspace DIR --catalog FILE --inventory FILE --prices FILE [--evidence FILE] [--acp FILE] [--public-cleared] [--full] [--json]
  node src/cli.ts setup apply --desktop GROUP --workspace DIR --digest HEX --catalog FILE --inventory FILE --prices FILE [--evidence FILE] [--acp FILE] [--public-cleared] [--full] [--json]
  node src/cli.ts setup rollback --desktop GROUP --workspace DIR --digest HEX [--json]
  node src/cli.ts setup preview --desktop GROUP --workspace DIR --team --roster FILE --port N [--client CLIENT] --catalog FILE --inventory FILE --prices FILE [--evidence FILE] [--acp FILE] [--public-cleared] [--json]
  node src/cli.ts setup apply --desktop GROUP --workspace DIR --team --roster FILE --port N [--client CLIENT] --digest HEX --catalog FILE --inventory FILE --prices FILE [--evidence FILE] [--acp FILE] [--public-cleared] [--json]
  node src/cli.ts setup rollback --desktop GROUP --workspace DIR --team [--client CLIENT] --digest HEX [--json]
  node src/cli.ts setup preview --acp-dir DIR --workspace DIR [--group GROUP] --catalog FILE --inventory FILE --prices FILE [--evidence FILE] [--acp FILE] [--public-cleared] [--full] [--json]
  node src/cli.ts setup apply --acp-dir DIR --workspace DIR [--group GROUP] --digest HEX --catalog FILE --inventory FILE --prices FILE [--evidence FILE] [--acp FILE] [--public-cleared] [--full] [--json]
  node src/cli.ts setup rollback --acp-dir DIR [--group GROUP] --digest HEX [--json]

Output:
  --json            Emit JSON. Real-input output remains aggregate and redacts model identifiers
  --help            Show this help

Desktop GROUP and ACP --group are one of free-private, free-public, or included-private.
Team CLIENT is opencode-desktop (default) or devin-acp.
Real-input --workspace is project-scoped only (global OpenCode settings directories are always rejected) and aggregate-only.
Real-input --acp-dir writes acp-*.json profiles with least-privilege policies, mode 0600, no providers block, and client devin-acp; global OpenCode, Devin, and Windsurf directories are always rejected.
Activation is fail-closed: launch OpenCode 2.6.3 or 2.6.6 with AGENT_TRAILS_CLIENT matching CLIENT or all models are removed and requests blocked.

The preview is offline. It never writes provider configuration, verifies access, activates a model, or treats observation as entitlement.`;
}

function renderSetupDemoText(profiles: readonly Profile[]): string {
  const choiceRows = profiles.flatMap((profile) =>
    profile.choices.map((choice) => [
      profile.group,
      choice.id,
      choice.label,
      choice.effort,
      choice.version,
      profile.defaultId === choice.id ? 'yes' : 'no',
    ]),
  );
  const blockerRows = profiles.map((profile) => [
    profile.group,
    profile.defaultId ?? '(none)',
    profile.blockers.join(',') || '(none)',
  ]);
  return `Agent Trails synthetic ACP setup preview
offline only | synthetic data | no writes | access unverified

Choices
${choiceRows.length === 0 ? '(none)' : renderTable(['group', 'id', 'label', 'effort', 'version', 'default'], choiceRows)}

Profiles
${renderTable(['group', 'default', 'blockers'], blockerRows)}`;
}

function setupAggregate(profiles: readonly Profile[]) {
  return {
    mode: 'aggregate',
    groups: profiles.map((profile) => ({
      group: profile.group,
      choices: profile.choices.length,
      hasDefault: profile.defaultId !== null,
      blockers: profile.blockers,
    })),
    totals: {
      groups: profiles.length,
      choices: profiles.reduce((sum, profile) => sum + profile.choices.length, 0),
      defaults: profiles.filter((profile) => profile.defaultId !== null).length,
      blocked: profiles.filter((profile) => profile.blockers.length > 0).length,
    },
  };
}

function renderSetupRealText(profiles: readonly Profile[]): string {
  const aggregate = setupAggregate(profiles);
  return `Agent Trails ACP setup summary
offline only | no writes | access unverified | aggregate only

${renderTable(['Metric', 'Count'], [
  ['groups', String(aggregate.totals.groups)],
  ['choices', String(aggregate.totals.choices)],
  ['defaults', String(aggregate.totals.defaults)],
  ['blocked.profiles', String(aggregate.totals.blocked)],
])}

${renderTable(['group', 'choices', 'default', 'blockers'], aggregate.groups.map((group) => [
  group.group,
  String(group.choices),
  group.hasDefault ? 'yes' : 'no',
  String(group.blockers.length),
]))}

Privacy note: real-input setup output is aggregate only and omits model identifiers and paths.`;
}

function loadSetupDemo() {
  return {
    catalog: assembleCatalogDetailed(loadDemo()).catalog,
    prices: readJson(demoPath('setup-prices.example.json')),
    evidence: readJson(demoPath('setup-evidence.example.json')),
    inventory: readJson(demoPath('inventory.json')),
    acp: readJson(demoPath('acp.example.json')),
  };
}

function setupPort(value: string | undefined): number {
  if (value === undefined || !/^\d+$/.test(value)) usageFail('port-invalid');
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) usageFail('port-invalid');
  return port;
}

function validDigestArgument(value: string | undefined): string {
  if (value === undefined) usageFail('digest-required');
  if (!/^[0-9a-f]{64}$/.test(value)) usageFail('digest-invalid');
  return value;
}

function setupDesktop(value: string | undefined): Group | undefined {
  if (value === undefined) return undefined;
  if (!INVENTORY_GROUPS.includes(value as Group)) usageFail('desktop-invalid');
  return value as Group;
}

function setupGroup(value: string | undefined): Group | undefined {
  if (value === undefined) return undefined;
  if (!INVENTORY_GROUPS.includes(value as Group)) usageFail('group-invalid');
  return value as Group;
}

function setupClient(value: string | undefined): TeamClient {
  if (value === undefined) return 'opencode-desktop';
  if (value !== 'opencode-desktop' && value !== 'devin-acp') usageFail('client-invalid');
  return value;
}

function renderSandboxText(action: string, value: unknown, desktop?: Group): string {
  return `Agent Trails synthetic ${desktop === undefined ? 'ACP' : 'OpenCode Desktop'} sandbox ${action}
offline static verification only | synthetic data | no protocol run

${JSON.stringify(value, null, 2)}`;
}

function renderWorkspaceText(
  action: string,
  value: WorkspacePreview | SandboxApplyResult | SandboxRollbackResult,
  desktop: Group,
): string {
  const rows: string[][] = [['group', desktop]];
  if ('mode' in value) {
    rows.push(['digest', value.digest]);
    rows.push(['choices', String(value.choices)]);
    rows.push(['providers', String(value.providers)]);
    rows.push(['default', value.hasDefault ? 'yes' : 'no']);
    rows.push(['blockers', String(value.blockers.length)]);
    for (const change of value.changes) {
      rows.push([`change.${change.group}`, `${change.action} (${change.changedFields} fields)`]);
    }
  } else if ('verified' in value) {
    rows.push(['digest', value.digest ?? '(none)']);
    rows.push(['verified', value.verified ? 'yes' : 'no']);
  } else {
    rows.push(['restored', value.restored ? 'yes' : 'no']);
  }
  return `Agent Trails OpenCode Desktop workspace ${action}
offline static verification only | aggregate only | no protocol run

${renderTable(['Metric', 'Value'], rows)}

Activation: launch OpenCode 2.6.3 or 2.6.6 with AGENT_TRAILS_CLIENT=opencode-desktop; unmarked launches fail closed (all models removed).
Privacy note: real-input workspace output is aggregate only and omits model identifiers, provider names, and paths.`;
}

function renderTeamWorkspaceText(
  action: string,
  value: TeamWorkspacePreview | SandboxApplyResult | SandboxRollbackResult,
  desktop: Group,
  client: TeamClient,
): string {
  const rows: string[][] = [['group', desktop], ['client', client]];
  if ('mode' in value) {
    rows.push(['digest', value.digest]);
    rows.push(['workers', String(value.workers)]);
    rows.push(['providers', String(value.providers)]);
    rows.push(['agents.team', String(value.agents.team)]);
    rows.push(['agents.research', String(value.agents.research)]);
    rows.push(['agents.writer', String(value.agents.writer)]);
    rows.push(['agents.reviewer', String(value.agents.reviewer)]);
    rows.push(['blockers', String(value.blockers.length)]);
    for (const change of value.changes) {
      rows.push([`change.${change.group}`, `${change.action} (${change.changedFields} fields)`]);
    }
  } else if ('verified' in value) {
    rows.push(['digest', value.digest ?? '(none)']);
    rows.push(['verified', value.verified ? 'yes' : 'no']);
  } else {
    rows.push(['restored', value.restored ? 'yes' : 'no']);
  }
  return `Agent Trails Team workspace ${action}
offline static verification only | aggregate only | no protocol run

${renderTable(['Metric', 'Value'], rows)}

Activation: launch OpenCode 2.6.3 or 2.6.6 with AGENT_TRAILS_CLIENT=${client}; unmarked launches fail closed (all models removed).
Privacy note: real-input workspace output is aggregate only and omits model identifiers, provider names, families, pools, and paths.`;
}

function renderAcpProfilesText(
  action: string,
  value: AcpProfilesPreview | SandboxApplyResult | SandboxRollbackResult,
  group?: Group,
): string {
  const rows: string[][] = [['client', 'devin-acp'], ['scope', group ?? 'all']];
  if ('mode' in value) {
    rows.push(['digest', value.digest]);
    rows.push(['groups', String(value.totals.groups)]);
    rows.push(['choices', String(value.totals.choices)]);
    rows.push(['providers', String(value.totals.providers)]);
    rows.push(['defaults', String(value.totals.defaults)]);
    rows.push(['blocked', String(value.totals.blocked)]);
    for (const entry of value.groups) {
      rows.push([
        `group.${entry.group}`,
        `choices=${entry.choices} providers=${entry.providers} default=${entry.hasDefault ? 'yes' : 'no'} blockers=${entry.blockers.length}`,
      ]);
    }
    for (const change of value.changes) {
      rows.push([`change.${change.group}`, `${change.action} (${change.changedFields} fields)`]);
    }
  } else if ('verified' in value) {
    rows.push(['digest', value.digest ?? '(none)']);
    rows.push(['verified', value.verified ? 'yes' : 'no']);
  } else {
    rows.push(['restored', value.restored ? 'yes' : 'no']);
  }
  return `Agent Trails Devin Desktop ACP profiles ${action}
offline static verification only | aggregate only | no protocol run

${renderTable(['Metric', 'Value'], rows)}

Activation: launch OpenCode 2.6.3 or 2.6.6 with AGENT_TRAILS_CLIENT=devin-acp; unmarked launches fail closed (all models removed).
Privacy note: real-input ACP profile output is aggregate only and omits model identifiers, provider names, labels, and paths.`;
}

function runSetup(args: readonly string[]): number {
  try {
    const action = args[0];
    if (action !== 'preview' && action !== 'apply' && action !== 'rollback') throw new UsageError();
    const options = parseSetupCliArgs(args.slice(1));
    if (options.help) {
      if (action !== 'preview' || args.length !== 2) throw new UsageError();
      console.log(setupHelpText());
      return 0;
    }

    const fileValues = [options.catalog, options.inventory, options.prices, options.evidence, options.acp];
    const hasFileInput = fileValues.some((value) => value !== undefined);
    const hasSandbox = options.sandbox !== undefined;
    const hasAcpDir = options.acpDir !== undefined;
    const hasWorkspace = options.workspace !== undefined;
    if (hasAcpDir) {
      if (
        options.demo ||
        hasSandbox ||
        options.desktop !== undefined ||
        options.team ||
        options.roster !== undefined ||
        options.port !== undefined ||
        options.client !== undefined
      ) {
        throw new UsageError();
      }
      const group = setupGroup(options.group);
      if (action === 'preview' && options.digest !== undefined) usageFail('digest-forbidden');
      const digest = action === 'preview' ? undefined : validDigestArgument(options.digest);
      if (action === 'rollback') {
        if (hasFileInput || hasWorkspace || options.publicCleared || options.full) throw new UsageError();
        const result = rollbackAcpProfiles(options.acpDir ?? '', digest ?? '', group);
        if (options.json) console.log(JSON.stringify(result, null, 2));
        else console.log(renderAcpProfilesText(action, result, group));
        return 0;
      }
      if (
        options.workspace === undefined ||
        options.catalog === undefined ||
        options.inventory === undefined ||
        options.prices === undefined
      ) {
        throw new UsageError();
      }
      validateAcpDirScope(options.acpDir ?? '', true);
      validateAcpWorkspaceScope(options.workspace, true);
      const inputs = {
        catalog: readJson(options.catalog),
        inventory: readJson(options.inventory),
        prices: readJson(options.prices),
        evidence: options.evidence === undefined ? undefined : readJson(options.evidence),
        acp: options.acp === undefined ? undefined : readJson(options.acp),
      };
      const profiles = projectProfiles(inputs, {
        publicCleared: options.publicCleared,
        full: options.full,
      });
      const acpInput = {
        acpDir: options.acpDir ?? '',
        workspace: options.workspace,
        group,
        profiles,
        inputs,
        full: options.full,
        publicCleared: options.publicCleared,
      };
      const result = action === 'apply'
        ? applyAcpProfiles({ ...acpInput, digest: digest ?? '' })
        : previewAcpProfiles(acpInput);
      if (options.json) console.log(JSON.stringify(result, null, 2));
      else console.log(renderAcpProfilesText(action, result, group));
      return 0;
    }

    if (options.group !== undefined) throw new UsageError();
    if (hasWorkspace) {
      if (options.demo || hasSandbox) throw new UsageError();
      const desktop = setupDesktop(options.desktop);
      if (desktop === undefined) throw new UsageError();
      if (action === 'preview' && options.digest !== undefined) usageFail('digest-forbidden');
      const digest = action === 'preview' ? undefined : validDigestArgument(options.digest);
      if (options.team) {
        if (options.full) throw new UsageError();
        const client = setupClient(options.client);
        if (action === 'rollback') {
          if (hasFileInput || options.roster !== undefined || options.port !== undefined || options.publicCleared || options.full) {
            throw new UsageError();
          }
          const result = rollbackTeamWorkspace(options.workspace ?? '', desktop, client, digest ?? '');
          if (options.json) console.log(JSON.stringify(result, null, 2));
          else console.log(renderTeamWorkspaceText(action, result, desktop, client));
          return 0;
        }
        if (
          options.catalog === undefined ||
          options.inventory === undefined ||
          options.prices === undefined ||
          options.roster === undefined ||
          options.port === undefined
        ) {
          throw new UsageError();
        }
        const port = setupPort(options.port);
        validateWorkspaceScope(options.workspace ?? '', true);
        const inputs = {
          catalog: readJson(options.catalog),
          inventory: readJson(options.inventory),
          prices: readJson(options.prices),
          evidence: options.evidence === undefined ? undefined : readJson(options.evidence),
          acp: options.acp === undefined ? undefined : readJson(options.acp),
        };
        const roster = parseTeamRoster(readJson(options.roster));
        const profiles = projectProfiles(inputs, {
          publicCleared: options.publicCleared,
        });
        const teamInput = {
          workspace: options.workspace ?? '',
          desktop,
          client,
          port,
          profiles,
          inputs,
          roster,
          publicCleared: options.publicCleared,
        };
        const result = action === 'apply'
          ? applyTeamWorkspace({ ...teamInput, digest: digest ?? '' })
          : previewTeamWorkspace(teamInput);
        if (options.json) console.log(JSON.stringify(result, null, 2));
        else console.log(renderTeamWorkspaceText(action, result, desktop, client));
        return 0;
      }

      if (options.roster !== undefined || options.port !== undefined || options.client !== undefined) {
        throw new UsageError();
      }
      if (action === 'rollback') {
        if (hasFileInput || options.publicCleared || options.full) throw new UsageError();
        const result = rollbackWorkspace(options.workspace ?? '', desktop, digest ?? '');
        if (options.json) console.log(JSON.stringify(result, null, 2));
        else console.log(renderWorkspaceText(action, result, desktop));
        return 0;
      }
      if (options.catalog === undefined || options.inventory === undefined || options.prices === undefined) {
        throw new UsageError();
      }
      validateWorkspaceScope(options.workspace ?? '', true);
      const inputs = {
        catalog: readJson(options.catalog),
        inventory: readJson(options.inventory),
        prices: readJson(options.prices),
        evidence: options.evidence === undefined ? undefined : readJson(options.evidence),
        acp: options.acp === undefined ? undefined : readJson(options.acp),
      };
      const profiles = projectProfiles(inputs, {
        publicCleared: options.publicCleared,
        full: options.full,
      });
      const workspaceInput = {
        workspace: options.workspace ?? '',
        desktop,
        profiles,
        inputs,
        full: options.full,
        publicCleared: options.publicCleared,
      };
      const result = action === 'apply'
        ? applyWorkspace({ ...workspaceInput, digest: digest ?? '' })
        : previewWorkspace(workspaceInput);
      if (options.json) console.log(JSON.stringify(result, null, 2));
      else console.log(renderWorkspaceText(action, result, desktop));
      return 0;
    }

    if (options.team || options.roster !== undefined || options.client !== undefined) throw new UsageError();
    const hasSandboxFlag = options.sandbox !== undefined || options.port !== undefined;
    if (options.demo && hasFileInput) throw new UsageError();
    if (!options.demo && (options.catalog === undefined || options.inventory === undefined || options.prices === undefined)) {
      throw new UsageError();
    }
    if (hasSandboxFlag && (options.sandbox === undefined || options.port === undefined)) throw new UsageError();
    if (hasSandboxFlag && !options.demo) throw new UsageError();
    if (action === 'preview' && options.digest !== undefined) usageFail('digest-forbidden');
    if (action !== 'preview' && (!options.demo || !hasSandboxFlag || hasFileInput)) throw new UsageError();
    const digest = action === 'preview' ? undefined : validDigestArgument(options.digest);
    const port = hasSandboxFlag ? setupPort(options.port) : undefined;
    const desktop = setupDesktop(options.desktop);
    if (desktop !== undefined && (!options.demo || !hasSandboxFlag || hasFileInput)) throw new UsageError();

    if (action === 'rollback') {
      const result = rollbackSandbox(options.sandbox ?? '', port ?? 0, digest ?? '', desktop);
      if (options.json) console.log(JSON.stringify(result, null, 2));
      else console.log(renderSandboxText(action, result, desktop));
      return 0;
    }

    const inputs = options.demo
      ? loadSetupDemo()
      : {
          catalog: readJson(options.catalog ?? ''),
          inventory: readJson(options.inventory ?? ''),
          prices: readJson(options.prices ?? ''),
          evidence: options.evidence === undefined ? undefined : readJson(options.evidence),
          acp: options.acp === undefined ? undefined : readJson(options.acp),
        };
    const profiles = projectProfiles(inputs, {
      publicCleared: options.publicCleared,
      full: options.full,
    });

    if (hasSandboxFlag) {
      const sandboxInput = {
        root: options.sandbox ?? '',
        port: port ?? 0,
        profiles,
        inputs,
        full: options.full,
        desktop,
      };
      const result = action === 'apply'
        ? applySandbox({ ...sandboxInput, digest: digest ?? '' })
        : previewSandbox(sandboxInput);
      if (options.json) console.log(JSON.stringify(result, null, 2));
      else console.log(renderSandboxText(action, result, desktop));
      return 0;
    }

    if (action !== 'preview') throw new UsageError();
    if (options.json) {
      console.log(JSON.stringify(options.demo ? profiles : setupAggregate(profiles), null, 2));
    } else {
      console.log((options.demo ? renderSetupDemoText : renderSetupRealText)(profiles));
    }
    return 0;
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(error.detail === undefined
        ? 'error: invalid arguments; run setup preview with --help for usage'
        : `error: ${error.detail}`);
      return 2;
    }
    if (error instanceof ReadError) {
      console.error('error: input file could not be read; check that it exists and is readable');
      return 1;
    }
    if (error instanceof SandboxError || error instanceof TransactionError) {
      console.error(`error: ${error.message}`);
      return 1;
    }
    console.error('error: invalid input; check the catalog, inventory, prices, evidence, observed snapshot, and sandbox');
    return 1;
  }
}

function sha256(raw: Buffer): string {
  return createHash('sha256').update(raw).digest('hex');
}

function readJson(path: string, expectedSha256?: string): unknown {
  let raw: Buffer;
  try {
    raw = readFileSync(path);
  } catch {
    throw new ReadError();
  }
  if (expectedSha256 !== undefined && sha256(raw) !== expectedSha256) {
    throw new IntegrityError();
  }
  try {
    return JSON.parse(raw.toString('utf8')) as unknown;
  } catch {
    throw new InputError();
  }
}

function renderTable(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  const widths = headers.map((header, column) =>
    Math.max(header.length, ...rows.map((row) => row[column]?.length ?? 0)),
  );
  const line = (cells: readonly string[]): string =>
    cells.map((cell, column) => cell.padEnd(widths[column] ?? 0)).join(' | ').trimEnd();
  const separator = widths.map((width) => '-'.repeat(width)).join('-+-');
  return [line(headers), separator, ...rows.map(line)].join('\n');
}

function renderItems(sections: readonly CatalogSection[]): string {
  const rows = sections.flatMap((section) =>
    section.items.map((item) => [
      section.source,
      item.kind,
      item.id,
      item.name,
      item.provider,
      item.overage,
      item.trainsOnData === null ? 'unknown' : String(item.trainsOnData),
      item.checked,
    ]),
  );
  if (rows.length === 0) return '(none)';
  return renderTable(['source', 'kind', 'id', 'name', 'provider', 'overage', 'trains', 'checked'], rows);
}

function renderListings(listings: readonly Listing[]): string {
  if (listings.length === 0) return '(none)';
  return renderTable(
    ['group', 'id', 'access'],
    listings.map((listing) => [listing.group, listing.id, listing.access]),
  );
}

function renderSummary(catalog: Catalog, sections: readonly CatalogSection[]): string {
  const rows = sections.map((section) => [section.source, String(section.items.length)]);
  for (const group of INVENTORY_GROUPS) {
    rows.push([group, String(catalog.listings.filter((row) => row.group === group).length)]);
  }
  rows.push(['Selected plan IDs', String(catalog.selectedPlanIds.length)]);
  return `Agent Trails | Offline preview | Access unverified | No routing
${renderTable(['Source or group', 'Count'], rows)}
Use --json for details. Keep local selections private.`;
}

function renderText(catalog: Catalog, sections: readonly CatalogSection[]): string {
  const selected = catalog.selectedPlanIds.length === 0 ? '(none)' : catalog.selectedPlanIds.join(', ');
  return `Agent Trails catalog preview
offline only | access unverified | no routing or activation

Items by source
${renderItems(sections)}

Listings by group
${renderListings(catalog.listings)}

Selected plan IDs
${selected}

Notes: every listing is unverified. Selected plan IDs are not entitlement. No ranking, routing, or activation is performed.`;
}

function demoPath(...parts: string[]): string {
  return fileURLToPath(new URL(`../examples/${parts.join('/')}`, import.meta.url));
}

function loadDemo() {
  return {
    pylonPlans: readJson(demoPath('pylon', 'plans.json')),
    pylonLogins: readJson(demoPath('pylon', 'logins.json')),
    perks: readJson(demoPath('perks.json')),
    perkules: readJson(demoPath('perkules.json')),
    mine: readJson(demoPath('mine.example.json')),
    inventory: readJson(demoPath('inventory.json')),
    manualPlanIds: [],
  };
}

type TeamRunCliOptions = {
  help: boolean;
  json: boolean;
  publicCleared: boolean;
  desktop?: string;
  workspace?: string;
  roster?: string;
  intent?: string;
  prompt?: string;
  testCmd?: string;
  client?: string;
  catalog?: string;
  inventory?: string;
  prices?: string;
  evidence?: string;
  acp?: string;
  timeoutMs?: string;
};

const TEAM_RUN_BOOLEAN_FLAGS = new Set(['help', 'json', 'public-cleared']);
const TEAM_RUN_STRING_FLAGS = new Set([
  'desktop',
  'workspace',
  'roster',
  'intent',
  'prompt',
  'test-cmd',
  'client',
  'catalog',
  'inventory',
  'prices',
  'evidence',
  'acp',
  'timeout-ms',
]);
const TEAM_INTENTS: readonly Intent[] = ['simple', 'research', 'change'];

function parseTeamRunCliArgs(args: readonly string[]): TeamRunCliOptions {
  const options: TeamRunCliOptions = {
    help: false,
    json: false,
    publicCleared: false,
  };
  const seen = new Set<string>();

  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (!token.startsWith('--') || token === '--') usageFail();
    const equals = token.indexOf('=');
    const flag = token.slice(2, equals === -1 ? undefined : equals);
    const inlineValue = equals === -1 ? undefined : token.slice(equals + 1);

    if (TEAM_RUN_BOOLEAN_FLAGS.has(flag)) {
      if (inlineValue !== undefined || seen.has(flag)) usageFail();
      seen.add(flag);
      if (flag === 'help') options.help = true;
      if (flag === 'json') options.json = true;
      if (flag === 'public-cleared') options.publicCleared = true;
      continue;
    }

    if (!TEAM_RUN_STRING_FLAGS.has(flag) || seen.has(flag)) usageFail();
    seen.add(flag);
    let value: string;
    if (inlineValue !== undefined) {
      value = inlineValue;
    } else {
      index += 1;
      if (index >= args.length) usageFail();
      value = args[index];
    }
    if (value.length === 0 || value.startsWith('--')) usageFail();

    if (flag === 'desktop') options.desktop = value;
    if (flag === 'workspace') options.workspace = value;
    if (flag === 'roster') options.roster = value;
    if (flag === 'intent') options.intent = value;
    if (flag === 'prompt') options.prompt = value;
    if (flag === 'test-cmd') options.testCmd = value;
    if (flag === 'client') options.client = value;
    if (flag === 'catalog') options.catalog = value;
    if (flag === 'inventory') options.inventory = value;
    if (flag === 'prices') options.prices = value;
    if (flag === 'evidence') options.evidence = value;
    if (flag === 'acp') options.acp = value;
    if (flag === 'timeout-ms') options.timeoutMs = value;
  }
  return options;
}

function teamRunHelpText(): string {
  return `Agent Trails real-input Team run driver

Usage:
  node src/cli.ts team run --desktop GROUP --workspace DIR --roster FILE --intent simple|research|change --prompt TEXT [--test-cmd CMD] [--client opencode-desktop|devin-acp] [--timeout-ms N] --catalog FILE --inventory FILE --prices FILE [--evidence FILE] [--acp FILE] [--public-cleared] [--json]

Output:
  --json            Emit aggregate JSON only (omits model IDs, provider names, families, pools, prompts, test commands, and paths)
  --help            Show this help

Behavior:
  Starts a loopback createTeamGate(0), applies project-scoped opencode.json, runs fresh primary sessions per role on OpenCode 2.6.3 or 2.6.6, optionally executes a bounded zero-shell --test-cmd on change intent, aborts immediately on any nonzero or missing step cost, and rolls back in finally.`;
}

function parseTeamRunIntent(value: string | undefined): Intent {
  if (value === undefined || !TEAM_INTENTS.includes(value as Intent)) usageFail('intent-invalid');
  return value as Intent;
}

function parseTeamRunTimeout(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value)) usageFail('timeout-invalid');
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1_000 || parsed > 600_000) usageFail('timeout-invalid');
  return parsed;
}

function renderTeamRunText(result: TeamRunResult): string {
  const rows: string[][] = [
    ['status', result.status],
    ['reason', result.reason],
    ['group', result.group],
    ['client', result.client],
    ['intent', result.intent],
    ['trace', result.trace.join(' -> ') || '(none)'],
    ['steps', String(result.steps)],
    ['costZero', result.costZero ? 'yes' : 'no'],
    ['testExecuted', result.testExecuted ? 'yes' : 'no'],
    ['testPassed', result.testPassed === null ? '(none)' : result.testPassed ? 'yes' : 'no'],
    ['gate.granted', String(result.gate.granted)],
    ['gate.denied', String(result.gate.denied)],
    ['gate.malformed', String(result.gate.malformed)],
    ['rolledBack', result.rolledBack ? 'yes' : 'no'],
  ];
  return `Agent Trails Team run summary
aggregate only | loopback gate | rollback on exit

${renderTable(['Metric', 'Value'], rows)}

Privacy note: real-input team run output is aggregate only and omits model identifiers, provider names, families, pools, prompts, commands, and paths.`;
}

async function runTeam(args: readonly string[]): Promise<number> {
  try {
    if (args[0] === '--help' && args.length === 1) {
      console.log(teamRunHelpText());
      return 0;
    }
    if (args[0] !== 'run') throw new UsageError();
    const options = parseTeamRunCliArgs(args.slice(1));
    if (options.help) {
      if (args.length !== 2) throw new UsageError();
      console.log(teamRunHelpText());
      return 0;
    }
    const desktop = setupDesktop(options.desktop);
    if (desktop === undefined) throw new UsageError();
    const intent = parseTeamRunIntent(options.intent);
    const client = setupClient(options.client);
    const timeoutMs = parseTeamRunTimeout(options.timeoutMs);
    if (options.testCmd !== undefined && intent !== 'change') usageFail('test-cmd-forbidden');
    if (
      options.workspace === undefined ||
      options.roster === undefined ||
      options.prompt === undefined ||
      options.catalog === undefined ||
      options.inventory === undefined ||
      options.prices === undefined
    ) {
      throw new UsageError();
    }

    validateWorkspaceScope(options.workspace, true);
    const inputs = {
      catalog: readJson(options.catalog),
      inventory: readJson(options.inventory),
      prices: readJson(options.prices),
      evidence: options.evidence === undefined ? undefined : readJson(options.evidence),
      acp: options.acp === undefined ? undefined : readJson(options.acp),
    };
    const roster = parseTeamRoster(readJson(options.roster));
    const profiles = projectProfiles(inputs, { publicCleared: options.publicCleared });
    const result = await runTeamDriver({
      workspace: options.workspace,
      desktop,
      client,
      intent,
      prompt: options.prompt,
      testCmd: options.testCmd,
      timeoutMs,
      profiles,
      inputs,
      roster,
      publicCleared: options.publicCleared,
    });
    if (options.json) console.log(JSON.stringify(result, null, 2));
    else console.log(renderTeamRunText(result));
    return result.status === 'done' && result.costZero && result.rolledBack ? 0 : 1;
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(error.detail === undefined
        ? 'error: invalid arguments; run team run with --help for usage'
        : `error: ${error.detail}`);
      return 2;
    }
    if (error instanceof ReadError) {
      console.error('error: input file could not be read; check that it exists and is readable');
      return 1;
    }
    if (error instanceof SandboxError || error instanceof TransactionError || error instanceof TeamRunError) {
      console.error(`error: ${error.message}`);
      return 1;
    }
    console.error('error: invalid input; check the catalog, inventory, prices, evidence, observed snapshot, roster, and workspace');
    return 1;
  }
}

async function run(args: readonly string[]): Promise<number> {
  if (args[0] === 'rank') return runRank(args.slice(1));
  if (args[0] === 'setup') return runSetup(args.slice(1));
  if (args[0] === 'team') return runTeam(args.slice(1));
  try {
    const options = parseCliArgs(args);
    if (options.help) {
      console.log(helpText());
      return 0;
    }

    const hasInputFlag = INPUT_FLAGS.some((flag) =>
      flag === 'plan' ? options.plan.length > 0 : options[flag] !== undefined,
    );
    if (options.demo && hasInputFlag) throw new UsageError();
    if (!options.demo && (options.pylon === undefined || options.perks === undefined)) throw new UsageError();

    const inputs = options.demo
      ? loadDemo()
      : {
          pylonPlans: readJson(`${options.pylon}/plans.json`, PYLON_PIN.files['plans.json']),
          pylonLogins: readJson(`${options.pylon}/logins.json`, PYLON_PIN.files['logins.json']),
          perks: readJson(options.perks ?? '', PERKS_PIN.files['dist/perks.json']),
          perkules: options.perkules === undefined ? undefined : readJson(options.perkules),
          mine: options.mine === undefined ? undefined : readJson(options.mine),
          inventory: options.inventory === undefined ? undefined : readJson(options.inventory),
          manualPlanIds: options.plan,
        };

    const detailed = assembleCatalogDetailed(inputs);
    if (options.json) {
      console.log(JSON.stringify(detailed.catalog, null, 2));
    } else {
      console.log((options.demo ? renderText : renderSummary)(detailed.catalog, detailed.sections));
    }
    return 0;
  } catch (error) {
    if (error instanceof UsageError) {
      console.error('error: invalid arguments; run with --help for usage');
      return 2;
    }
    if (error instanceof ReadError) {
      console.error('error: input file could not be read; check that it exists and is readable');
      return 1;
    }
    if (error instanceof IntegrityError) {
      console.error('error: input integrity check failed; use the pinned upstream export');
      return 1;
    }
    console.error('error: invalid input; check the file structure, required fields, and pinned export');
    return 1;
  }
}

process.exitCode = await run(process.argv.slice(2));
