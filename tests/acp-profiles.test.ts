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
import { fileURLToPath } from 'node:url';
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

type FixtureEntry = readonly [Group, string, boolean?];

function writeFixtures(dir: string, entries: readonly FixtureEntry[]) {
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
  const priceRows: Record<string, unknown>[] = [];
  const evidenceRows: Record<string, unknown>[] = [];

  entries.forEach(([group, id, qualified = true], idx) => {
    groups[group].push(id);
    acpGroups[group].push({
      id,
      name: `CanaryLabel ${id.replace('/', ' ')}`,
      efforts: ['low', 'medium', 'high'],
    });
    priceRows.push({
      group,
      id,
      source: 'https://example.com/pricing',
      classification: 'zero listed text rates',
      input: '0',
      output: 0,
      request: '0',
    });
    if (qualified) {
      evidenceRows.push({
        group,
        id,
        version: `v-${idx + 1}`,
        effort: 'medium',
        source: 'https://example.com/evidence',
        checkedAt: '2026-01-03T00:00:00Z',
        expiresAt: '2099-03-01T00:00:00Z',
        checks: Object.fromEntries(CHECKS.map((check) => [check, true])),
        roles: {
          lead: { kind: 'coding-agent', passed: 8, total: 10, source: 'https://example.com/lead', checkedAt: '2026-01-02T00:00:00Z' },
          coder: { kind: 'role', passed: 9, total: 10, source: 'https://example.com/coder', checkedAt: '2026-01-02T00:00:00Z' },
          reviewer: { kind: 'synthetic', passed: 7, total: 10, source: 'https://example.com/rev', checkedAt: '2026-01-02T00:00:00Z' },
        },
      });
    }
  });

  const catalog = {
    items: [],
    selectedPlanIds: [],
    listings: entries.map(([group, id]) => ({ group, id, access: 'unverified' })),
  };
  const inventory = { version: 1, groups };
  const prices = {
    checkedAt: '2026-01-01T00:00:00Z',
    scope: 'acp profiles test canary scope',
    rows: priceRows,
  };
  const evidence = { version: 1, rows: evidenceRows };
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
  writeFileSync(paths.evidence, JSON.stringify(evidence));
  writeFileSync(paths.acp, JSON.stringify(acp));

  return {
    paths,
    flags: [
      '--catalog', paths.catalog,
      '--inventory', paths.inventory,
      '--prices', paths.prices,
      '--evidence', paths.evidence,
      '--acp', paths.acp,
    ],
  };
}

function forbiddenKeys(value: unknown, keys = new Set(['favorite', 'favorites', 'session', 'sessions', 'providers'])): string[] {
  if (Array.isArray(value)) return value.flatMap((entry) => forbiddenKeys(entry, keys));
  if (value === null || typeof value !== 'object') return [];
  return Object.entries(value as Record<string, unknown>).flatMap(([key, entry]) => [
    ...(keys.has(key) ? [key] : []),
    ...forbiddenKeys(entry, keys),
  ]);
}

function assertNoLeaks(output: string, canaries: readonly string[]) {
  for (const canary of canaries) {
    assert.equal(output.includes(canary), false, `unexpected leak of ${canary}`);
  }
}

type PreviewPayload = {
  mode: string;
  client: string;
  digest: string;
  groups: { group: Group; choices: number; providers: number; hasDefault: boolean; blockers: string[] }[];
  totals: { groups: number; choices: number; providers: number; defaults: number; blocked: number };
  changes: { group: Group; action: string; changedFields: number }[];
};

const ALL_THREE: readonly FixtureEntry[] = [
  ['free-private', 'canary-vendor-a/private-model-1', true],
  ['free-public', 'canary-vendor-b/public-model-1', true],
  ['included-private', 'canary-vendor-c/included-model-1', true],
];

const PARTIAL_QUALIFIED: readonly FixtureEntry[] = [
  ['free-private', 'canary-vendor-a/private-blocked-1', false],
  ['free-public', 'canary-vendor-b/public-blocked-1', false],
  ['included-private', 'canary-vendor-c/included-ready-1', true],
];

test('all-3 ACP profiles preview, apply, statically verify, re-preview unchanged, rollback, and re-apply', () => {
  const fixtures = makeTempDir('agent-trails-acp-fix-');
  const acpDir = makeTempDir('agent-trails-acp-dir-');
  const workspace = makeTempDir('agent-trails-acp-ws-');
  try {
    const { flags } = writeFixtures(fixtures.path, ALL_THREE);
    const canaries = [
      'canary-vendor-a',
      'canary-vendor-b',
      'canary-vendor-c',
      'private-model-1',
      'public-model-1',
      'included-model-1',
      'CanaryLabel',
      fixtures.path,
      acpDir.path,
      workspace.path,
    ];
    const base = ['--acp-dir', acpDir.path, '--workspace', workspace.path, ...flags, '--public-cleared'];

    const previewRes = cli(['setup', 'preview', ...base, '--json']);
    assert.equal(previewRes.status, 0, previewRes.stderr);
    assertNoLeaks(previewRes.stdout + previewRes.stderr, canaries);
    const preview = JSON.parse(previewRes.stdout) as PreviewPayload;
    assert.equal(preview.mode, 'aggregate');
    assert.equal(preview.client, 'devin-acp');
    assert.match(preview.digest, /^[0-9a-f]{64}$/);
    assert.deepEqual(preview.totals, { groups: 3, choices: 3, providers: 3, defaults: 3, blocked: 0 });
    assert.deepEqual(preview.changes.map((c) => [c.group, c.action]), [
      ['free-private', 'create'],
      ['free-public', 'create'],
      ['included-private', 'create'],
    ]);

    const previewText = cli(['setup', 'preview', ...base]);
    assert.equal(previewText.status, 0, previewText.stderr);
    assertNoLeaks(previewText.stdout + previewText.stderr, canaries);
    assert.equal(previewText.stdout.includes('AGENT_TRAILS_CLIENT=devin-acp'), true);

    const applyRes = cli(['setup', 'apply', ...base, '--digest', preview.digest, '--json']);
    assert.equal(applyRes.status, 0, applyRes.stderr);
    assertNoLeaks(applyRes.stdout + applyRes.stderr, canaries);
    assert.deepEqual(JSON.parse(applyRes.stdout), { digest: preview.digest, verified: true });

    const expectedProvider: Record<Group, string> = {
      'free-private': 'canary-vendor-a',
      'free-public': 'canary-vendor-b',
      'included-private': 'canary-vendor-c',
    };
    const canonicalWs = realpathSync(workspace.path);
    for (const group of ['free-private', 'free-public', 'included-private'] as const) {
      const target = join(acpDir.path, `acp-${group}.json`);
      assert.equal(statSync(target).mode & 0o777, 0o600);
      const doc = JSON.parse(readFileSync(target, 'utf8')) as {
        update: string;
        model: string;
        default_agent: string;
        policies: { action: string; resource: string; effect: string }[];
        plugins: { package: string; options: { workspace: string; client: string; group: Group; choices: unknown[] } }[];
      };
      assert.equal(doc.update, 'disable');
      assert.equal(doc.default_agent, 'build');
      assert.equal(doc.model.startsWith(`${expectedProvider[group]}/`), true);
      assert.deepEqual(forbiddenKeys(doc), []);
      assert.deepEqual(doc.policies, [
        { action: 'provider.use', resource: '*', effect: 'deny' },
        { action: 'provider.use', resource: expectedProvider[group], effect: 'allow' },
        { action: 'mcp.use', resource: '*', effect: 'deny' },
        { action: 'websearch.use', resource: '*', effect: 'deny' },
      ]);
      assert.equal(doc.plugins.length, 1);
      assert.equal(doc.plugins[0].options.client, 'devin-acp');
      assert.equal(doc.plugins[0].options.group, group);
      assert.equal(doc.plugins[0].options.workspace, canonicalWs);
      const installedDigest = createHash('sha256')
        .update(readFileSync(join(doc.plugins[0].package, 'index.js')))
        .digest('hex');
      assert.equal(installedDigest, pluginDigest);
    }
    assert.equal(statSync(join(acpDir.path, '.agent-trails-acp.json')).mode & 0o777, 0o600);

    const rePreview = cli(['setup', 'preview', ...base, '--json']);
    assert.equal(rePreview.status, 0, rePreview.stderr);
    const reParsed = JSON.parse(rePreview.stdout) as PreviewPayload;
    assert.deepEqual(reParsed.changes.map((c) => [c.action, c.changedFields]), [
      ['unchanged', 0],
      ['unchanged', 0],
      ['unchanged', 0],
    ]);

    const rollbackRes = cli(['setup', 'rollback', '--acp-dir', acpDir.path, '--digest', preview.digest, '--json']);
    assert.equal(rollbackRes.status, 0, rollbackRes.stderr);
    assertNoLeaks(rollbackRes.stdout + rollbackRes.stderr, canaries);
    assert.deepEqual(JSON.parse(rollbackRes.stdout), { restored: true });
    for (const group of ['free-private', 'free-public', 'included-private'] as const) {
      assert.equal(existsSync(join(acpDir.path, `acp-${group}.json`)), false);
    }

    const secondRollback = cli(['setup', 'rollback', '--acp-dir', acpDir.path, '--digest', preview.digest, '--json']);
    assert.equal(secondRollback.status, 1);
    assert.equal(secondRollback.stderr.trim(), 'error: transaction digest-mismatch');

    const reapplyPreview = cli(['setup', 'preview', ...base, '--json']);
    const reapplyDigest = (JSON.parse(reapplyPreview.stdout) as PreviewPayload).digest;
    const reapplyRes = cli(['setup', 'apply', ...base, '--digest', reapplyDigest, '--json']);
    assert.equal(reapplyRes.status, 0, reapplyRes.stderr);
    assert.equal(existsSync(join(acpDir.path, 'acp-included-private.json')), true);
  } finally {
    fixtures.cleanup();
    acpDir.cleanup();
    workspace.cleanup();
  }
});

test('blocked groups fail closed in all-3 mode while --group selects a qualified group cleanly', () => {
  const fixtures = makeTempDir('agent-trails-acp-fix-');
  const acpDir = makeTempDir('agent-trails-acp-dir-');
  const workspace = makeTempDir('agent-trails-acp-ws-');
  try {
    const { flags } = writeFixtures(fixtures.path, PARTIAL_QUALIFIED);
    const canaries = [
      'canary-vendor-a',
      'canary-vendor-b',
      'canary-vendor-c',
      'private-blocked-1',
      'public-blocked-1',
      'included-ready-1',
      acpDir.path,
      workspace.path,
    ];
    const base = ['--acp-dir', acpDir.path, '--workspace', workspace.path, ...flags];

    const allThree = cli(['setup', 'preview', ...base, '--public-cleared', '--json']);
    assert.equal(allThree.status, 1);
    assert.equal(allThree.stderr.trim(), 'error: sandbox profile-blocked');
    assertNoLeaks(allThree.stdout + allThree.stderr, canaries);
    assert.equal(existsSync(join(acpDir.path, 'acp-included-private.json')), false);

    const blockedPrivate = cli(['setup', 'preview', ...base, '--group', 'free-private', '--json']);
    assert.equal(blockedPrivate.status, 1);
    assert.equal(blockedPrivate.stderr.trim(), 'error: sandbox profile-blocked');

    const blockedPublic = cli(['setup', 'preview', ...base, '--group', 'free-public', '--json']);
    assert.equal(blockedPublic.status, 1);
    assert.equal(blockedPublic.stderr.trim(), 'error: sandbox profile-blocked');

    const includedBase = [...base, '--group', 'included-private'];
    const previewRes = cli(['setup', 'preview', ...includedBase, '--json']);
    assert.equal(previewRes.status, 0, previewRes.stderr);
    assertNoLeaks(previewRes.stdout + previewRes.stderr, canaries);
    const preview = JSON.parse(previewRes.stdout) as PreviewPayload;
    assert.deepEqual(preview.totals, { groups: 1, choices: 1, providers: 1, defaults: 1, blocked: 0 });
    assert.deepEqual(preview.changes.map((c) => [c.group, c.action]), [['included-private', 'create']]);

    const applyRes = cli(['setup', 'apply', ...includedBase, '--digest', preview.digest, '--json']);
    assert.equal(applyRes.status, 0, applyRes.stderr);
    assert.deepEqual(JSON.parse(applyRes.stdout), { digest: preview.digest, verified: true });
    assert.equal(statSync(join(acpDir.path, 'acp-included-private.json')).mode & 0o777, 0o600);
    assert.equal(statSync(join(acpDir.path, '.agent-trails-acp-included-private.json')).mode & 0o777, 0o600);
    assert.equal(existsSync(join(acpDir.path, 'acp-free-private.json')), false);
    assert.equal(existsSync(join(acpDir.path, 'acp-free-public.json')), false);

    const crossGroupRollback = cli(['setup', 'rollback', '--acp-dir', acpDir.path, '--group', 'free-private', '--digest', preview.digest, '--json']);
    assert.equal(crossGroupRollback.status, 1);
    assert.equal(crossGroupRollback.stderr.trim(), 'error: transaction receipt-invalid');

    const allThreeRollback = cli(['setup', 'rollback', '--acp-dir', acpDir.path, '--digest', preview.digest, '--json']);
    assert.equal(allThreeRollback.status, 1);
    assert.equal(allThreeRollback.stderr.trim(), 'error: transaction unmanaged-target');

    const rollbackRes = cli(['setup', 'rollback', '--acp-dir', acpDir.path, '--group', 'included-private', '--digest', preview.digest, '--json']);
    assert.equal(rollbackRes.status, 0, rollbackRes.stderr);
    assert.deepEqual(JSON.parse(rollbackRes.stdout), { restored: true });
    assert.equal(existsSync(join(acpDir.path, 'acp-included-private.json')), false);
  } finally {
    fixtures.cleanup();
    acpDir.cleanup();
    workspace.cleanup();
  }
});

test('per-group receipts stay isolated and unmanaged pre-existing files are rejected', () => {
  const fixtures = makeTempDir('agent-trails-acp-fix-');
  const acpDir = makeTempDir('agent-trails-acp-dir-');
  const workspace = makeTempDir('agent-trails-acp-ws-');
  try {
    const { flags } = writeFixtures(fixtures.path, ALL_THREE);
    const base = ['--acp-dir', acpDir.path, '--workspace', workspace.path, ...flags];

    const incPreview = JSON.parse(cli(['setup', 'preview', ...base, '--group', 'included-private', '--json']).stdout) as PreviewPayload;
    const privPreview = JSON.parse(cli(['setup', 'preview', ...base, '--group', 'free-private', '--json']).stdout) as PreviewPayload;
    assert.equal(cli(['setup', 'apply', ...base, '--group', 'included-private', '--digest', incPreview.digest]).status, 0);
    assert.equal(cli(['setup', 'apply', ...base, '--group', 'free-private', '--digest', privPreview.digest]).status, 0);

    // All-3 mode rejects because existing files belong to per-group receipts.
    const allThreeConflict = cli(['setup', 'preview', ...base, '--public-cleared', '--json']);
    assert.equal(allThreeConflict.status, 1);
    assert.equal(allThreeConflict.stderr.trim(), 'error: transaction unmanaged-target');

    // Cross-group digest mismatch fails cleanly.
    const wrongDigest = cli(['setup', 'rollback', '--acp-dir', acpDir.path, '--group', 'free-private', '--digest', incPreview.digest]);
    assert.equal(wrongDigest.status, 1);
    assert.equal(wrongDigest.stderr.trim(), 'error: transaction digest-mismatch');

    // Each group rolls back independently.
    assert.equal(cli(['setup', 'rollback', '--acp-dir', acpDir.path, '--group', 'included-private', '--digest', incPreview.digest]).status, 0);
    assert.equal(existsSync(join(acpDir.path, 'acp-included-private.json')), false);
    assert.equal(existsSync(join(acpDir.path, 'acp-free-private.json')), true);
    assert.equal(cli(['setup', 'rollback', '--acp-dir', acpDir.path, '--group', 'free-private', '--digest', privPreview.digest]).status, 0);
    assert.equal(existsSync(join(acpDir.path, 'acp-free-private.json')), false);

    // Pre-existing unmanaged file after rollback conflicts with baseline receipt.
    writeFileSync(join(acpDir.path, 'acp-included-private.json'), '{}');
    const unmanaged = cli(['setup', 'preview', ...base, '--group', 'included-private', '--json']);
    assert.equal(unmanaged.status, 1);
    assert.equal(unmanaged.stderr.trim(), 'error: transaction concurrent-edit');

    // Fresh dir with pre-existing unmanaged file is rejected as unmanaged-target.
    const freshDir = makeTempDir('agent-trails-acp-fresh-');
    try {
      writeFileSync(join(freshDir.path, 'acp-included-private.json'), '{}');
      const freshUnmanaged = cli(['setup', 'preview', '--acp-dir', freshDir.path, '--workspace', workspace.path, ...flags, '--group', 'included-private', '--json']);
      assert.equal(freshUnmanaged.status, 1);
      assert.equal(freshUnmanaged.stderr.trim(), 'error: transaction unmanaged-target');
    } finally {
      freshDir.cleanup();
    }

    // Reverse isolation: all-3 applied rejects subsequent --group preview.
    const allDir = makeTempDir('agent-trails-acp-all-');
    try {
      const allBase = ['--acp-dir', allDir.path, '--workspace', workspace.path, ...flags, '--public-cleared'];
      const allPreview = JSON.parse(cli(['setup', 'preview', ...allBase, '--json']).stdout) as PreviewPayload;
      assert.equal(cli(['setup', 'apply', ...allBase, '--digest', allPreview.digest]).status, 0);
      const singleAfterAll = cli(['setup', 'preview', '--acp-dir', allDir.path, '--workspace', workspace.path, ...flags, '--group', 'included-private', '--json']);
      assert.equal(singleAfterAll.status, 1);
      assert.equal(singleAfterAll.stderr.trim(), 'error: transaction unmanaged-target');
    } finally {
      allDir.cleanup();
    }
  } finally {
    fixtures.cleanup();
    acpDir.cleanup();
    workspace.cleanup();
  }
});

test('strict target validation rejects symlinks, insecure modes, global dirs, overrides, and env vars', () => {
  const fixtures = makeTempDir('agent-trails-acp-fix-');
  const acpDir = makeTempDir('agent-trails-acp-dir-');
  const looseDir = makeTempDir('agent-trails-acp-loose-', 0o755);
  const workspace = makeTempDir('agent-trails-acp-ws-');
  const fakeHome = makeTempDir('agent-trails-acp-home-');
  try {
    const { flags } = writeFixtures(fixtures.path, ALL_THREE);
    const linkDir = join(fixtures.path, 'acp-link');
    symlinkSync(acpDir.path, linkDir, 'dir');
    const plainFile = join(fixtures.path, 'not-a-dir');
    writeFileSync(plainFile, 'x');

    for (const badDir of [linkDir, `${linkDir}/`, `${linkDir}///`, `${linkDir}/.`, `${linkDir}/./`, plainFile, join(fixtures.path, 'missing'), looseDir.path, '/', fakeHome.path]) {
      const res = cli(
        ['setup', 'preview', '--acp-dir', badDir, '--workspace', workspace.path, ...flags, '--group', 'included-private'],
        { HOME: fakeHome.path },
      );
      assert.equal(res.status, 1, badDir);
      assert.equal(res.stderr.trim(), 'error: sandbox invalid-acp-dir', badDir);
    }

    // Symlinked workspace (including trailing slash and dot) is rejected.
    const wsLink = join(fixtures.path, 'ws-link');
    symlinkSync(workspace.path, wsLink, 'dir');
    for (const badWs of [wsLink, `${wsLink}/`, `${wsLink}///`, `${wsLink}/.`, `${wsLink}/./`]) {
      const res = cli(['setup', 'preview', '--acp-dir', acpDir.path, '--workspace', badWs, ...flags, '--group', 'included-private']);
      assert.equal(res.status, 1, badWs);
      assert.equal(res.stderr.trim(), 'error: sandbox invalid-workspace', badWs);
    }

    const globalDirs = [
      join(fakeHome.path, '.config', 'opencode'),
      join(fakeHome.path, '.opencode'),
      join(fakeHome.path, 'Library', 'Application Support', 'opencode'),
      join(fakeHome.path, 'xdg', 'opencode'),
      join(fakeHome.path, '.windsurf'),
      join(fakeHome.path, '.devin'),
      join(fakeHome.path, 'Library', 'Application Support', 'Devin'),
      join(fakeHome.path, 'Library', 'Application Support', 'Windsurf'),
    ];
    for (const dir of globalDirs) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      chmodSync(dir, 0o700);
      const res = cli(
        ['setup', 'preview', '--acp-dir', dir, '--workspace', workspace.path, ...flags, '--group', 'included-private'],
        { HOME: fakeHome.path, XDG_CONFIG_HOME: join(fakeHome.path, 'xdg') },
      );
      assert.equal(res.status, 1, dir);
      assert.equal(res.stderr.trim(), 'error: sandbox global-settings-forbidden', dir);
    }

    // Child of global dir and global dir passed as --workspace are rejected.
    const globalChild = join(fakeHome.path, '.windsurf', 'acp');
    mkdirSync(globalChild, { recursive: true, mode: 0o700 });
    chmodSync(globalChild, 0o700);
    const childRes = cli(
      ['setup', 'preview', '--acp-dir', globalChild, '--workspace', workspace.path, ...flags, '--group', 'included-private'],
      { HOME: fakeHome.path },
    );
    assert.equal(childRes.status, 1);
    assert.equal(childRes.stderr.trim(), 'error: sandbox global-settings-forbidden');
    const wsGlobalRes = cli(
      ['setup', 'preview', '--acp-dir', acpDir.path, '--workspace', join(fakeHome.path, '.devin'), ...flags, '--group', 'included-private'],
      { HOME: fakeHome.path },
    );
    assert.equal(wsGlobalRes.status, 1);
    assert.equal(wsGlobalRes.stderr.trim(), 'error: sandbox global-settings-forbidden');

    // Override files and .opencode directory in acpDir and workspace are rejected on preview.
    const opencodeDir = join(acpDir.path, '.opencode');
    mkdirSync(opencodeDir, { mode: 0o700 });
    const dotOpencodeRes = cli(['setup', 'preview', '--acp-dir', acpDir.path, '--workspace', workspace.path, ...flags, '--group', 'included-private']);
    assert.equal(dotOpencodeRes.status, 1);
    assert.equal(dotOpencodeRes.stderr.trim(), 'error: sandbox override-conflict');
    rmSync(opencodeDir, { recursive: true, force: true });

    for (const target of [join(acpDir.path, 'opencode.json'), join(workspace.path, 'opencode.jsonc')]) {
      writeFileSync(target, '{}');
      const res = cli(['setup', 'preview', '--acp-dir', acpDir.path, '--workspace', workspace.path, ...flags, '--group', 'included-private']);
      assert.equal(res.status, 1, target);
      assert.equal(res.stderr.trim(), 'error: sandbox override-conflict', target);
      rmSync(target, { force: true });
    }

    // OPENCODE_CONFIG env override rejected on preview, ignored on rollback.
    const envBlocked = cli(
      ['setup', 'preview', '--acp-dir', acpDir.path, '--workspace', workspace.path, ...flags, '--group', 'included-private'],
      { OPENCODE_CONFIG: '/tmp/override.json' },
    );
    assert.equal(envBlocked.status, 1);
    assert.equal(envBlocked.stderr.trim(), 'error: sandbox override-conflict');

    // Apply cleanly, then introduce override file + env override and verify rollback still succeeds.
    const preview = JSON.parse(cli(['setup', 'preview', '--acp-dir', acpDir.path, '--workspace', workspace.path, ...flags, '--group', 'included-private', '--json']).stdout) as PreviewPayload;
    assert.equal(cli(['setup', 'apply', '--acp-dir', acpDir.path, '--workspace', workspace.path, ...flags, '--group', 'included-private', '--digest', preview.digest]).status, 0);
    writeFileSync(join(acpDir.path, 'opencode.json'), '{}');
    const rb = cli(
      ['setup', 'rollback', '--acp-dir', acpDir.path, '--group', 'included-private', '--digest', preview.digest, '--json'],
      { OPENCODE_CONFIG: '/tmp/override.json' },
    );
    assert.equal(rb.status, 0, rb.stderr);
    assert.deepEqual(JSON.parse(rb.stdout), { restored: true });
  } finally {
    fixtures.cleanup();
    acpDir.cleanup();
    looseDir.cleanup();
    workspace.cleanup();
    fakeHome.cleanup();
  }
});

test('digest binding, concurrent edits, mode tampering, and hardlink targets fail closed', () => {
  const fixtures = makeTempDir('agent-trails-acp-fix-');
  const acpDir = makeTempDir('agent-trails-acp-dir-');
  const workspaceA = makeTempDir('agent-trails-acp-wsa-');
  const workspaceB = makeTempDir('agent-trails-acp-wsb-');
  try {
    const { flags } = writeFixtures(fixtures.path, ALL_THREE);
    const baseA = ['--acp-dir', acpDir.path, '--workspace', workspaceA.path, ...flags, '--group', 'included-private'];
    const baseB = ['--acp-dir', acpDir.path, '--workspace', workspaceB.path, ...flags, '--group', 'included-private'];

    const preview = JSON.parse(cli(['setup', 'preview', ...baseA, '--json']).stdout) as PreviewPayload;
    const wrongDigest = `${preview.digest[0] === '0' ? '1' : '0'}${preview.digest.slice(1)}`;
    assert.equal(cli(['setup', 'apply', ...baseA, '--digest', wrongDigest]).stderr.trim(), 'error: transaction digest-mismatch');
    assert.equal(cli(['setup', 'apply', ...baseB, '--digest', preview.digest]).stderr.trim(), 'error: transaction digest-mismatch');
    assert.equal(cli(['setup', 'apply', ...baseA, '--full', '--digest', preview.digest]).stderr.trim(), 'error: transaction digest-mismatch');

    assert.equal(cli(['setup', 'apply', ...baseA, '--digest', preview.digest]).status, 0);

    // Concurrent chmod fails rollback.
    const target = join(acpDir.path, 'acp-included-private.json');
    chmodSync(target, 0o644);
    assert.equal(cli(['setup', 'rollback', '--acp-dir', acpDir.path, '--group', 'included-private', '--digest', preview.digest]).stderr.trim(), 'error: transaction concurrent-edit');
    chmodSync(target, 0o600);

    // Hardlink target fails preview.
    const altDir = makeTempDir('agent-trails-acp-alt-');
    try {
      const src = join(altDir.path, 'src');
      writeFileSync(src, '{}');
      linkSync(src, join(altDir.path, 'acp-included-private.json'));
      const hl = cli(['setup', 'preview', '--acp-dir', altDir.path, '--workspace', workspaceA.path, ...flags, '--group', 'included-private']);
      assert.equal(hl.status, 1);
      assert.equal(hl.stderr.trim(), 'error: transaction invalid-input');
    } finally {
      altDir.cleanup();
    }

    // Concurrent content edit fails rollback.
    writeFileSync(target, '{"tampered":true}\n');
    assert.equal(cli(['setup', 'rollback', '--acp-dir', acpDir.path, '--group', 'included-private', '--digest', preview.digest]).stderr.trim(), 'error: transaction concurrent-edit');
  } finally {
    fixtures.cleanup();
    acpDir.cleanup();
    workspaceA.cleanup();
    workspaceB.cleanup();
  }
});

test('CLI argument matrix rejects conflicting or invalid --acp-dir and --group flags', () => {
  const acpDir = makeTempDir('agent-trails-acp-dir-');
  const workspace = makeTempDir('agent-trails-acp-ws-');
  try {
    const conflicts: string[][] = [
      ['setup', 'preview', '--acp-dir', acpDir.path, '--workspace', workspace.path, '--demo'],
      ['setup', 'preview', '--acp-dir', acpDir.path, '--workspace', workspace.path, '--sandbox', acpDir.path],
      ['setup', 'preview', '--acp-dir', acpDir.path, '--workspace', workspace.path, '--desktop', 'included-private'],
      ['setup', 'preview', '--acp-dir', acpDir.path, '--workspace', workspace.path, '--team'],
      ['setup', 'preview', '--acp-dir', acpDir.path, '--workspace', workspace.path, '--roster', 'r.json'],
      ['setup', 'preview', '--acp-dir', acpDir.path, '--workspace', workspace.path, '--port', '49152'],
      ['setup', 'preview', '--acp-dir', acpDir.path, '--workspace', workspace.path, '--client', 'devin-acp'],
      ['setup', 'preview', '--group', 'included-private', '--demo'],
      ['setup', 'preview', '--acp-dir', acpDir.path, '--workspace', workspace.path, '--group', 'bad-group', '--catalog', 'a', '--inventory', 'b', '--prices', 'c'],
      ['setup', 'preview', '--acp-dir', acpDir.path, '--catalog', 'a', '--inventory', 'b', '--prices', 'c'],
      ['setup', 'rollback', '--acp-dir', acpDir.path, '--workspace', workspace.path, '--digest', '0'.repeat(64)],
      ['setup', 'preview', '--acp-dir', acpDir.path, '--workspace', workspace.path, '--digest', '0'.repeat(64)],
      ['setup', 'apply', '--acp-dir', acpDir.path, '--workspace', workspace.path, '--catalog', 'a', '--inventory', 'b', '--prices', 'c'],
      ['setup', 'rollback', '--acp-dir', acpDir.path, '--digest', 'not-a-digest'],
    ];
    for (const args of conflicts) {
      const res = cli(args);
      assert.equal(res.status, 2, args.join(' '));
    }
  } finally {
    acpDir.cleanup();
    workspace.cleanup();
  }
});

test('validateWorkspaceScope preserves non-NUL control-char workspace rollback compatibility while ACP scope rejects it', () => {
  const fixtures = makeTempDir('agent-trails-acp-fix-');
  const acpDir = makeTempDir('agent-trails-acp-dir-');
  const tabParent = makeTempDir('agent-trails-acp-tab-');
  const tabWs = join(tabParent.path, 'ws\tname');
  mkdirSync(tabWs, { mode: 0o700 });
  chmodSync(tabWs, 0o700);
  try {
    const { flags } = writeFixtures(fixtures.path, ALL_THREE);
    const acpRes = cli(['setup', 'preview', '--acp-dir', acpDir.path, '--workspace', tabWs, ...flags, '--group', 'included-private']);
    assert.equal(acpRes.status, 1);
    assert.equal(acpRes.stderr.trim(), 'error: sandbox invalid-workspace');

    const desktopPreview = cli(['setup', 'preview', '--desktop', 'included-private', '--workspace', tabWs, ...flags, '--json']);
    assert.equal(desktopPreview.status, 0, desktopPreview.stderr);
    const digest = (JSON.parse(desktopPreview.stdout) as { digest: string }).digest;
    const desktopApply = cli(['setup', 'apply', '--desktop', 'included-private', '--workspace', tabWs, ...flags, '--digest', digest, '--json']);
    assert.equal(desktopApply.status, 0, desktopApply.stderr);
    const desktopRollback = cli(['setup', 'rollback', '--desktop', 'included-private', '--workspace', tabWs, '--digest', digest, '--json']);
    assert.equal(desktopRollback.status, 0, desktopRollback.stderr);
    assert.deepEqual(JSON.parse(desktopRollback.stdout), { restored: true });
  } finally {
    fixtures.cleanup();
    acpDir.cleanup();
    tabParent.cleanup();
  }
});
