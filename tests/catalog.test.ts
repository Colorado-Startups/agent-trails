import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  InputError,
  parseInventory,
  parseMine,
  parsePerks,
  parsePerkules,
  parsePylonPlans,
} from '../adapters/public.ts';
import { assembleCatalog } from '../src/catalog.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const cliPath = join(root, 'src', 'cli.ts');

function planRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'plan-one',
    name: 'Plan One',
    provider: 'Provider One',
    source: 'https://example.com/plan-one',
    checked: '2026-01-01',
    overage: 'stops',
    trains_on_data: false,
    ...overrides,
  };
}

function bundledPerk(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'perk-one',
    program: 'Perk One',
    provider: 'Perk Provider',
    source: 'https://example.com/perk-one',
    checked: '2026-01-02',
    traps: { overage: 'bills', trains_on_data: true },
    ...overrides,
  };
}

function communityPerk(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'community-perk-one',
    program: 'Community Perk One',
    provider: 'Community Provider',
    sourceUrl: 'https://example.com/community-perk-one',
    checkedAt: '2026-01-03T04:05:06Z',
    traps: { overage: 'stops', trainsOnData: false },
    ...overrides,
  };
}

test('projects the bundled perks format exactly', () => {
  assert.deepEqual(parsePerks([bundledPerk()]), [
    {
      kind: 'perk',
      id: 'perk-one',
      name: 'Perk One',
      provider: 'Perk Provider',
      source: 'https://example.com/perk-one',
      checked: '2026-01-02',
      overage: 'bills',
      trainsOnData: true,
    },
  ]);
});

test('projects the public Perkules response format exactly', () => {
  assert.deepEqual(parsePerkules({ community: 'Community', topic: 'Topic', perks: [communityPerk()] }), [
    {
      kind: 'hub',
      id: 'community-perk-one',
      name: 'Community Perk One',
      provider: 'Community Provider',
      source: 'https://example.com/community-perk-one',
      checked: '2026-01-03T04:05:06Z',
      overage: 'stops',
      trainsOnData: false,
    },
  ]);
});

test('an empty Perkules hub response cannot erase bundled perk rows', () => {
  const catalog = assembleCatalog({
    perks: [bundledPerk()],
    perkules: { community: 'Community', topic: 'Topic', perks: [] },
  });
  assert.equal(catalog.items.length, 1);
  assert.equal(catalog.items[0]?.id, 'perk-one');
});

test('allowlist projection redacts unrelated and member fields', () => {
  const canary = 'private-canary-value';
  const [projected] = parsePerks([
    bundledPerk({
      redemptionCode: canary,
      redemption_code: canary,
      membership: canary,
      private_notes: canary,
    }),
  ]);
  assert.deepEqual(Object.keys(projected ?? {}), [
    'kind',
    'id',
    'name',
    'provider',
    'source',
    'checked',
    'overage',
    'trainsOnData',
  ]);
  assert.equal(JSON.stringify(projected).includes(canary), false);
});

test('preserves false and maps unknown trap values without inference', () => {
  const [preserved] = parsePerks([
    bundledPerk({ traps: { overage: 'varies', trains_on_data: false } }),
  ]);
  assert.equal(preserved?.overage, 'unknown');
  assert.equal(preserved?.trainsOnData, false);

  const [missing] = parsePylonPlans({ version: 1, rows: [planRow({ overage: undefined, trains_on_data: undefined })] });
  assert.equal(missing?.overage, 'unknown');
  assert.equal(missing?.trainsOnData, null);
});

test('rejects non-calendar dates', () => {
  assert.throws(
    () => parsePylonPlans({ version: 1, rows: [planRow({ checked: '2026-02-30' })] }),
    InputError,
  );
  assert.throws(
    () => parsePerkules({ community: 'Community', topic: 'Topic', perks: [communityPerk({ checkedAt: '2026-01-03T25:00:00Z' })] }),
    InputError,
  );
});

test('rejects schema, source, and control-character violations', () => {
  assert.throws(() => parsePylonPlans({ version: 2, rows: [planRow()] }), InputError);
  assert.throws(() => parsePylonPlans({ version: 1, rows: [planRow({ source: 'http://example.com' })] }), InputError);
  assert.throws(
    () => parsePylonPlans({ version: 1, rows: [planRow({ source: 'https://user:secret@example.com/plan' })] }),
    InputError,
  );
  assert.throws(() => parsePylonPlans({ version: 1, rows: [planRow({ name: 'bad\u0000name' })] }), InputError);
  assert.throws(() => parsePylonPlans({ version: 1, rows: [planRow({ provider: '' })] }), InputError);
});

test('rejects duplicate kind and id within one source but allows the same id across sources', () => {
  assert.throws(
    () => parsePerks([bundledPerk(), bundledPerk({ program: 'Duplicate' })]),
    InputError,
  );
  const catalog = assembleCatalog({
    perks: [bundledPerk({ id: 'shared-id' })],
    perkules: { community: 'Community', topic: 'Topic', perks: [communityPerk({ id: 'shared-id' })] },
  });
  const shared = catalog.items.filter((item) => item.id === 'shared-id');
  assert.equal(shared.length, 2);
  assert.deepEqual(shared.map((item) => item.kind), ['perk', 'hub']);
});

test('selects only have true plus status use and unions manual IDs sorted without entitlement mapping', () => {
  const mine = {
    version: 1,
    plans: [
      { id: 'z-plan', have: true, status: 'use' },
      { id: 'held-out', have: true, status: 'hold' },
      { id: 'not-held', have: false, status: 'use' },
      { id: 'z-plan', have: true, status: 'use' },
    ],
  };
  assert.deepEqual(parseMine(mine), ['z-plan', 'z-plan']);
  const catalog = assembleCatalog({ mine, manualPlanIds: ['unmapped-manual', 'a-plan', 'z-plan'] });
  assert.deepEqual(catalog.selectedPlanIds, ['a-plan', 'unmapped-manual', 'z-plan']);
});

test('preserves valid inventory IDs exactly, including opaque text after the first slash', () => {
  const ids = ['Vendor/Name/Part:Version', 'demo/alpha', 'demo/org/beta:1:fast'];
  const listings = parseInventory({
    version: 1,
    groups: { 'free-private': ids },
  });
  assert.deepEqual(
    listings,
    ids.map((id) => ({ group: 'free-private', id, access: 'unverified' })),
  );
});

test('rejects duplicate IDs within one inventory group and unknown or malformed groups', () => {
  assert.throws(
    () => parseInventory({ version: 1, groups: { 'free-private': ['vendor/name:1', 'vendor/name:1'] } }),
    InputError,
  );
  assert.throws(
    () => parseInventory({ version: 1, groups: { unknown: ['vendor/name:1'] } }),
    InputError,
  );
  for (const id of ['/name:1', 'vendor/', 'vendor', 'vendor//name', 'vendor/name/', 'vendor/bad name', 'vendor/\u009bname']) {
    assert.throws(() => parseInventory({ version: 1, groups: { 'free-private': [id] } }), InputError);
  }
});

test('the same inventory ID in another group remains distinct', () => {
  const listings = parseInventory({
    version: 1,
    groups: {
      'free-private': ['vendor/name:1'],
      'free-public': ['vendor/name:1'],
    },
  });
  assert.equal(listings.length, 2);
  assert.deepEqual(
    listings.map((listing) => listing.group),
    ['free-private', 'free-public'],
  );
});

test('never infers inventory access', () => {
  const listings = parseInventory({
    version: 1,
    groups: { 'included-private': ['vendor/name:1'] },
  });
  assert.equal(listings[0]?.access, 'unverified');
});

function runCli(args: readonly string[]) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd: root,
    encoding: 'utf8',
  });
}

test('CLI rejects invalid flags and input flags mixed with demo', () => {
  for (const args of [['--bogus'], ['--demo', '--perks', 'secret-input-path']]) {
    const result = runCli(args);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /invalid arguments/);
    assert.equal(result.stderr.includes('secret-input-path'), false);
  }
});

test('CLI rejects a tampered pinned export without leaking paths', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-trails-test-'));
  try {
    const pylon = join(dir, 'pylon');
    mkdirSync(pylon);
    writeFileSync(join(pylon, 'plans.json'), JSON.stringify({ version: 1, rows: [planRow()] }));
    writeFileSync(join(pylon, 'logins.json'), JSON.stringify({ version: 1, rows: [] }));
    writeFileSync(join(dir, 'perks.json'), JSON.stringify([bundledPerk()]));
    const result = runCli(['--pylon', pylon, '--perks', join(dir, 'perks.json'), '--json']);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /integrity check failed/);
    assert.equal(result.stderr.includes(dir), false);
    assert.equal(result.stderr.includes(pylon), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('demo JSON runs end to end with all sources and all three inventory groups', () => {
  const result = runCli(['--demo', '--json']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  const catalog = JSON.parse(result.stdout) as {
    items: { kind: string; id: string }[];
    selectedPlanIds: string[];
    listings: { group: string; access: string }[];
  };
  assert.deepEqual(Object.keys(catalog), ['items', 'selectedPlanIds', 'listings']);
  assert.equal(catalog.items.length, 4);
  assert.deepEqual(
    catalog.items.map((item) => item.id),
    ['example-plan', 'example-guide', 'example-perk', 'example-community-perk'],
  );
  assert.deepEqual(
    catalog.items.map((item) => item.kind),
    ['plan', 'guide', 'perk', 'hub'],
  );
  assert.deepEqual(catalog.selectedPlanIds, ['example-plan']);
  assert.equal(catalog.listings.length, 3);
  assert.deepEqual(
    catalog.listings.map((listing) => listing.group),
    ['free-private', 'free-public', 'included-private'],
  );
  assert.equal(catalog.listings.every((listing) => listing.access === 'unverified'), true);
});

test('demo text output is explicit about unverified access and no routing', () => {
  const result = runCli(['--demo']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /access unverified/);
  assert.match(result.stdout, /no routing or activation/);
  assert.match(result.stdout, /not entitlement/);
});
