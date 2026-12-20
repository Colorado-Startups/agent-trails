import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { CHECKS, type Group } from '../src/types.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const cliPath = join(root, 'src', 'cli.ts');
const pluginDir = fileURLToPath(new URL('../adapters/devin-acp/', import.meta.url));
const pluginDigest = createHash('sha256').update(readFileSync(join(pluginDir, 'index.js'))).digest('hex');

const DESKTOP_ENV_VARS = [
  'OPENCODE_CONFIG',
  'OPENCODE_CONFIG_CONTENT',
  'OPENCODE_CONFIG_DIR',
  'OPENCODE_CONFIG_PROJECT_DISABLE',
  'OPENCODE_CLI_CONFIG',
  'OPENCODE_CLI_CONFIG_CONTENT',
  'OPENCODE_DISABLE_PROJECT_CONFIG',
] as const;

function cleanEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of DESKTOP_ENV_VARS) delete env[name];
  return { ...env, ...extra };
}

function cli(args: readonly string[], env: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd: root,
    encoding: 'utf8',
    env: cleanEnv(env),
  });
}

function makeTempDir(prefix: string, mode = 0o700) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(dir, mode);
  return {
    path: dir,
    cleanup() {
      try {
        chmodSync(dir, 0o700);
      } catch {
        // Already removed.
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

type FixtureEntry = readonly [Group, string, string?];

function writeFixtures(
  dir: string,
  entries: readonly FixtureEntry[],
  options: { includeAcp?: boolean; includeEvidence?: boolean } = {},
) {
  const groups: Record<Group, string[]> = {
    'free-private': [],
    'free-public': [],
    'included-private': [],
  };
  const acpGroups: Record<Group, { id: string; name: string; efforts: string[] }[]> = {
    'free-private': [],
    'free-public': [],
    'included-private': [],
  };
  for (const [group, id, effort] of entries) {
    groups[group].push(id);
    const chosenEffort = effort ?? 'medium';
    acpGroups[group].push({
      id,
      name: `Fixture ${id.replace('/', ' ')}`,
      efforts: chosenEffort === 'default' ? [] : ['low', 'medium', 'high'],
    });
  }

  const catalog = {
    items: [],
    selectedPlanIds: [],
    listings: entries.map(([group, id]) => ({ group, id, access: 'unverified' })),
  };
  const inventory = { version: 1, groups };
  const prices = {
    checkedAt: '2026-01-01T00:00:00Z',
    scope: 'workspace test canary scope',
    rows: entries.map(([group, id]) => ({
      group,
      id,
      source: 'https://example.com/pricing',
      classification: 'zero listed text rates',
      input: '0',
      output: 0,
      request: '0',
    })),
  };
  const evidence = {
    version: 1,
    rows: entries.map(([group, id, effort], idx) => ({
      group,
      id,
      version: `v-${idx + 1}`,
      effort: effort ?? 'medium',
      source: 'https://example.com/evidence',
      checkedAt: '2026-01-03T00:00:00Z',
      expiresAt: '2099-03-01T00:00:00Z',
      checks: Object.fromEntries(CHECKS.map((check) => [check, true])),
      roles: {
        lead: { kind: 'coding-agent', passed: 8, total: 10, source: 'https://example.com/lead', checkedAt: '2026-01-02T00:00:00Z' },
        coder: { kind: 'role', passed: 9, total: 10, source: 'https://example.com/coder', checkedAt: '2026-01-02T00:00:00Z' },
        reviewer: { kind: 'synthetic', passed: 7, total: 10, source: 'https://example.com/rev', checkedAt: '2026-01-02T00:00:00Z' },
      },
    })),
  };
  const acp = { version: 1, groups: acpGroups };

  const paths = {
    catalog: join(dir, 'catalog.json'),
    inventory: join(dir, 'inventory.json'),
    prices: join(dir, 'prices.json'),
    evidence: join(dir, 'evidence.json'),
    acp: join(dir, 'acp.json'),
  };
  writeFileSync(paths.catalog, JSON.stringify(catalog));
  writeFileSync(paths.inventory, JSON.stringify(inventory));
  writeFileSync(paths.prices, JSON.stringify(prices));
  if (options.includeEvidence !== false) writeFileSync(paths.evidence, JSON.stringify(evidence));
  if (options.includeAcp !== false) writeFileSync(paths.acp, JSON.stringify(acp));

  const flags = [
    '--catalog', paths.catalog,
    '--inventory', paths.inventory,
    '--prices', paths.prices,
    ...(options.includeEvidence === false ? [] : ['--evidence', paths.evidence]),
    ...(options.includeAcp === false ? [] : ['--acp', paths.acp]),
  ];
  return { paths, flags };
}

function forbiddenKeys(value: unknown, keys = new Set(['favorite', 'favorites', 'session', 'sessions'])): string[] {
  if (Array.isArray(value)) return value.flatMap((entry) => forbiddenKeys(entry, keys));
  if (value === null || typeof value !== 'object') return [];
  return Object.entries(value as Record<string, unknown>).flatMap(([key, entry]) => [
    ...(keys.has(key) ? [key] : []),
    ...forbiddenKeys(entry, keys),
  ]);
}

function assertRedacted(text: string, forbidden: readonly string[]) {
  for (const token of forbidden) {
    assert.equal(text.includes(token), false, `unexpected leak of ${JSON.stringify(token)} in: ${text}`);
  }
}

test('real-input workspace preview, apply, static verify, no-op reapply, and byte-exact rollback succeed without leaks', () => {
  const inputsDir = makeTempDir('agent-trails-ws-in-');
  const ws = makeTempDir('agent-trails-ws-out-');
  const entries: readonly FixtureEntry[] = [
    ['included-private', 'alpha-vendor/model-one', 'medium'],
    ['included-private', 'beta-vendor/model-two', 'default'],
    ['free-private', 'delta-vendor/private-only', 'medium'],
    ['free-public', 'gamma-vendor/public-only', 'high'],
  ];
  const canaries = [
    inputsDir.path,
    ws.path,
    'alpha-vendor',
    'beta-vendor',
    'delta-vendor',
    'gamma-vendor',
    'model-one',
    'model-two',
    'private-only',
    'public-only',
    'Fixture ',
    'workspace test canary scope',
  ];
  try {
    const { flags } = writeFixtures(inputsDir.path, entries);
    const favorite = join(ws.path, 'favorite.json');
    const session = join(ws.path, 'session.json');
    writeFileSync(favorite, 'favorite-sentinel');
    writeFileSync(session, 'session-sentinel');

    const previewText = cli(['setup', 'preview', '--desktop', 'included-private', '--workspace', ws.path, ...flags]);
    assert.equal(previewText.status, 0, previewText.stderr);
    assert.match(previewText.stdout, /^Agent Trails OpenCode Desktop workspace preview/);
    assert.match(previewText.stdout, /aggregate only/);
    assertRedacted(previewText.stdout + previewText.stderr, canaries);

    const previewRes = cli(['setup', 'preview', '--desktop', 'included-private', '--workspace', ws.path, ...flags, '--json']);
    assert.equal(previewRes.status, 0, previewRes.stderr);
    assertRedacted(previewRes.stdout + previewRes.stderr, canaries);
    const preview = JSON.parse(previewRes.stdout) as {
      mode: string;
      digest: string;
      group: Group;
      choices: number;
      providers: number;
      hasDefault: boolean;
      blockers: string[];
      changes: { group: Group; action: string; changedFields: number }[];
    };
    assert.equal(preview.mode, 'aggregate');
    assert.match(preview.digest, /^[0-9a-f]{64}$/);
    assert.equal(preview.group, 'included-private');
    assert.equal(preview.choices, 2);
    assert.equal(preview.providers, 2);
    assert.equal(preview.hasDefault, true);
    assert.deepEqual(preview.blockers, []);
    assert.equal(preview.changes.length, 1);
    assert.equal(preview.changes[0]?.group, 'included-private');
    assert.equal(preview.changes[0]?.action, 'create');
    assert.ok((preview.changes[0]?.changedFields ?? 0) > 0);
    assert.equal(existsSync(join(ws.path, 'opencode.json')), false);

    const applyRes = cli([
      'setup', 'apply', '--desktop', 'included-private', '--workspace', ws.path,
      '--digest', preview.digest, ...flags, '--json',
    ]);
    assert.equal(applyRes.status, 0, applyRes.stderr);
    assertRedacted(applyRes.stdout + applyRes.stderr, canaries);
    assert.deepEqual(JSON.parse(applyRes.stdout), { digest: preview.digest, verified: true });

    const target = join(ws.path, 'opencode.json');
    const receipt = join(ws.path, '.agent-trails.json');
    assert.equal(statSync(target).mode & 0o777, 0o600);
    assert.equal(statSync(receipt).mode & 0o777, 0o600);
    const installed = JSON.parse(readFileSync(target, 'utf8')) as {
      update: string;
      model: string;
      default_agent: string;
      policies: { action: string; resource: string; effect: string }[];
      agents: Record<string, { permissions: { action: string; resource: string; effect: string }[] }>;
      providers?: unknown;
      plugins: { package: string; options: { workspace: string; client: string; group: Group; choices: { id: string }[] } }[];
    };
    assert.equal(installed.update, 'disable');
    assert.equal(installed.default_agent, 'build');
    assert.equal(installed.providers, undefined);
    assert.deepEqual(forbiddenKeys(installed), []);
    assert.deepEqual(installed.policies, [
      { action: 'provider.use', resource: '*', effect: 'deny' },
      { action: 'provider.use', resource: 'alpha-vendor', effect: 'allow' },
      { action: 'provider.use', resource: 'beta-vendor', effect: 'allow' },
      { action: 'mcp.use', resource: '*', effect: 'deny' },
      { action: 'websearch.use', resource: '*', effect: 'deny' },
    ]);
    assert.equal(installed.plugins[0]?.package, pluginDir);
    assert.equal(installed.plugins[0]?.options.workspace, realpathSync(ws.path));
    assert.equal(installed.plugins[0]?.options.client, 'opencode-desktop');
    assert.equal(installed.plugins[0]?.options.group, 'included-private');
    assert.deepEqual(
      installed.plugins[0]?.options.choices.map((choice) => choice.id),
      ['alpha-vendor/model-one', 'beta-vendor/model-two'],
    );
    assert.equal(
      createHash('sha256').update(readFileSync(join(installed.plugins[0].package, 'index.js'))).digest('hex'),
      pluginDigest,
    );

    const receiptBefore = readFileSync(receipt);
    const repeatPreview = cli(['setup', 'preview', '--desktop', 'included-private', '--workspace', ws.path, ...flags, '--json']);
    assert.equal(repeatPreview.status, 0, repeatPreview.stderr);
    const repeatJson = JSON.parse(repeatPreview.stdout) as typeof preview;
    assert.equal(repeatJson.changes[0]?.action, 'unchanged');
    assert.equal(repeatJson.changes[0]?.changedFields, 0);

    const repeatApply = cli([
      'setup', 'apply', '--desktop', 'included-private', '--workspace', ws.path,
      '--digest', repeatJson.digest, ...flags, '--json',
    ]);
    assert.equal(repeatApply.status, 0, repeatApply.stderr);
    assert.deepEqual(readFileSync(receipt), receiptBefore);

    const rbText = cli([
      'setup', 'rollback', '--desktop', 'included-private', '--workspace', ws.path,
      '--digest', preview.digest,
    ]);
    assert.equal(rbText.status, 0, rbText.stderr);
    assert.match(rbText.stdout, /^Agent Trails OpenCode Desktop workspace rollback/);
    assertRedacted(rbText.stdout + rbText.stderr, canaries);
    assert.equal(existsSync(target), false);
    assert.equal(readFileSync(favorite, 'utf8'), 'favorite-sentinel');
    assert.equal(readFileSync(session, 'utf8'), 'session-sentinel');
  } finally {
    inputsDir.cleanup();
    ws.cleanup();
  }
});

test('workspace enforces blockers, public-clearance binding, and cross-group isolation', () => {
  const inputsDir = makeTempDir('agent-trails-ws-grp-in-');
  const ws = makeTempDir('agent-trails-ws-grp-out-');
  try {
    const noAcp = writeFixtures(inputsDir.path, [
      ['included-private', 'alpha-vendor/model-one', 'medium'],
    ], { includeAcp: false });
    const missingAcp = cli(['setup', 'preview', '--desktop', 'included-private', '--workspace', ws.path, ...noAcp.flags, '--json']);
    assert.equal(missingAcp.status, 1);
    assert.equal(missingAcp.stderr.trim(), 'error: sandbox profile-blocked');
    assertRedacted(missingAcp.stderr, [inputsDir.path, ws.path, 'alpha-vendor', 'model-one']);

    const full = writeFixtures(inputsDir.path, [
      ['included-private', 'alpha-vendor/model-one', 'medium'],
      ['free-public', 'gamma-vendor/public-one', 'high'],
    ]);

    const blockedPublic = cli(['setup', 'preview', '--desktop', 'free-public', '--workspace', ws.path, ...full.flags, '--json']);
    assert.equal(blockedPublic.status, 1);
    assert.equal(blockedPublic.stderr.trim(), 'error: sandbox profile-blocked');

    const clearedPreviewRes = cli([
      'setup', 'preview', '--desktop', 'free-public', '--workspace', ws.path,
      '--public-cleared', ...full.flags, '--json',
    ]);
    assert.equal(clearedPreviewRes.status, 0, clearedPreviewRes.stderr);
    const clearedPreview = JSON.parse(clearedPreviewRes.stdout) as { digest: string; choices: number };
    assert.equal(clearedPreview.choices, 1);

    const applyWithoutClear = cli([
      'setup', 'apply', '--desktop', 'free-public', '--workspace', ws.path,
      '--digest', clearedPreview.digest, ...full.flags, '--json',
    ]);
    assert.equal(applyWithoutClear.status, 1);
    assert.equal(applyWithoutClear.stderr.trim(), 'error: sandbox profile-blocked');

    const applyWrongGroup = cli([
      'setup', 'apply', '--desktop', 'included-private', '--workspace', ws.path,
      '--public-cleared', '--digest', clearedPreview.digest, ...full.flags, '--json',
    ]);
    assert.equal(applyWrongGroup.status, 1);
    assert.equal(applyWrongGroup.stderr.trim(), 'error: transaction digest-mismatch');

    const includedRes = cli([
      'setup', 'preview', '--desktop', 'included-private', '--workspace', ws.path,
      ...full.flags, '--json',
    ]);
    assert.equal(includedRes.status, 0, includedRes.stderr);
    const included = JSON.parse(includedRes.stdout) as { digest: string; choices: number };
    assert.equal(included.choices, 1);

    const includedApply = cli([
      'setup', 'apply', '--desktop', 'included-private', '--workspace', ws.path,
      '--digest', included.digest, ...full.flags, '--json',
    ]);
    assert.equal(includedApply.status, 0, includedApply.stderr);

    const wrongRollback = cli([
      'setup', 'rollback', '--desktop', 'free-private', '--workspace', ws.path,
      '--digest', included.digest, '--json',
    ]);
    assert.equal(wrongRollback.status, 1);
    assert.equal(wrongRollback.stderr.trim(), 'error: transaction group-mismatch');
    assert.equal(existsSync(join(ws.path, 'opencode.json')), true);

    const rightRollback = cli([
      'setup', 'rollback', '--desktop', 'included-private', '--workspace', ws.path,
      '--digest', included.digest, '--json',
    ]);
    assert.equal(rightRollback.status, 0, rightRollback.stderr);
    assert.equal(existsSync(join(ws.path, 'opencode.json')), false);
  } finally {
    inputsDir.cleanup();
    ws.cleanup();
  }
});

test('workspace unconditionally rejects global OpenCode settings paths and symlinked parents', () => {
  const inputsDir = makeTempDir('agent-trails-ws-glob-in-');
  const xdg = makeTempDir('agent-trails-ws-xdg-', 0o700);
  const fakeHome = makeTempDir('agent-trails-ws-home-', 0o700);
  const symParent = makeTempDir('agent-trails-ws-symparent-', 0o700);
  const xdgGlobal = join(xdg.path, 'opencode');
  const xdgNested = join(xdgGlobal, 'profiles');
  const homeTargets = [
    join(fakeHome.path, '.config', 'opencode'),
    join(fakeHome.path, '.opencode'),
    join(fakeHome.path, 'Library', 'Application Support', 'opencode'),
  ];
  mkdirSync(xdgNested, { recursive: true });
  chmodSync(xdgGlobal, 0o755);
  chmodSync(xdgNested, 0o700);
  for (const dir of homeTargets) {
    mkdirSync(dir, { recursive: true });
    chmodSync(dir, 0o700);
  }
  const linkedGlobal = join(symParent.path, 'via-link');
  symlinkSync(xdgGlobal, linkedGlobal);
  try {
    const { flags } = writeFixtures(inputsDir.path, [
      ['included-private', 'alpha-vendor/model-one', 'medium'],
    ]);
    const env = { XDG_CONFIG_HOME: xdg.path, HOME: fakeHome.path };

    const targets = [xdgGlobal, xdgNested, ...homeTargets, join(linkedGlobal, 'profiles')];
    for (const mode of [0o755, 0o700]) {
      chmodSync(xdgGlobal, mode);
      for (const target of targets) {
        const blocked = cli(['setup', 'preview', '--desktop', 'included-private', '--workspace', target, ...flags, '--json'], env);
        assert.equal(blocked.status, 1, `expected block for ${target} mode=${mode.toString(8)}`);
        assert.equal(blocked.stderr.trim(), 'error: sandbox global-settings-forbidden');
        assertRedacted(blocked.stderr, [xdg.path, fakeHome.path, symParent.path, inputsDir.path, 'alpha-vendor']);
      }
    }

    if (process.platform === 'darwin') {
      const mixedCase = join(xdg.path, 'OpenCode');
      const blockedMixed = cli(['setup', 'preview', '--desktop', 'included-private', '--workspace', mixedCase, ...flags, '--json'], env);
      assert.equal(blockedMixed.status, 1);
      assert.equal(blockedMixed.stderr.trim(), 'error: sandbox global-settings-forbidden');
    }

    const removedFlag = cli([
      'setup', 'preview', '--desktop', 'included-private', '--workspace', xdgGlobal,
      '--allow-global-settings', ...flags, '--json',
    ], env);
    assert.equal(removedFlag.status, 2);
  } finally {
    inputsDir.cleanup();
    xdg.cleanup();
    fakeHome.cleanup();
    symParent.cleanup();
  }
});

type PluginEvent = {
  kind: string;
  agent: string;
  model: { providerID: string; id: string; variant?: string };
  headers: Record<string, string>;
};

type PluginContext = {
  app: { version: string };
  location: { directory: string };
  options: Record<string, unknown>;
  model: { transform: (edit: (editor: {
    list: () => { providerID: string; id: string }[];
    remove: (providerID: string, id: string) => void;
  }) => void) => Promise<void> | void };
  session: { hook: (name: string, handler: (event: PluginEvent) => void) => Promise<void> | void };
};

test('installed workspace plugin allows exact marked client scope and fails closed on unmarked or mismatched launches', async () => {
  const inputsDir = makeTempDir('agent-trails-ws-plug-in-');
  const ws = makeTempDir('agent-trails-ws-plug-out-');
  const plugin = (await import(pathToFileURL(join(pluginDir, 'index.js')).href)).default as {
    setup: (ctx: PluginContext) => Promise<void>;
  };
  const priorClient = process.env.AGENT_TRAILS_CLIENT;
  try {
    const { flags } = writeFixtures(inputsDir.path, [
      ['included-private', 'alpha-vendor/model-one', 'medium'],
      ['included-private', 'beta-vendor/model-two', 'default'],
      ['free-private', 'delta-vendor/private-only', 'medium'],
    ]);
    const pRes = cli(['setup', 'preview', '--desktop', 'included-private', '--workspace', ws.path, ...flags, '--json']);
    assert.equal(pRes.status, 0, pRes.stderr);
    const digest = (JSON.parse(pRes.stdout) as { digest: string }).digest;
    const aRes = cli(['setup', 'apply', '--desktop', 'included-private', '--workspace', ws.path, '--digest', digest, ...flags, '--json']);
    assert.equal(aRes.status, 0, aRes.stderr);

    const installed = JSON.parse(readFileSync(join(ws.path, 'opencode.json'), 'utf8')) as {
      plugins: { options: Record<string, unknown> }[];
    };
    const options = installed.plugins[0]?.options;
    assert.ok(options);

    async function runPlugin(envClient: string | undefined, version: string, directory: string) {
      if (envClient === undefined) delete process.env.AGENT_TRAILS_CLIENT;
      else process.env.AGENT_TRAILS_CLIENT = envClient;
      const catalog = [
        { providerID: 'alpha-vendor', id: 'model-one' },
        { providerID: 'beta-vendor', id: 'model-two' },
        { providerID: 'delta-vendor', id: 'private-only' },
        { providerID: 'other-vendor', id: 'x' },
      ];
      const removed: string[] = [];
      const hooks = new Map<string, (event: PluginEvent) => void>();
      await plugin.setup({
        app: { version },
        location: { directory },
        options,
        model: {
          transform(edit) {
            edit({
              list: () => catalog,
              remove: (providerID, id) => { removed.push(`${providerID}/${id}`); },
            });
          },
        },
        session: {
          hook(name, handler) { hooks.set(name, handler); },
        },
      });
      const handler = hooks.get('model.request');
      assert.ok(handler);
      return { removed, handler };
    }

    for (const version of ['2.6.3', '2.6.6']) {
      const ok = await runPlugin('opencode-desktop', version, realpathSync(ws.path));
      assert.deepEqual(ok.removed, ['delta-vendor/private-only', 'other-vendor/x']);
      const allowedBuild: PluginEvent = {
        kind: 'primary',
        agent: 'build',
        model: { providerID: 'alpha-vendor', id: 'model-one', variant: 'medium' },
        headers: {},
      };
      ok.handler(allowedBuild);
      assert.equal(allowedBuild.headers['x-agent-trails-kind'], 'primary');
      assert.equal(allowedBuild.headers['x-agent-trails-agent'], 'build');

      const allowedPlan: PluginEvent = {
        kind: 'primary',
        agent: 'plan',
        model: { providerID: 'beta-vendor', id: 'model-two' },
        headers: {},
      };
      ok.handler(allowedPlan);
      assert.equal(allowedPlan.headers['x-agent-trails-agent'], 'plan');

      assert.throws(() => ok.handler({ ...allowedBuild, kind: 'title', headers: {} }), /Blocked by ACP profile: title/);
      assert.throws(() => ok.handler({ ...allowedBuild, kind: 'subagent', headers: {} }), /Blocked by ACP profile/);
      assert.throws(() => ok.handler({ ...allowedBuild, model: { providerID: 'alpha-vendor', id: 'model-one', variant: 'high' }, headers: {} }), /Blocked by ACP profile/);
      assert.throws(() => ok.handler({ ...allowedBuild, model: { providerID: 'delta-vendor', id: 'private-only', variant: 'medium' }, headers: {} }), /Blocked by ACP profile/);
    }

    const sampleBuild: PluginEvent = {
      kind: 'primary',
      agent: 'build',
      model: { providerID: 'alpha-vendor', id: 'model-one', variant: 'medium' },
      headers: {},
    };
    for (const [envClient, version, directory] of [
      [undefined, '2.6.6', realpathSync(ws.path)],
      ['opencode-desktop', '2.6.6', inputsDir.path],
      ['opencode-desktop', '2.6.4', realpathSync(ws.path)],
      ['opencode-desktop', '2.6.7', realpathSync(ws.path)],
    ] as const) {
      const closed = await runPlugin(envClient, version, directory);
      assert.deepEqual(closed.removed, [
        'alpha-vendor/model-one',
        'beta-vendor/model-two',
        'delta-vendor/private-only',
        'other-vendor/x',
      ]);
      assert.throws(() => closed.handler({ ...sampleBuild, headers: {} }), /Blocked by ACP profile/);
    }
  } finally {
    if (priorClient === undefined) delete process.env.AGENT_TRAILS_CLIENT;
    else process.env.AGENT_TRAILS_CLIENT = priorClient;
    inputsDir.cleanup();
    ws.cleanup();
  }
});

test('workspace rejects overrides, unmanaged targets, insecure mode, symlinks, hardlinks, stale digests, and concurrent edits', () => {
  const inputsDir = makeTempDir('agent-trails-ws-sec-in-');
  try {
    const { flags } = writeFixtures(inputsDir.path, [
      ['included-private', 'alpha-vendor/model-one', 'medium'],
    ]);

    for (const relative of ['opencode.jsonc', '.opencode']) {
      const ws = makeTempDir('agent-trails-ws-ov-');
      try {
        writeFileSync(join(ws.path, relative), '{}');
        const res = cli(['setup', 'preview', '--desktop', 'included-private', '--workspace', ws.path, ...flags, '--json']);
        assert.equal(res.status, 1);
        assert.equal(res.stderr.trim(), 'error: sandbox override-conflict');
      } finally {
        ws.cleanup();
      }
    }

    const envWs = makeTempDir('agent-trails-ws-env-');
    try {
      const res = cli(
        ['setup', 'preview', '--desktop', 'included-private', '--workspace', envWs.path, ...flags, '--json'],
        { OPENCODE_CONFIG: '/tmp/override.json' },
      );
      assert.equal(res.status, 1);
      assert.equal(res.stderr.trim(), 'error: sandbox override-conflict');
    } finally {
      envWs.cleanup();
    }

    const unmanagedWs = makeTempDir('agent-trails-ws-unm-');
    try {
      writeFileSync(join(unmanagedWs.path, 'opencode.json'), '{}');
      const res = cli(['setup', 'preview', '--desktop', 'included-private', '--workspace', unmanagedWs.path, ...flags, '--json']);
      assert.equal(res.status, 1);
      assert.equal(res.stderr.trim(), 'error: transaction unmanaged-target');
    } finally {
      unmanagedWs.cleanup();
    }

    const openWs = makeTempDir('agent-trails-ws-mode-', 0o755);
    try {
      const res = cli(['setup', 'preview', '--desktop', 'included-private', '--workspace', openWs.path, ...flags, '--json']);
      assert.equal(res.status, 1);
      assert.equal(res.stderr.trim(), 'error: sandbox invalid-workspace');
    } finally {
      openWs.cleanup();
    }

    const realWs = makeTempDir('agent-trails-ws-real-');
    const linkParent = makeTempDir('agent-trails-ws-link-');
    try {
      const sym = join(linkParent.path, 'ws-link');
      symlinkSync(realWs.path, sym);
      const res = cli(['setup', 'preview', '--desktop', 'included-private', '--workspace', sym, ...flags, '--json']);
      assert.equal(res.status, 1);
      assert.equal(res.stderr.trim(), 'error: sandbox invalid-workspace');
    } finally {
      realWs.cleanup();
      linkParent.cleanup();
    }

    const hardWs = makeTempDir('agent-trails-ws-hard-');
    try {
      const src = join(hardWs.path, 'source.json');
      writeFileSync(src, '{}');
      linkSync(src, join(hardWs.path, 'opencode.json'));
      const res = cli(['setup', 'preview', '--desktop', 'included-private', '--workspace', hardWs.path, ...flags, '--json']);
      assert.equal(res.status, 1);
      assert.match(res.stderr, /^error: transaction /);
    } finally {
      hardWs.cleanup();
    }

    const txWs = makeTempDir('agent-trails-ws-tx-');
    try {
      const p1 = cli(['setup', 'preview', '--desktop', 'included-private', '--workspace', txWs.path, ...flags, '--json']);
      assert.equal(p1.status, 0, p1.stderr);
      const d1 = (JSON.parse(p1.stdout) as { digest: string }).digest;
      const wrongDigest = `${d1[0] === '0' ? '1' : '0'}${d1.slice(1)}`;

      const badApply = cli([
        'setup', 'apply', '--desktop', 'included-private', '--workspace', txWs.path,
        '--digest', wrongDigest, ...flags, '--json',
      ]);
      assert.equal(badApply.status, 1);
      assert.equal(badApply.stderr.trim(), 'error: transaction digest-mismatch');

      const okApply = cli([
        'setup', 'apply', '--desktop', 'included-private', '--workspace', txWs.path,
        '--digest', d1, ...flags, '--json',
      ]);
      assert.equal(okApply.status, 0, okApply.stderr);

      const badRollback = cli([
        'setup', 'rollback', '--desktop', 'included-private', '--workspace', txWs.path,
        '--digest', wrongDigest, '--json',
      ]);
      assert.equal(badRollback.status, 1);
      assert.equal(badRollback.stderr.trim(), 'error: transaction digest-mismatch');

      const target = join(txWs.path, 'opencode.json');
      const savedBytes = readFileSync(target);
      writeFileSync(target, 'manual-edit');
      const concurrentRollback = cli([
        'setup', 'rollback', '--desktop', 'included-private', '--workspace', txWs.path,
        '--digest', d1, '--json',
      ]);
      assert.equal(concurrentRollback.status, 1);
      assert.equal(concurrentRollback.stderr.trim(), 'error: transaction concurrent-edit');
      assert.equal(readFileSync(target, 'utf8'), 'manual-edit');

      writeFileSync(target, savedBytes);
      chmodSync(target, 0o600);
      writeFileSync(join(txWs.path, 'opencode.jsonc'), '{}');
      const overlayRollback = cli(
        ['setup', 'rollback', '--desktop', 'included-private', '--workspace', txWs.path, '--digest', d1, '--json'],
        { OPENCODE_CONFIG: '/tmp/override.json' },
      );
      assert.equal(overlayRollback.status, 0, overlayRollback.stderr);
      assert.equal(existsSync(target), false);
    } finally {
      txWs.cleanup();
    }
  } finally {
    inputsDir.cleanup();
  }
});

test('workspace CLI rejects invalid flag combinations without path leaks', () => {
  const secretPath = join(tmpdir(), 'secret-workspace-canary');
  const dummyDigest = '0'.repeat(64);
  for (const args of [
    ['setup', 'preview', '--workspace', secretPath, '--desktop', 'included-private', '--demo'],
    ['setup', 'preview', '--workspace', secretPath, '--desktop', 'included-private', '--sandbox', secretPath, '--port', '49152'],
    ['setup', 'preview', '--workspace', secretPath, '--catalog', 'a', '--inventory', 'b', '--prices', 'c'],
    ['setup', 'preview', '--workspace', secretPath, '--desktop', 'included-private', '--digest', dummyDigest, '--catalog', 'a', '--inventory', 'b', '--prices', 'c'],
    ['setup', 'rollback', '--workspace', secretPath, '--desktop', 'included-private', '--digest', dummyDigest, '--catalog', 'a'],
    ['setup', 'rollback', '--workspace', secretPath, '--desktop', 'included-private', '--digest', dummyDigest, '--public-cleared'],
    ['setup', 'rollback', '--workspace', secretPath, '--desktop', 'included-private', '--digest', dummyDigest, '--full'],
    ['setup', 'preview', '--demo', '--allow-global-settings'],
  ]) {
    const res = cli(args);
    assert.equal(res.status, 2, args.join(' '));
    assert.equal(res.stdout, '');
    assert.equal(res.stderr.includes(secretPath), false);
  }
});
