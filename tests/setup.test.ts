import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { parseAcp } from '../adapters/acp.ts';
import { InputError } from '../adapters/public.ts';
import { projectProfiles } from '../src/setup.ts';
import { CHECKS, type Group } from '../src/types.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const cliPath = join(root, 'src', 'cli.ts');
const NOW = Date.parse('2026-02-01T00:00:00Z');

function inventoryOf(entries: readonly (readonly [Group, string])[]) {
  const groups: Record<Group, string[]> = {
    'free-private': [],
    'free-public': [],
    'included-private': [],
  };
  for (const [group, id] of entries) groups[group].push(id);
  return { version: 1, groups };
}

function catalogOf(entries: readonly (readonly [Group, string])[]) {
  return {
    items: [],
    selectedPlanIds: [],
    listings: entries.map(([group, id]) => ({ group, id, access: 'unverified' })),
  };
}

function priceRow(group: Group, id: string) {
  return {
    group,
    id,
    source: 'https://example.com/pricing',
    classification: 'zero listed text rates',
    input: '0',
    output: 0,
    request: '0',
  };
}

function pricesOf(entries: readonly (readonly [Group, string])[]) {
  return {
    checkedAt: '2026-01-01T00:00:00Z',
    scope: 'setup test rates',
    rows: entries.map(([group, id]) => priceRow(group, id)),
  };
}

function result(passed: number, kind = 'coding-agent') {
  return {
    kind,
    passed,
    total: 10,
    source: 'https://example.com/result',
    checkedAt: '2026-01-02T00:00:00Z',
  };
}

function evidenceRow(
  group: Group,
  id: string,
  overrides: Record<string, unknown> = {},
) {
  return {
    group,
    id,
    version: `version-${id}`,
    effort: 'medium',
    source: 'https://example.com/evidence',
    checkedAt: '2026-01-03T00:00:00Z',
    expiresAt: '2099-03-01T00:00:00Z',
    checks: Object.fromEntries(CHECKS.map((check) => [check, true])),
    roles: {
      lead: result(8),
      coder: result(9, 'role'),
      reviewer: result(7, 'synthetic'),
    },
    ...overrides,
  };
}

function evidenceOf(entries: readonly (readonly [Group, string])[], customize?: (group: Group, id: string) => Record<string, unknown>) {
  return {
    version: 1,
    rows: entries.map(([group, id]) => evidenceRow(group, id, customize?.(group, id) ?? {})),
  };
}

function acpOf(entries: readonly (readonly [Group, string])[], order?: readonly (readonly [Group, string])[]) {
  const groups: Record<Group, unknown[]> = {
    'free-private': [],
    'free-public': [],
    'included-private': [],
  };
  for (const [group, id] of order ?? entries) {
    groups[group].push({
      id,
      name: `Vendor / ${id.split('/').at(-1) ?? id}`,
      efforts: ['low', 'medium', 'high'],
    });
  }
  return { version: 1, groups };
}

function inputsFor(
  entries: readonly (readonly [Group, string])[],
  options: {
    evidence?: unknown;
    acp?: unknown;
    inventoryEntries?: readonly (readonly [Group, string])[];
  } = {},
) {
  return {
    catalog: catalogOf(entries),
    inventory: inventoryOf(options.inventoryEntries ?? entries),
    prices: pricesOf(entries),
    evidence: options.evidence === null ? undefined : options.evidence ?? evidenceOf(entries),
    acp: options.acp === null ? undefined : options.acp ?? acpOf(entries),
  };
}

test('parseAcp accepts nested opaque IDs and rejects malformed, duplicate, unsupported, and control-character fields', () => {
  const entry = { id: 'vendor/nested/model:1', name: 'Vendor / Nested Model', efforts: ['low', 'high'] };
  const snapshot = parseAcp({
    version: 1,
    groups: { 'free-private': [entry], 'free-public': [], 'included-private': [] },
  });
  assert.equal(snapshot.groups['free-private'][0]?.id, 'vendor/nested/model:1');

  const invalid = [
    { version: 1, groups: { 'free-private': [], 'free-public': [], 'included-private': [] }, extra: true },
    { version: 2, groups: { 'free-private': [], 'free-public': [], 'included-private': [] } },
    { version: 1, groups: { 'free-private': [], 'free-public': [] } },
    { version: 1, groups: { 'free-private': [{ ...entry, extra: true }], 'free-public': [], 'included-private': [] } },
    { version: 1, groups: { 'free-private': [entry, entry], 'free-public': [], 'included-private': [] } },
    { version: 1, groups: { 'free-private': [{ ...entry, efforts: ['low', 'low'] }], 'free-public': [], 'included-private': [] } },
    { version: 1, groups: { 'free-private': [{ ...entry, name: 'bad\nname' }], 'free-public': [], 'included-private': [] } },
    { version: 1, groups: { 'free-private': [{ ...entry, id: 'bad\u0000id' }], 'free-public': [], 'included-private': [] } },
  ];
  for (const value of invalid) assert.throws(() => parseAcp(value), InputError);
});

test('projectProfiles iterates observed order, prefers lead labels, and selects coder rank one before lead rank one', () => {
  const entries = [
    ['free-private', 'vendor/alpha:1'],
    ['free-private', 'vendor/zeta:1'],
  ] as const;
  const evidence = evidenceOf(entries, (_group, id) => {
    if (id.endsWith('alpha:1')) {
      return {
        effort: 'medium',
        version: 'alpha-version',
        roles: { lead: result(10), coder: result(1, 'role') },
      };
    }
    return {
      effort: 'high',
      version: 'zeta-version',
      roles: { coder: result(10) },
    };
  });
  const acp = acpOf(entries, [
    ['free-private', 'vendor/zeta:1'],
    ['free-private', 'vendor/alpha:1'],
  ]);
  const profiles = projectProfiles(inputsFor(entries, { evidence, acp }), {}, NOW);
  const profile = profiles.find((row) => row.group === 'free-private');
  assert.deepEqual(profile?.choices.map((choice) => choice.id), ['vendor/zeta:1', 'vendor/alpha:1']);
  assert.equal(profile?.choices[0]?.label, '01 Coder: Vendor / zeta:1');
  assert.equal(profile?.choices[1]?.label, '01 Lead: Vendor / alpha:1');
  assert.equal(profile?.defaultId, 'vendor/zeta:1');
  assert.deepEqual(profile?.blockers, []);
});

test('projectProfiles without an observed snapshot uses inventory order and marks observation missing', () => {
  const entries = [
    ['free-private', 'vendor/zeta:1'],
    ['free-private', 'vendor/alpha:1'],
  ] as const;
  const profiles = projectProfiles(inputsFor(entries, { acp: null }), {}, NOW);
  const profile = profiles.find((row) => row.group === 'free-private');
  assert.deepEqual(profile?.choices.map((choice) => choice.id), ['vendor/zeta:1', 'vendor/alpha:1']);
  assert.ok(profile?.blockers.includes('observation.missing'));
  assert.equal(profile?.defaultId, null);
});

test('partial observation missing a qualified non-default entry declines the default', () => {
  const entries = [
    ['free-private', 'vendor/defaulted:1'],
    ['free-private', 'vendor/missing:1'],
  ] as const;
  const evidence = evidenceOf(entries, (_group, id) =>
    id.endsWith('missing:1') ? { effort: 'high' } : { effort: 'default' },
  );
  const acp = acpOf(entries, [['free-private', 'vendor/defaulted:1']]);
  const profiles = projectProfiles(inputsFor(entries, { evidence, acp }), {}, NOW);
  const profile = profiles.find((row) => row.group === 'free-private');
  assert.deepEqual(profile?.choices.map((choice) => choice.id), ['vendor/defaulted:1']);
  assert.ok(profile?.blockers.includes('observation.qualified-entry-missing'));
  assert.equal(profile?.defaultId, null);
});

test('unsupported efforts are excluded while the explicit default effort is allowed', () => {
  const entries = [
    ['free-private', 'vendor/unsupported:1'],
    ['free-private', 'vendor/defaulted:1'],
  ] as const;
  const evidence = evidenceOf(entries, (_group, id) =>
    id.endsWith('unsupported:1') ? { effort: 'ultra' } : { effort: 'default' },
  );
  const profiles = projectProfiles(inputsFor(entries, { evidence }), {}, NOW);
  const profile = profiles.find((row) => row.group === 'free-private');
  assert.deepEqual(profile?.choices.map((choice) => choice.id), ['vendor/defaulted:1']);
  assert.equal(profile?.choices[0]?.effort, 'default');
  assert.ok(profile?.blockers.includes('effort.unsupported'));
  assert.equal(profile?.defaultId, null);
});

test('ranked mode is the union of qualified picks and full mode includes every role-qualified row', () => {
  const entries = Array.from({ length: 6 }, (_, index) =>
    ['free-private', `vendor/model-${index}:1`] as const,
  );
  const ranked = projectProfiles(inputsFor(entries), {}, NOW);
  const full = projectProfiles(inputsFor(entries), { full: true }, NOW);
  assert.equal(ranked.find((row) => row.group === 'free-private')?.choices.length, 5);
  assert.equal(full.find((row) => row.group === 'free-private')?.choices.length, 6);
});

test('full mode preserves a ranked coder label when unranked lead evidence also qualifies', () => {
  const entries = Array.from({ length: 6 }, (_, index) =>
    ['free-private', `vendor/model-${index}`] as const,
  );
  const evidence = evidenceOf(entries, (_group, id) => {
    if (!id.endsWith('model-5')) return { roles: { lead: result(10) } };
    return { roles: { lead: result(1), coder: result(10) } };
  });
  const inputs = inputsFor(entries, { evidence });
  for (const options of [{}, { full: true }]) {
    const profiles = projectProfiles(inputs, options, NOW);
    const profile = profiles.find((row) => row.group === 'free-private');
    const choice = profile?.choices.find((row) => row.id === 'vendor/model-5');
    assert.equal(choice?.label, '01 Coder: Vendor / model-5');
    assert.equal(profile?.defaultId, 'vendor/model-5');
  }
});

test('free-public projection is blocked without per-run public clearance and enabled with it', () => {
  const entries = [['free-public', 'vendor/public:1']] as const;
  const blocked = projectProfiles(inputsFor(entries), {}, NOW);
  const blockedProfile = blocked.find((row) => row.group === 'free-public');
  assert.equal(blockedProfile?.choices.length, 0);
  assert.ok(blockedProfile?.blockers.includes('access.public-clearance-required'));
  assert.equal(blockedProfile?.defaultId, null);

  const cleared = projectProfiles(inputsFor(entries), { publicCleared: true }, NOW);
  const clearedProfile = cleared.find((row) => row.group === 'free-public');
  assert.equal(clearedProfile?.choices.length, 1);
  assert.equal(clearedProfile?.defaultId, 'vendor/public:1');
});

test('stale inventory and foreign observed entries are rejected exactly', () => {
  const entries = [['free-private', 'vendor/model:1']] as const;
  assert.throws(
    () => projectProfiles(
      inputsFor(entries, { inventoryEntries: [['free-private', 'vendor/other:1']] }),
      {},
      NOW,
    ),
    InputError,
  );

  const foreignAcp = acpOf(entries);
  (foreignAcp.groups['free-private'] as unknown[]).push({
    id: 'vendor/foreign:1',
    name: 'Vendor / Foreign',
    efforts: ['medium'],
  });
  assert.throws(
    () => projectProfiles(inputsFor(entries, { acp: foreignAcp }), {}, NOW),
    InputError,
  );
});

test('missing evidence yields no choices, no defaults, and qualified.none blockers', () => {
  const entries = [['free-private', 'vendor/model:1']] as const;
  const profiles = projectProfiles(inputsFor(entries, { evidence: null }), {}, NOW);
  const profile = profiles.find((row) => row.group === 'free-private');
  assert.deepEqual(profile?.choices, []);
  assert.equal(profile?.defaultId, null);
  assert.ok(profile?.blockers.includes('qualified.none'));
});

function runCli(args: readonly string[]) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd: root,
    encoding: 'utf8',
  });
}

test('CLI setup demo exposes only synthetic details in text and exact profile JSON', () => {
  const text = runCli(['setup', 'preview', '--demo']);
  assert.equal(text.status, 0, text.stderr);
  assert.equal(text.stderr, '');
  assert.match(text.stdout, /synthetic ACP setup preview/);
  assert.match(text.stdout, /example-vendor\/example-model/);
  assert.match(text.stdout, /Example Vendor \/ Example Model/);

  const json = runCli(['setup', 'preview', '--demo', '--json']);
  assert.equal(json.status, 0, json.stderr);
  const parsed = JSON.parse(json.stdout) as { group: Group; choices: { id: string }[]; defaultId: string | null }[];
  assert.equal(parsed.length, 3);
  assert.equal(parsed.find((profile) => profile.group === 'free-private')?.choices[0]?.id, 'example-vendor/example-model');
  assert.equal(parsed.find((profile) => profile.group === 'included-private')?.choices.length, 1);
  assert.equal(parsed.find((profile) => profile.group === 'included-private')?.defaultId, 'example-vendor/included-model:3.0');

  const cleared = runCli(['setup', 'preview', '--demo', '--public-cleared', '--json']);
  assert.equal(cleared.status, 0, cleared.stderr);
  const clearedParsed = JSON.parse(cleared.stdout) as typeof parsed;
  assert.equal(clearedParsed.find((profile) => profile.group === 'free-public')?.choices.length, 1);
  assert.equal(clearedParsed.find((profile) => profile.group === 'free-public')?.defaultId, 'example-vendor/public/model:2.0');
});

test('CLI setup real text and JSON stay aggregate without identifiers or paths', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-trails-setup-'));
  const secretId = 'secret-vendor/secret-model';
  try {
    const entries = [['free-private', secretId]] as const;
    const paths = {
      catalog: join(dir, 'catalog.json'),
      inventory: join(dir, 'inventory.json'),
      prices: join(dir, 'prices.json'),
      evidence: join(dir, 'evidence.json'),
      acp: join(dir, 'acp.json'),
    };
    writeFileSync(paths.catalog, JSON.stringify(catalogOf(entries)));
    writeFileSync(paths.inventory, JSON.stringify(inventoryOf(entries)));
    writeFileSync(paths.prices, JSON.stringify(pricesOf(entries)));
    writeFileSync(paths.evidence, JSON.stringify(evidenceOf(entries)));
    writeFileSync(paths.acp, JSON.stringify(acpOf(entries)));
    const args = [
      'setup', 'preview',
      '--catalog', paths.catalog,
      '--inventory', paths.inventory,
      '--prices', paths.prices,
      '--evidence', paths.evidence,
      '--acp', paths.acp,
    ];
    for (const output of [runCli(args), runCli([...args, '--json'])]) {
      assert.equal(output.status, 0, output.stderr);
      assert.equal(output.stdout.includes(secretId), false);
      assert.equal(output.stdout.includes(dir), false);
      assert.match(output.stdout, /aggregate/);
    }
    const parsed = JSON.parse(runCli([...args, '--json']).stdout) as { totals: { choices: number; defaults: number } };
    assert.equal(parsed.totals.choices, 1);
    assert.equal(parsed.totals.defaults, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI setup rejects repeated, mixed, and unknown flags without partial output or path leaks', () => {
  const secretPath = join(tmpdir(), 'secret-setup-input.json');
  for (const args of [
    ['setup'],
    ['setup', 'preview', '--bogus'],
    ['setup', 'preview', '--demo', '--demo'],
    ['setup', 'preview', '--full', '--full'],
    ['setup', 'preview', '--demo', '--catalog', secretPath],
    ['setup', 'preview', '--catalog', secretPath],
    ['setup', 'preview', '--help', '--demo'],
  ]) {
    const output = runCli(args);
    assert.equal(output.status, 2, args.join(' '));
    assert.equal(output.stdout, '');
    assert.match(output.stderr, /invalid arguments/);
    assert.equal(output.stderr.includes(secretPath), false);
  }
});

test('CLI setup invalid input errors are redacted and produce no partial output', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-trails-bad-setup-'));
  const canary = 'secret-setup-canary';
  try {
    writeFileSync(join(dir, 'catalog.json'), JSON.stringify(catalogOf([['free-private', 'vendor/model:1']])));
    writeFileSync(join(dir, 'inventory.json'), JSON.stringify(inventoryOf([['free-private', 'vendor/model:1']])));
    writeFileSync(join(dir, 'prices.json'), JSON.stringify({ scope: canary, rows: [{ bad: true }] }));
    const output = runCli([
      'setup', 'preview',
      '--catalog', join(dir, 'catalog.json'),
      '--inventory', join(dir, 'inventory.json'),
      '--prices', join(dir, 'prices.json'),
      '--json',
    ]);
    assert.equal(output.status, 1);
    assert.equal(output.stdout, '');
    assert.match(output.stderr, /invalid input/);
    assert.equal(output.stderr.includes(dir), false);
    assert.equal(output.stderr.includes(canary), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
