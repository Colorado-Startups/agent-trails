import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, parse, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { INVENTORY_GROUPS, validInventoryId } from '../adapters/public.ts';
import { projectProfiles, type Profile, type ProjectionInputs } from './setup.ts';
import {
  acpGroupTransactions,
  acpProfilesTransaction,
  apply as applyTransaction,
  desktopTransaction,
  preview as previewTransaction,
  rollback as rollbackTransaction,
  TransactionError,
  type Documents,
  type Review,
} from './transaction.ts';
import { createTeam, teamInputs, type Agent, type Worker } from './team.ts';
import type { Group } from './types.ts';

export class SandboxError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(`sandbox ${code}`);
    this.name = 'SandboxError';
    this.code = code;
  }
}

export type FieldDiff = { field: string; before: unknown; after: unknown };
export type SandboxChange = { group: Group; action: string; diff: FieldDiff[] };
export type SandboxPreview = { digest: string; changes: SandboxChange[]; profiles: Profile[] };
export type SandboxApplyResult = { digest: string | null; verified: true };
export type SandboxRollbackResult = { restored: true };
export type WorkspaceChange = {
  group: Group;
  action: 'create' | 'replace' | 'unchanged' | 'remove';
  changedFields: number;
};
export type WorkspacePreview = {
  mode: 'aggregate';
  digest: string;
  group: Group;
  choices: number;
  providers: number;
  hasDefault: boolean;
  blockers: string[];
  changes: WorkspaceChange[];
};
export type WorkspaceInput = {
  workspace: string;
  desktop: Group;
  profiles: Profile[];
  inputs: unknown;
  full: boolean;
  publicCleared: boolean;
};

export type TeamWorkspacePreview = {
  mode: 'aggregate';
  digest: string;
  group: Group;
  client: TeamClient;
  workers: number;
  providers: number;
  agents: Record<Agent, number>;
  blockers: string[];
  changes: WorkspaceChange[];
};
export type TeamWorkspaceInput = {
  workspace: string;
  desktop: Group;
  client: TeamClient;
  port: number;
  profiles: Profile[];
  inputs: ProjectionInputs;
  roster: Worker[];
  publicCleared: boolean;
};

export type AcpProfileGroupSummary = {
  group: Group;
  choices: number;
  providers: number;
  hasDefault: boolean;
  blockers: string[];
};
export type AcpProfilesPreview = {
  mode: 'aggregate';
  client: 'devin-acp';
  digest: string;
  groups: AcpProfileGroupSummary[];
  totals: {
    groups: number;
    choices: number;
    providers: number;
    defaults: number;
    blocked: number;
  };
  changes: WorkspaceChange[];
};
export type AcpProfilesInput = {
  acpDir: string;
  workspace: string;
  group?: Group;
  profiles: Profile[];
  inputs: unknown;
  full: boolean;
  publicCleared: boolean;
};

const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;

const PLUGIN_DIGEST = '52786804b929cc5d8c6c5af03ec16f730f19a93d4da1579c2a7cf572d6a89416';
const EXAMPLE_PROVIDER = 'example-vendor';
const EXAMPLE_PREFIX = `${EXAMPLE_PROVIDER}/`;
const OVERRIDES = ['opencode.json', 'opencode.jsonc', '.opencode'] as const;
const DESKTOP_ENV_OVERRIDES = [
  'OPENCODE_CONFIG',
  'OPENCODE_CONFIG_CONTENT',
  'OPENCODE_CONFIG_DIR',
  'OPENCODE_CONFIG_PROJECT_DISABLE',
  'OPENCODE_CLI_CONFIG',
  'OPENCODE_CLI_CONFIG_CONTENT',
  'OPENCODE_DISABLE_PROJECT_CONFIG',
] as const;
const plugin = fileURLToPath(new URL('../adapters/devin-acp/', import.meta.url));
const pluginIndex = join(plugin, 'index.js');

function fail(code: string): never {
  throw new SandboxError(code);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validatePort(port: number): void {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) fail('invalid-port');
}

function rejectOverrides(directory: string, includeManagedDocument: boolean): void {
  for (const name of OVERRIDES) {
    if (!includeManagedDocument && name === 'opencode.json') continue;
    try {
      lstatSync(join(directory, name));
      fail('override-conflict');
    } catch (error) {
      if (error instanceof SandboxError) throw error;
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') fail('invalid-sandbox');
    }
  }
}

function rejectDesktopEnvironment(): void {
  for (const name of DESKTOP_ENV_OVERRIDES) {
    if (process.env[name] !== undefined) fail('override-conflict');
  }
}

export function validateSandboxScope(root: string, port: number, checkOverrides = true, desktop = false): string {
  validatePort(port);
  if (typeof root !== 'string' || root.length === 0 || root.includes('\0')) fail('invalid-sandbox');
  let direct;
  try {
    direct = lstatSync(root);
  } catch {
    fail('invalid-sandbox');
  }
  if (direct.isSymbolicLink() || !direct.isDirectory()) fail('invalid-sandbox');
  let canonical: string;
  try {
    canonical = realpathSync(root);
  } catch {
    fail('invalid-sandbox');
  }
  let canonicalTmp: string;
  try {
    canonicalTmp = realpathSync(tmpdir());
  } catch {
    fail('invalid-sandbox');
  }
  if (dirname(canonical) !== canonicalTmp || !/^agent-trails-[A-Za-z0-9_-]+$/.test(basename(canonical))) {
    fail('invalid-sandbox');
  }
  if (typeof process.getuid === 'function' && direct.uid !== process.getuid()) fail('invalid-sandbox');
  if ((direct.mode & 0o077) !== 0) fail('invalid-sandbox');

  const workspace = join(canonical, 'workspace');
  let workspaceStat;
  try {
    workspaceStat = lstatSync(workspace);
  } catch {
    fail('invalid-workspace');
  }
  if (workspaceStat.isSymbolicLink() || !workspaceStat.isDirectory()) fail('invalid-workspace');
  if (checkOverrides) {
    rejectOverrides(canonical, true);
    rejectOverrides(workspace, !desktop);
    if (desktop) rejectDesktopEnvironment();
  }
  return canonical;
}

function validateProfile(profile: Profile): void {
  if (profile.blockers.length > 0) fail('profile-blocked');
  if (profile.defaultId === null || !profile.choices.some((choice) => choice.id === profile.defaultId)) {
    fail('invalid-profiles');
  }
  for (const choice of profile.choices) {
    if (!choice.id.startsWith(EXAMPLE_PREFIX)) fail('non-synthetic-model');
    if (!choice.label.includes('Example Vendor / ') || choice.effort.length === 0 || choice.version.length === 0) {
      fail('invalid-profiles');
    }
  }
}

function validateProfiles(profiles: readonly Profile[], desktop?: Group): Profile[] {
  const selected = desktop === undefined ? profiles : profiles.filter((profile) => profile.group === desktop);
  const expected = desktop === undefined ? INVENTORY_GROUPS.length : 1;
  if (selected.length !== expected) fail('invalid-profiles');
  const groups = new Set<Group>();
  for (const profile of selected) {
    if (!INVENTORY_GROUPS.includes(profile.group) || groups.has(profile.group)) fail('invalid-profiles');
    groups.add(profile.group);
    validateProfile(profile);
  }
  if (groups.size !== expected) fail('invalid-profiles');
  return [...selected];
}

function deny(action: string) {
  return { action, resource: '*', effect: 'deny' };
}

function basePolicies() {
  return [
    deny('provider.use'),
    { action: 'provider.use', resource: EXAMPLE_PROVIDER, effect: 'allow' },
    deny('mcp.use'),
    deny('websearch.use'),
  ];
}

function exampleProvider(port: number, choices: readonly { id: string; label: string; effort: string }[]) {
  return {
    name: 'Example Vendor',
    package: '@opencode/ai/providers/openai-compatible',
    settings: { baseURL: `http://127.0.0.1:${port}/v1` },
    models: Object.fromEntries(choices.map((choice) => [
      choice.id.slice(EXAMPLE_PREFIX.length),
      {
        name: choice.label.replace('Example Vendor / ', ''),
        capabilities: { tools: true, input: ['text'], output: ['text'] },
        limit: { context: 100000, output: 10000 },
        cost: { input: 0, output: 0 },
        variants: [{ id: choice.effort }],
      },
    ])),
  };
}

type Rendered = {
  documents: Record<string, string>;
  binding: string;
  configs: Record<string, unknown>;
};

function render(
  root: string,
  port: number,
  profiles: readonly Profile[],
  inputs: unknown,
  full: boolean,
  desktop?: Group,
): Rendered {
  const documents: Record<string, string> = {};
  const configs: Record<string, unknown> = {};
  const workspace = join(root, 'workspace');
  for (const profile of profiles) {
    const shared = ['shell', 'subagent', 'external_directory'].map(deny);
    const options = {
      workspace,
      choices: profile.choices,
      ...(desktop === undefined ? {} : { client: 'opencode-desktop', group: profile.group }),
    };
    const config = {
      update: 'disable',
      model: profile.defaultId,
      default_agent: 'build',
      policies: basePolicies(),
      agents: {
        build: { permissions: shared },
        plan: { permissions: [...shared, deny('edit')] },
      },
      providers: {
        [EXAMPLE_PROVIDER]: exampleProvider(port, profile.choices),
      },
      plugins: [{
        package: plugin,
        options,
      }],
    };
    const key = desktop === undefined ? profile.group : 'desktop';
    configs[key] = config;
    documents[key] = `${JSON.stringify(config, null, 2)}\n`;
  }
  return {
    documents,
    binding: desktop === undefined
      ? JSON.stringify([inputs, full, PLUGIN_DIGEST])
      : JSON.stringify(['desktop', inputs, full, PLUGIN_DIGEST, desktop, port, 'opencode-desktop']),
    configs,
  };
}

function verifyPlugin(): void {
  let digest: string;
  try {
    digest = createHash('sha256').update(readFileSync(pluginIndex)).digest('hex');
  } catch {
    fail('plugin-unavailable');
  }
  if (digest !== PLUGIN_DIGEST) fail('plugin-digest');
}

function verifyInstalled(root: string, rendered: Rendered, desktop?: Group): void {
  if (desktop === undefined) {
    for (const group of INVENTORY_GROUPS) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(readFileSync(join(root, `acp-${group}.json`), 'utf8')) as unknown;
      } catch {
        fail('static-verification');
      }
      if (JSON.stringify(parsed) !== JSON.stringify(rendered.configs[group])) fail('static-verification');
    }
    return;
  }

  const target = join(root, 'workspace', 'opencode.json');
  let bytes: string;
  try {
    bytes = readFileSync(target, 'utf8');
  } catch {
    fail('static-verification');
  }
  if (bytes !== rendered.documents.desktop) fail('static-verification');
}

function verifyAll(root: string, port: number, rendered: Rendered, desktop?: Group): void {
  validateSandboxScope(root, port, true, desktop !== undefined);
  verifyPlugin();
  verifyInstalled(root, rendered, desktop);
}

function cleanDiffValue(value: unknown): unknown {
  if (typeof value === 'string' && value.startsWith('/')) return '<path>';
  return value;
}

function diffValue(field: string, before: unknown, after: unknown, output: FieldDiff[]): void {
  if (JSON.stringify(before) === JSON.stringify(after)) return;
  if (isRecord(before) || isRecord(after)) {
    const left = isRecord(before) ? before : {};
    const right = isRecord(after) ? after : {};
    const keys = [...new Set([...Object.keys(left), ...Object.keys(right)])].sort();
    for (const key of keys) diffValue(field === '' ? key : `${field}.${key}`, left[key], right[key], output);
    return;
  }
  if (Array.isArray(before) || Array.isArray(after)) {
    const left = Array.isArray(before) ? before : [];
    const right = Array.isArray(after) ? after : [];
    const length = Math.max(left.length, right.length);
    for (let index = 0; index < length; index += 1) diffValue(`${field}[${index}]`, left[index], right[index], output);
    return;
  }
  output.push({ field, before: cleanDiffValue(before), after: cleanDiffValue(after) });
}

function fieldDiff(before: string | null, after: string | null): FieldDiff[] {
  if (before === after) return [];
  try {
    const beforeJson = before === null ? null : JSON.parse(before) as unknown;
    const afterJson = after === null ? null : JSON.parse(after) as unknown;
    const output: FieldDiff[] = [];
    diffValue('', beforeJson, afterJson, output);
    return output;
  } catch {
    return [{ field: '$', before: '<unparsed>', after: '<unparsed>' }];
  }
}

type SandboxInput = {
  root: string;
  port: number;
  profiles: Profile[];
  inputs: unknown;
  full: boolean;
  desktop?: Group;
};

function prepare(input: SandboxInput): { canonical: string; rendered: Rendered; profiles: Profile[] } {
  verifyPlugin();
  const canonical = validateSandboxScope(input.root, input.port, true, input.desktop !== undefined);
  const profiles = validateProfiles(input.profiles, input.desktop);
  const rendered = render(canonical, input.port, profiles, input.inputs, input.full, input.desktop);
  return { canonical, rendered, profiles };
}

export function previewSandbox(input: SandboxInput): SandboxPreview {
  const { canonical, rendered, profiles } = prepare(input);
  const review = input.desktop === undefined
    ? previewTransaction(canonical, rendered.documents as Documents, rendered.binding)
    : desktopTransaction.preview(join(canonical, 'workspace'), rendered.documents as Record<'desktop', string>, rendered.binding);
  return {
    digest: review.digest,
    changes: review.changes.map((change) => ({
      group: input.desktop ?? (change.group as Group),
      action: change.action,
      diff: fieldDiff(change.before, change.after),
    })),
    profiles,
  };
}

export function applySandbox(input: SandboxInput & { digest: string }): SandboxApplyResult {
  const { canonical, rendered } = prepare(input);
  const undo = input.desktop === undefined
    ? applyTransaction(canonical, rendered.documents as Documents, rendered.binding, input.digest, () => {
      verifyAll(canonical, input.port, rendered);
    })
    : desktopTransaction.apply(join(canonical, 'workspace'), rendered.documents as Record<'desktop', string>, rendered.binding, input.digest, () => {
      verifyAll(canonical, input.port, rendered, input.desktop);
    });
  return { digest: undo, verified: true };
}

function desktopGuard(expected: Group): (documents: Record<'desktop', string>) => void {
  return (documents) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(documents.desktop) as unknown;
    } catch {
      throw new TransactionError('receipt-invalid');
    }
    if (!isRecord(parsed) || !Array.isArray(parsed.plugins)) throw new TransactionError('receipt-invalid');
    const first: unknown = parsed.plugins[0];
    if (!isRecord(first) || !isRecord(first.options)) throw new TransactionError('receipt-invalid');
    if (first.options.client !== 'opencode-desktop') throw new TransactionError('group-mismatch');
    if (first.options.group !== expected) throw new TransactionError('group-mismatch');
    if (first.options.teamPort !== undefined) throw new TransactionError('group-mismatch');
  };
}

export function rollbackSandbox(root: string, port: number, digest: string, desktop?: Group): SandboxRollbackResult {
  const canonical = validateSandboxScope(root, port, false, desktop !== undefined);
  if (desktop === undefined) rollbackTransaction(canonical, digest);
  else desktopTransaction.rollback(join(canonical, 'workspace'), digest, desktopGuard(desktop));
  return { restored: true };
}

export type TeamClient = 'devin-acp' | 'opencode-desktop';
export type TeamSandbox = {
  preview: () => { digest: string };
  apply: (digest: string) => SandboxApplyResult;
  rollback: (digest: string) => SandboxRollbackResult;
};

function teamRender(
  root: string,
  port: number,
  client: TeamClient,
  profile: Profile,
  inputs: unknown,
  roster: readonly Worker[],
): Rendered {
  const workspace = join(root, 'workspace');
  const denyAll = { action: '*', resource: '*', effect: 'deny' };
  const readFixture = { action: 'read', resource: 'fixture.txt', effect: 'allow' };
  const editFixture = { action: 'edit', resource: 'fixture.txt', effect: 'allow' };
  const lead = roster.find((worker) => worker.agent === 'team');
  if (lead === undefined) fail('invalid-profiles');

  // Team roles deny everything first, then regain exactly the fixture access
  // their step needs; the team default itself has no tools at all.
  const config = {
    update: 'disable',
    model: lead.id,
    default_agent: 'team',
    policies: basePolicies(),
    agents: {
      team: { mode: 'primary', permissions: [denyAll], steps: 1 },
      research: { mode: 'primary', permissions: [denyAll, readFixture], steps: 2 },
      writer: { mode: 'primary', permissions: [denyAll, editFixture], steps: 2 },
      reviewer: { mode: 'primary', permissions: [denyAll, readFixture], steps: 2 },
      build: { permissions: [denyAll, editFixture], steps: 2 },
      plan: { permissions: [denyAll, readFixture], steps: 2 },
    },
    providers: {
      [EXAMPLE_PROVIDER]: exampleProvider(port, profile.choices),
    },
    plugins: [{
      package: plugin,
      options: {
        workspace,
        client,
        group: 'free-private',
        teamPort: port,
        workers: roster.map((worker) => ({ agent: worker.agent, id: worker.id, effort: worker.effort })),
      },
    }],
  };
  return {
    documents: { desktop: `${JSON.stringify(config, null, 2)}\n` },
    binding: JSON.stringify(['team', client, 'free-private', inputs, roster, PLUGIN_DIGEST, port]),
    configs: { desktop: config },
  };
}

function teamGuard(client: TeamClient): (documents: Record<'desktop', string>) => void {
  return teamWorkspaceGuard('free-private', client);
}

export function teamSandbox(root: string, port: number, client: TeamClient): TeamSandbox {
  if (client !== 'devin-acp' && client !== 'opencode-desktop') fail('invalid-client');

  // Fixtures load and validate inside prepare so apply recomputes them and
  // rollback never needs them; an empty capacity validates metadata only.
  function prepare(): { canonical: string; rendered: Rendered } {
    verifyPlugin();
    const canonical = validateSandboxScope(root, port, true, true);
    let data: ReturnType<typeof teamInputs>;
    try {
      data = teamInputs();
      createTeam(data, { group: 'free-private', capacity: {} });
    } catch {
      fail('invalid-profiles');
    }
    const { inputs, roster } = data;
    let profile: Profile | undefined;
    try {
      profile = projectProfiles(inputs, {}).find((entry) => entry.group === 'free-private');
    } catch {
      fail('invalid-profiles');
    }
    if (profile === undefined || profile.blockers.length > 0) fail('profile-blocked');
    validateProfile(profile);
    return { canonical, rendered: teamRender(canonical, port, client, profile, inputs, roster) };
  }

  return {
    preview() {
      const { canonical, rendered } = prepare();
      const review = desktopTransaction.preview(
        join(canonical, 'workspace'),
        rendered.documents as Record<'desktop', string>,
        rendered.binding,
      );
      return { digest: review.digest };
    },
    apply(digest: string) {
      const { canonical, rendered } = prepare();
      const undo = desktopTransaction.apply(
        join(canonical, 'workspace'),
        rendered.documents as Record<'desktop', string>,
        rendered.binding,
        digest,
        () => {
          validateSandboxScope(canonical, port, true, true);
          verifyPlugin();
          verifyInstalled(canonical, rendered, 'free-private');
        },
      );
      return { digest: undo, verified: true };
    },
    rollback(digest: string) {
      const canonical = validateSandboxScope(root, port, false, true);
      desktopTransaction.rollback(join(canonical, 'workspace'), digest, teamGuard(client));
      return { restored: true };
    },
  };
}

function resolvePathDeep(targetPath: string): string {
  let current = resolve(targetPath);
  const trailing: string[] = [];
  for (;;) {
    try {
      const resolved = realpathSync(current);
      return trailing.length === 0 ? resolved : join(resolved, ...trailing.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) return resolve(targetPath);
      trailing.push(basename(current));
      current = parent;
    }
  }
}

function isSameOrChild(target: string, base: string): boolean {
  const normTarget = process.platform === 'darwin' ? target.normalize('NFC').toLowerCase() : target;
  const normBase = process.platform === 'darwin' ? base.normalize('NFC').toLowerCase() : base;
  return normTarget === normBase || normTarget.startsWith(`${normBase}${sep}`);
}

function globalSettingsDirs(): string[] {
  const home = homedir();
  let realHome = home;
  if (home.length > 0) {
    try {
      realHome = realpathSync(home);
    } catch {
      realHome = home;
    }
  }
  const candidates: string[] = [];
  const roots = home.length > 0 ? (realHome !== home ? [home, realHome] : [home]) : [];
  for (const base of roots) {
    candidates.push(join(base, '.config', 'opencode'));
    candidates.push(join(base, '.opencode'));
    candidates.push(join(base, 'Library', 'Application Support', 'opencode'));
  }
  const xdgConfigHome = process.env.XDG_CONFIG_HOME;
  if (xdgConfigHome !== undefined && xdgConfigHome.length > 0 && xdgConfigHome.startsWith('/')) {
    candidates.push(join(xdgConfigHome, 'opencode'));
  }
  const dirs = new Set<string>();
  for (const candidate of candidates) {
    dirs.add(resolve(candidate));
    dirs.add(resolvePathDeep(candidate));
  }
  return [...dirs];
}

function ancestorIds(canonical: string): Set<string> {
  const ids = new Set<string>();
  let current = canonical;
  for (;;) {
    try {
      const info = lstatSync(current, { bigint: true });
      ids.add(`${info.dev}:${info.ino}`);
    } catch {
      // Stop climbing if an ancestor cannot be stated.
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return ids;
}

function devinGlobalDirs(): string[] {
  const home = homedir();
  if (home.length === 0) return [];
  let realHome = home;
  try {
    realHome = realpathSync(home);
  } catch {
    realHome = home;
  }
  const roots = realHome !== home ? [home, realHome] : [home];
  const candidates: string[] = [];
  for (const base of roots) {
    candidates.push(join(base, '.windsurf'));
    candidates.push(join(base, '.devin'));
    candidates.push(join(base, 'Library', 'Application Support', 'Devin'));
    candidates.push(join(base, 'Library', 'Application Support', 'Windsurf'));
  }
  const dirs = new Set<string>();
  for (const candidate of candidates) {
    dirs.add(resolve(candidate));
    dirs.add(resolvePathDeep(candidate));
  }
  return [...dirs];
}

function isGlobalPathIn(canonical: string, dirs: readonly string[]): boolean {
  if (dirs.some((dir) => isSameOrChild(canonical, dir))) return true;
  const workspaceAncestors = ancestorIds(canonical);
  for (const dir of dirs) {
    try {
      const info = lstatSync(dir, { bigint: true });
      if (workspaceAncestors.has(`${info.dev}:${info.ino}`)) return true;
    } catch {
      // Global settings directory may not exist yet.
    }
  }
  return false;
}

function isGlobalSettingsPath(canonical: string): boolean {
  return isGlobalPathIn(canonical, globalSettingsDirs());
}

function isUnsafeAcpGlobalPath(canonical: string): boolean {
  return isGlobalPathIn(canonical, [...globalSettingsDirs(), ...devinGlobalDirs()]);
}

function stripTrailingDirSyntax(targetPath: string): string {
  let trimmed = targetPath;
  while (trimmed.length > 1) {
    if (trimmed.endsWith(sep)) {
      trimmed = trimmed.slice(0, -sep.length);
      continue;
    }
    if (trimmed.endsWith(`${sep}.`)) {
      trimmed = trimmed.slice(0, -(sep.length + 1));
      continue;
    }
    break;
  }
  return trimmed.length === 0 ? sep : trimmed;
}

export function validateWorkspaceScope(workspace: string, checkOverrides = true): string {
  if (typeof workspace !== 'string' || workspace.length === 0 || workspace.includes('\0')) fail('invalid-workspace');
  const trimmed = stripTrailingDirSyntax(workspace);
  let direct;
  try {
    direct = lstatSync(trimmed);
  } catch {
    fail('invalid-workspace');
  }
  if (direct.isSymbolicLink() || !direct.isDirectory()) fail('invalid-workspace');
  let canonical: string;
  try {
    canonical = realpathSync(trimmed);
  } catch {
    fail('invalid-workspace');
  }
  let stat;
  try {
    stat = lstatSync(canonical);
  } catch {
    fail('invalid-workspace');
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) fail('invalid-workspace');
  if (isGlobalSettingsPath(canonical)) fail('global-settings-forbidden');
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) fail('invalid-workspace');
  if ((stat.mode & 0o077) !== 0) fail('invalid-workspace');
  if (parse(canonical).root === canonical) fail('invalid-workspace');
  const home = homedir();
  if (home.length > 0) {
    let realHome = home;
    try {
      realHome = realpathSync(home);
    } catch {
      realHome = home;
    }
    if (canonical === home || canonical === realHome) fail('invalid-workspace');
  }
  if (checkOverrides) {
    rejectOverrides(canonical, false);
    rejectDesktopEnvironment();
  }
  return canonical;
}

function validateWorkspaceProfile(profiles: readonly Profile[], group: Group): { profile: Profile; providers: string[] } {
  if (!INVENTORY_GROUPS.includes(group)) fail('invalid-profiles');
  const selected = profiles.filter((profile) => profile.group === group);
  if (selected.length !== 1) fail('invalid-profiles');
  const profile = selected[0];
  if (profile.blockers.length > 0) fail('profile-blocked');
  if (
    profile.defaultId === null ||
    profile.choices.length === 0 ||
    !profile.choices.some((choice) => choice.id === profile.defaultId)
  ) {
    fail('invalid-profiles');
  }
  const providerSet = new Set<string>();
  for (const choice of profile.choices) {
    if (!validInventoryId(choice.id)) fail('invalid-profiles');
    if (choice.label.length === 0 || choice.effort.length === 0 || choice.version.length === 0) {
      fail('invalid-profiles');
    }
    const slash = choice.id.indexOf('/');
    if (slash <= 0) fail('invalid-profiles');
    providerSet.add(choice.id.slice(0, slash));
  }
  const providers = [...providerSet].sort();
  if (providers.length === 0) fail('invalid-profiles');
  return { profile, providers };
}

function renderWorkspace(
  workspace: string,
  profile: Profile,
  providers: readonly string[],
  inputs: unknown,
  full: boolean,
  publicCleared: boolean,
): Rendered {
  const shared = ['shell', 'subagent', 'external_directory'].map(deny);
  const policies = [
    deny('provider.use'),
    ...providers.map((provider) => ({ action: 'provider.use', resource: provider, effect: 'allow' })),
    deny('mcp.use'),
    deny('websearch.use'),
  ];
  const config = {
    update: 'disable',
    model: profile.defaultId,
    default_agent: 'build',
    policies,
    agents: {
      build: { permissions: shared },
      plan: { permissions: [...shared, deny('edit')] },
    },
    plugins: [{
      package: plugin,
      options: {
        workspace,
        choices: profile.choices,
        client: 'opencode-desktop',
        group: profile.group,
      },
    }],
  };
  return {
    documents: { desktop: `${JSON.stringify(config, null, 2)}\n` },
    binding: JSON.stringify(['workspace', inputs, full, publicCleared, PLUGIN_DIGEST, profile.group, 'opencode-desktop']),
    configs: { desktop: config },
  };
}

function verifyWorkspaceInstalled(workspace: string, rendered: Rendered): void {
  validateWorkspaceScope(workspace, true);
  verifyPlugin();
  let bytes: string;
  try {
    bytes = readFileSync(join(workspace, 'opencode.json'), 'utf8');
  } catch {
    fail('static-verification');
  }
  if (bytes !== rendered.documents.desktop) fail('static-verification');
}

function prepareWorkspace(input: WorkspaceInput): {
  canonical: string;
  profile: Profile;
  providers: string[];
  rendered: Rendered;
} {
  verifyPlugin();
  const canonical = validateWorkspaceScope(input.workspace, true);
  const { profile, providers } = validateWorkspaceProfile(input.profiles, input.desktop);
  const rendered = renderWorkspace(canonical, profile, providers, input.inputs, input.full, input.publicCleared);
  return { canonical, profile, providers, rendered };
}

export function previewWorkspace(input: WorkspaceInput): WorkspacePreview {
  const { canonical, profile, providers, rendered } = prepareWorkspace(input);
  const review = desktopTransaction.preview(
    canonical,
    rendered.documents as Record<'desktop', string>,
    rendered.binding,
  );
  return {
    mode: 'aggregate',
    digest: review.digest,
    group: input.desktop,
    choices: profile.choices.length,
    providers: providers.length,
    hasDefault: profile.defaultId !== null,
    blockers: [...profile.blockers],
    changes: review.changes.map((change) => ({
      group: input.desktop,
      action: change.action,
      changedFields: fieldDiff(change.before, change.after).length,
    })),
  };
}

export function applyWorkspace(input: WorkspaceInput & { digest: string }): SandboxApplyResult {
  const { canonical, rendered } = prepareWorkspace(input);
  const undo = desktopTransaction.apply(
    canonical,
    rendered.documents as Record<'desktop', string>,
    rendered.binding,
    input.digest,
    () => {
      verifyWorkspaceInstalled(canonical, rendered);
    },
  );
  return { digest: undo, verified: true };
}

export function rollbackWorkspace(workspace: string, desktop: Group, digest: string): SandboxRollbackResult {
  const canonical = validateWorkspaceScope(workspace, false);
  desktopTransaction.rollback(canonical, digest, desktopGuard(desktop));
  return { restored: true };
}

function teamWorkspaceGuard(expectedGroup: Group, expectedClient: TeamClient): (documents: Record<'desktop', string>) => void {
  return (documents) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(documents.desktop) as unknown;
    } catch {
      throw new TransactionError('receipt-invalid');
    }
    if (!isRecord(parsed) || !Array.isArray(parsed.plugins)) throw new TransactionError('receipt-invalid');
    const first: unknown = parsed.plugins[0];
    if (!isRecord(first) || !isRecord(first.options)) throw new TransactionError('receipt-invalid');
    if (first.options.client !== expectedClient) throw new TransactionError('group-mismatch');
    if (first.options.group !== expectedGroup) throw new TransactionError('group-mismatch');
    if (
      typeof first.options.teamPort !== 'number' ||
      !Number.isInteger(first.options.teamPort) ||
      first.options.teamPort < 1024 ||
      first.options.teamPort > 65535
    ) {
      throw new TransactionError('group-mismatch');
    }
  };
}

function renderTeamWorkspace(
  workspace: string,
  profile: Profile,
  client: TeamClient,
  port: number,
  providers: readonly string[],
  roster: readonly Worker[],
  inputs: ProjectionInputs,
  publicCleared: boolean,
): Rendered {
  const lead = roster.find((worker) => worker.agent === 'team');
  if (lead === undefined) fail('invalid-profiles');
  const denyAll = { action: '*', resource: '*', effect: 'deny' };
  const readWorkspace = { action: 'read', resource: '*', effect: 'allow' };
  const editWorkspace = { action: 'edit', resource: '*', effect: 'allow' };
  const denyEscapes = ['shell', 'subagent', 'external_directory'].map(deny);
  const policies = [
    deny('provider.use'),
    ...providers.map((provider) => ({ action: 'provider.use', resource: provider, effect: 'allow' })),
    deny('mcp.use'),
    deny('websearch.use'),
  ];
  const config = {
    update: 'disable',
    model: lead.id,
    default_agent: 'team',
    policies,
    agents: {
      team: { mode: 'primary', permissions: [denyAll], steps: 1 },
      research: { mode: 'primary', permissions: [denyAll, readWorkspace, ...denyEscapes], steps: 2 },
      writer: { mode: 'primary', permissions: [denyAll, editWorkspace, ...denyEscapes], steps: 2 },
      reviewer: { mode: 'primary', permissions: [denyAll, readWorkspace, ...denyEscapes], steps: 2 },
      build: { permissions: [denyAll, readWorkspace, editWorkspace, ...denyEscapes], steps: 2 },
      plan: { permissions: [denyAll, readWorkspace, ...denyEscapes], steps: 2 },
    },
    plugins: [{
      package: plugin,
      options: {
        workspace,
        client,
        group: profile.group,
        teamPort: port,
        workers: roster.map((worker) => ({ agent: worker.agent, id: worker.id, effort: worker.effort })),
      },
    }],
  };
  return {
    documents: { desktop: `${JSON.stringify(config, null, 2)}\n` },
    binding: JSON.stringify(['workspace-team', inputs, roster, publicCleared, PLUGIN_DIGEST, profile.group, client, port]),
    configs: { desktop: config },
  };
}

function prepareTeamWorkspace(input: TeamWorkspaceInput): {
  canonical: string;
  profile: Profile;
  providers: string[];
  agents: Record<Agent, number>;
  rendered: Rendered;
} {
  verifyPlugin();
  if (input.client !== 'devin-acp' && input.client !== 'opencode-desktop') fail('invalid-client');
  validatePort(input.port);
  const canonical = validateWorkspaceScope(input.workspace, true);
  const { profile } = validateWorkspaceProfile(input.profiles, input.desktop);
  if (!Array.isArray(input.roster) || input.roster.length === 0) fail('invalid-profiles');
  try {
    createTeam(
      { inputs: input.inputs, roster: input.roster },
      { group: input.desktop, publicCleared: input.publicCleared, capacity: {} },
    );
  } catch {
    fail('invalid-profiles');
  }
  if (input.roster.filter((worker) => worker.agent === 'team').length !== 1) fail('invalid-profiles');

  const providerSet = new Set<string>();
  const agents: Record<Agent, number> = { team: 0, research: 0, writer: 0, reviewer: 0 };
  for (const worker of input.roster) {
    const slash = worker.id.indexOf('/');
    if (slash <= 0) fail('invalid-profiles');
    providerSet.add(worker.id.slice(0, slash));
    agents[worker.agent] += 1;
  }
  const providers = [...providerSet].sort();
  if (providers.length === 0) fail('invalid-profiles');

  const rendered = renderTeamWorkspace(
    canonical,
    profile,
    input.client,
    input.port,
    providers,
    input.roster,
    input.inputs,
    input.publicCleared,
  );
  return { canonical, profile, providers, agents, rendered };
}

export function previewTeamWorkspace(input: TeamWorkspaceInput): TeamWorkspacePreview {
  const { canonical, profile, providers, agents, rendered } = prepareTeamWorkspace(input);
  const review = desktopTransaction.preview(
    canonical,
    rendered.documents as Record<'desktop', string>,
    rendered.binding,
  );
  return {
    mode: 'aggregate',
    digest: review.digest,
    group: input.desktop,
    client: input.client,
    workers: input.roster.length,
    providers: providers.length,
    agents,
    blockers: [...profile.blockers],
    changes: review.changes.map((change) => ({
      group: input.desktop,
      action: change.action,
      changedFields: fieldDiff(change.before, change.after).length,
    })),
  };
}

export function applyTeamWorkspace(input: TeamWorkspaceInput & { digest: string }): SandboxApplyResult {
  const { canonical, rendered } = prepareTeamWorkspace(input);
  const undo = desktopTransaction.apply(
    canonical,
    rendered.documents as Record<'desktop', string>,
    rendered.binding,
    input.digest,
    () => {
      verifyWorkspaceInstalled(canonical, rendered);
    },
  );
  return { digest: undo, verified: true };
}

export function rollbackTeamWorkspace(
  workspace: string,
  desktop: Group,
  client: TeamClient,
  digest: string,
): SandboxRollbackResult {
  if (client !== 'devin-acp' && client !== 'opencode-desktop') fail('invalid-client');
  if (!INVENTORY_GROUPS.includes(desktop)) fail('invalid-profiles');
  const canonical = validateWorkspaceScope(workspace, false);
  desktopTransaction.rollback(canonical, digest, teamWorkspaceGuard(desktop, client));
  return { restored: true };
}

export function validateAcpDirScope(acpDir: string, checkOverrides = true): string {
  if (typeof acpDir !== 'string' || acpDir.length === 0 || CONTROL_CHARS.test(acpDir)) fail('invalid-acp-dir');
  const trimmed = stripTrailingDirSyntax(acpDir);
  let direct;
  try {
    direct = lstatSync(trimmed);
  } catch {
    fail('invalid-acp-dir');
  }
  if (direct.isSymbolicLink() || !direct.isDirectory()) fail('invalid-acp-dir');
  let canonical: string;
  try {
    canonical = realpathSync(trimmed);
  } catch {
    fail('invalid-acp-dir');
  }
  let stat;
  try {
    stat = lstatSync(canonical);
  } catch {
    fail('invalid-acp-dir');
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) fail('invalid-acp-dir');
  if (isUnsafeAcpGlobalPath(canonical)) fail('global-settings-forbidden');
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) fail('invalid-acp-dir');
  if ((stat.mode & 0o077) !== 0) fail('invalid-acp-dir');
  if (parse(canonical).root === canonical) fail('invalid-acp-dir');
  const home = homedir();
  if (home.length > 0) {
    let realHome = home;
    try {
      realHome = realpathSync(home);
    } catch {
      realHome = home;
    }
    if (canonical === home || canonical === realHome) fail('invalid-acp-dir');
  }
  if (checkOverrides) {
    rejectOverrides(canonical, true);
    rejectDesktopEnvironment();
  }
  return canonical;
}

export function validateAcpWorkspaceScope(workspace: string, checkOverrides = true): string {
  if (typeof workspace !== 'string' || workspace.length === 0 || CONTROL_CHARS.test(workspace)) fail('invalid-workspace');
  const canonical = validateWorkspaceScope(workspace, false);
  if (isUnsafeAcpGlobalPath(canonical)) fail('global-settings-forbidden');
  if (checkOverrides) {
    rejectOverrides(canonical, true);
    rejectDesktopEnvironment();
  }
  return canonical;
}

function validateAcpProfiles(
  profiles: readonly Profile[],
  group?: Group,
): { groups: Group[]; entries: { profile: Profile; providers: string[] }[]; distinctProviders: number } {
  if (group !== undefined && !INVENTORY_GROUPS.includes(group)) fail('invalid-profiles');
  const targetGroups: Group[] = group === undefined ? [...INVENTORY_GROUPS] : [group];
  const entries: { profile: Profile; providers: string[] }[] = [];
  const allProviders = new Set<string>();
  for (const targetGroup of targetGroups) {
    const validated = validateWorkspaceProfile(profiles, targetGroup);
    const seenIds = new Set<string>();
    for (const choice of validated.profile.choices) {
      if (seenIds.has(choice.id)) fail('invalid-profiles');
      seenIds.add(choice.id);
      if (
        choice.effort.trim().length === 0 ||
        CONTROL_CHARS.test(choice.effort) ||
        CONTROL_CHARS.test(choice.label) ||
        CONTROL_CHARS.test(choice.version)
      ) {
        fail('invalid-profiles');
      }
    }
    for (const provider of validated.providers) allProviders.add(provider);
    entries.push(validated);
  }
  return { groups: targetGroups, entries, distinctProviders: allProviders.size };
}

function renderAcpProfiles(
  workspace: string,
  entries: readonly { profile: Profile; providers: readonly string[] }[],
  inputs: unknown,
  full: boolean,
  publicCleared: boolean,
): Rendered {
  const documents: Record<string, string> = {};
  const configs: Record<string, unknown> = {};
  const shared = ['shell', 'subagent', 'external_directory'].map(deny);
  for (const { profile, providers } of entries) {
    const policies = [
      deny('provider.use'),
      ...providers.map((provider) => ({ action: 'provider.use', resource: provider, effect: 'allow' })),
      deny('mcp.use'),
      deny('websearch.use'),
    ];
    const config = {
      update: 'disable',
      model: profile.defaultId,
      default_agent: 'build',
      policies,
      agents: {
        build: { permissions: shared },
        plan: { permissions: [...shared, deny('edit')] },
      },
      plugins: [{
        package: plugin,
        options: {
          workspace,
          choices: profile.choices,
          client: 'devin-acp',
          group: profile.group,
        },
      }],
    };
    configs[profile.group] = config;
    documents[profile.group] = `${JSON.stringify(config, null, 2)}\n`;
  }
  const workspaceHash = createHash('sha256').update(workspace).digest('hex');
  return {
    documents,
    binding: JSON.stringify([
      'acp-profiles',
      entries.map((entry) => entry.profile.group),
      workspaceHash,
      inputs,
      full,
      publicCleared,
      PLUGIN_DIGEST,
      'devin-acp',
    ]),
    configs,
  };
}

function verifyAcpInstalled(
  acpDir: string,
  workspace: string,
  groups: readonly Group[],
  rendered: Rendered,
): void {
  validateAcpDirScope(acpDir, true);
  validateAcpWorkspaceScope(workspace, true);
  verifyPlugin();
  for (const group of groups) {
    const target = join(acpDir, `acp-${group}.json`);
    let stat;
    try {
      stat = lstatSync(target);
    } catch {
      fail('static-verification');
    }
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600) {
      fail('static-verification');
    }
    let bytes: string;
    try {
      bytes = readFileSync(target, 'utf8');
    } catch {
      fail('static-verification');
    }
    if (bytes !== rendered.documents[group]) fail('static-verification');
    let parsed: unknown;
    try {
      parsed = JSON.parse(bytes) as unknown;
    } catch {
      fail('static-verification');
    }
    if (
      !isRecord(parsed) ||
      parsed.providers !== undefined ||
      JSON.stringify(parsed) !== JSON.stringify(rendered.configs[group])
    ) {
      fail('static-verification');
    }
  }
}

function acpGuard<K extends Group>(expectedGroups: readonly K[]): (documents: Record<K, string>) => void {
  return (documents) => {
    for (const group of expectedGroups) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(documents[group]) as unknown;
      } catch {
        throw new TransactionError('receipt-invalid');
      }
      if (!isRecord(parsed) || parsed.providers !== undefined || !Array.isArray(parsed.plugins)) {
        throw new TransactionError('receipt-invalid');
      }
      const first: unknown = parsed.plugins[0];
      if (!isRecord(first) || !isRecord(first.options)) throw new TransactionError('receipt-invalid');
      if (first.options.client !== 'devin-acp') throw new TransactionError('group-mismatch');
      if (first.options.group !== group) throw new TransactionError('group-mismatch');
      if (first.options.teamPort !== undefined) throw new TransactionError('group-mismatch');
    }
  };
}

function acpPreviewTx(acpDir: string, rendered: Rendered, group?: Group): Review<Group> {
  if (group === undefined) {
    return acpProfilesTransaction.preview(acpDir, rendered.documents as Documents, rendered.binding);
  }
  switch (group) {
    case 'free-private':
      return acpGroupTransactions['free-private'].preview(
        acpDir,
        rendered.documents as Record<'free-private', string>,
        rendered.binding,
      );
    case 'free-public':
      return acpGroupTransactions['free-public'].preview(
        acpDir,
        rendered.documents as Record<'free-public', string>,
        rendered.binding,
      );
    case 'included-private':
      return acpGroupTransactions['included-private'].preview(
        acpDir,
        rendered.documents as Record<'included-private', string>,
        rendered.binding,
      );
  }
}

function acpApplyTx(
  acpDir: string,
  rendered: Rendered,
  digest: string,
  verify: () => void,
  group?: Group,
): string | null {
  if (group === undefined) {
    return acpProfilesTransaction.apply(acpDir, rendered.documents as Documents, rendered.binding, digest, verify);
  }
  switch (group) {
    case 'free-private':
      return acpGroupTransactions['free-private'].apply(
        acpDir,
        rendered.documents as Record<'free-private', string>,
        rendered.binding,
        digest,
        verify,
      );
    case 'free-public':
      return acpGroupTransactions['free-public'].apply(
        acpDir,
        rendered.documents as Record<'free-public', string>,
        rendered.binding,
        digest,
        verify,
      );
    case 'included-private':
      return acpGroupTransactions['included-private'].apply(
        acpDir,
        rendered.documents as Record<'included-private', string>,
        rendered.binding,
        digest,
        verify,
      );
  }
}

function acpRollbackTx(acpDir: string, digest: string, group?: Group): void {
  if (group === undefined) {
    acpProfilesTransaction.rollback(acpDir, digest, acpGuard(INVENTORY_GROUPS));
    return;
  }
  switch (group) {
    case 'free-private':
      acpGroupTransactions['free-private'].rollback(acpDir, digest, acpGuard(['free-private'] as const));
      return;
    case 'free-public':
      acpGroupTransactions['free-public'].rollback(acpDir, digest, acpGuard(['free-public'] as const));
      return;
    case 'included-private':
      acpGroupTransactions['included-private'].rollback(acpDir, digest, acpGuard(['included-private'] as const));
      return;
  }
}

function prepareAcpProfiles(input: AcpProfilesInput): {
  canonicalAcpDir: string;
  canonicalWorkspace: string;
  groups: Group[];
  entries: { profile: Profile; providers: string[] }[];
  distinctProviders: number;
  rendered: Rendered;
} {
  verifyPlugin();
  const canonicalAcpDir = validateAcpDirScope(input.acpDir, true);
  const canonicalWorkspace = validateAcpWorkspaceScope(input.workspace, true);
  const { groups, entries, distinctProviders } = validateAcpProfiles(input.profiles, input.group);
  const rendered = renderAcpProfiles(
    canonicalWorkspace,
    entries,
    input.inputs,
    input.full,
    input.publicCleared,
  );
  return { canonicalAcpDir, canonicalWorkspace, groups, entries, distinctProviders, rendered };
}

export function previewAcpProfiles(input: AcpProfilesInput): AcpProfilesPreview {
  const { canonicalAcpDir, entries, distinctProviders, rendered } = prepareAcpProfiles(input);
  const review = acpPreviewTx(canonicalAcpDir, rendered, input.group);
  const groupSummaries: AcpProfileGroupSummary[] = entries.map(({ profile, providers }) => ({
    group: profile.group,
    choices: profile.choices.length,
    providers: providers.length,
    hasDefault: profile.defaultId !== null,
    blockers: [...profile.blockers],
  }));
  return {
    mode: 'aggregate',
    client: 'devin-acp',
    digest: review.digest,
    groups: groupSummaries,
    totals: {
      groups: groupSummaries.length,
      choices: groupSummaries.reduce((sum, entry) => sum + entry.choices, 0),
      providers: distinctProviders,
      defaults: groupSummaries.filter((entry) => entry.hasDefault).length,
      blocked: groupSummaries.filter((entry) => entry.blockers.length > 0).length,
    },
    changes: review.changes.map((change) => ({
      group: change.group,
      action: change.action,
      changedFields: fieldDiff(change.before, change.after).length,
    })),
  };
}

export function applyAcpProfiles(input: AcpProfilesInput & { digest: string }): SandboxApplyResult {
  const { canonicalAcpDir, canonicalWorkspace, groups, rendered } = prepareAcpProfiles(input);
  const undo = acpApplyTx(
    canonicalAcpDir,
    rendered,
    input.digest,
    () => {
      verifyAcpInstalled(canonicalAcpDir, canonicalWorkspace, groups, rendered);
    },
    input.group,
  );
  return { digest: undo, verified: true };
}

export function rollbackAcpProfiles(acpDir: string, digest: string, group?: Group): SandboxRollbackResult {
  if (group !== undefined && !INVENTORY_GROUPS.includes(group)) fail('invalid-profiles');
  const canonicalAcpDir = validateAcpDirScope(acpDir, false);
  acpRollbackTx(canonicalAcpDir, digest, group);
  return { restored: true };
}
