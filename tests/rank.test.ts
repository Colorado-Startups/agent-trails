import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { InputError } from '../adapters/public.ts';
import { key, parseRanking, rankingDateMs, rankingDateNs } from '../adapters/ranking.ts';
import { rank } from '../src/rank.ts';
import { CHECKS, type Check, type Group, type Role, type Status } from '../src/types.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const cliPath = join(root, 'src', 'cli.ts');
const NOW = Date.parse('2026-02-01T00:00:00Z');

function catalogOf(entries: readonly (readonly [Group, string])[]) {
  return {
    items: [],
    selectedPlanIds: [],
    listings: entries.map(([group, id]) => ({ group, id, access: 'unverified' })),
  };
}

function priceRow(group: Group, id: string, overrides: Record<string, unknown> = {}) {
  return {
    group,
    id,
    source: 'https://example.com/pricing',
    classification: 'zero listed text rates',
    input: '0',
    output: 0,
    request: '0.0',
    ...overrides,
  };
}

function pricesOf(rows: readonly Record<string, unknown>[], checkedAt = '2026-01-01T00:00:00Z') {
  return { checkedAt, scope: 'test text rates', rows };
}

function result(overrides: Record<string, unknown> = {}) {
  return {
    kind: 'coding-agent',
    passed: 8,
    total: 10,
    source: 'https://example.com/result',
    checkedAt: '2026-01-02T00:00:00Z',
    ...overrides,
  };
}

function allChecks(value = true) {
  return Object.fromEntries(CHECKS.map((check) => [check, value]));
}

function evidenceRow(group: Group, id: string, overrides: Record<string, unknown> = {}) {
  return {
    group,
    id,
    version: 'model-version-1',
    effort: 'medium',
    source: 'https://example.com/evidence',
    checkedAt: '2026-01-03T00:00:00Z',
    expiresAt: '2026-03-01T00:00:00Z',
    checks: allChecks(),
    roles: {
      lead: result(),
      coder: result({ kind: 'role' }),
      reviewer: result({ kind: 'synthetic' }),
    },
    ...overrides,
  };
}

function evidenceOf(rows: readonly Record<string, unknown>[]) {
  return { version: 1, rows };
}

function parseFixture(
  entries: readonly (readonly [Group, string])[],
  priceRows: readonly Record<string, unknown>[],
  evidenceRows: readonly Record<string, unknown>[],
  priceCheckedAt?: string,
) {
  return parseRanking(catalogOf(entries), pricesOf(priceRows, priceCheckedAt), evidenceOf(evidenceRows));
}

function qualifiedFixture(entries: readonly (readonly [Group, string])[]) {
  return parseFixture(
    entries,
    entries.map(([group, id]) => priceRow(group, id)),
    entries.map(([group, id]) => evidenceRow(group, id)),
  );
}

test('key and joins are exact and opaque across groups with different evidence', () => {
  assert.equal(key({ group: 'free-private', id: 'Vendor/A:1' }), 'free-private\u0000Vendor/A:1');
  const entries: (readonly [Group, string])[] = [
    ['free-private', 'Vendor/A:1'],
    ['free-public', 'Vendor/A:1'],
  ];
  const data = parseFixture(
    entries,
    [priceRow('free-private', 'Vendor/A:1')],
    [evidenceRow('free-private', 'Vendor/A:1', { version: 'private-version' })],
  );
  const output = rank(data, { publicCleared: true }, NOW);
  const privateRow = output.rows.find((row) => row.group === 'free-private');
  const publicRow = output.rows.find((row) => row.group === 'free-public');
  assert.equal(privateRow?.price?.kind, 'zero');
  assert.equal(privateRow?.version, 'private-version');
  assert.equal(publicRow?.price, null);
  assert.equal(publicRow?.version, undefined);
});

test('rejects duplicate and orphan keys in price and evidence sidecars', () => {
  const entries: (readonly [Group, string])[] = [['free-private', 'vendor/model:1']];
  assert.throws(
    () => parseFixture(entries, [priceRow('free-private', 'vendor/model:1'), priceRow('free-private', 'vendor/model:1')], []),
    InputError,
  );
  assert.throws(
    () => parseFixture(entries, [priceRow('free-public', 'vendor/model:1')], []),
    InputError,
  );
  assert.throws(
    () => parseFixture(entries, [], [evidenceRow('free-private', 'vendor/model:1'), evidenceRow('free-private', 'vendor/model:1')]),
    InputError,
  );
  assert.throws(
    () => parseFixture(entries, [], [evidenceRow('included-private', 'vendor/model:1')]),
    InputError,
  );
});

test('accepts numeric and string zeros plus calendar and fractional-second dates', () => {
  const data = parseRanking(
    catalogOf([['free-private', 'vendor/model:1']]),
    pricesOf([priceRow('free-private', 'vendor/model:1', { input: 0, output: '0.000', request: 0 })], '2026-01-01T00:00:00.123456+05:30'),
    evidenceOf([evidenceRow('free-private', 'vendor/model:1', { checkedAt: '2026-01-03', expiresAt: '2026-03-01' })]),
  );
  assert.equal(data.prices.get('free-private\u0000vendor/model:1')?.kind, 'zero');
});

test('classifies positive, uncertain, incomplete, and conflicting prices without treating unknown as zero', () => {
  const entries: (readonly [Group, string])[] = [
    ['free-private', 'vendor/positive'],
    ['free-private', 'vendor/uncertain'],
    ['free-private', 'vendor/incomplete'],
    ['free-private', 'vendor/conflict'],
    ['free-private', 'vendor/missing-rates'],
  ];
  const data = parseFixture(entries, [
    priceRow('free-private', 'vendor/positive', { classification: 'nonzero list price', input: '0.0001' }),
    priceRow('free-private', 'vendor/uncertain', { classification: 'uncertain', input: null }),
    priceRow('free-private', 'vendor/incomplete', { request: null }),
    priceRow('free-private', 'vendor/conflict', { classification: 'nonzero list price' }),
    priceRow('free-private', 'vendor/missing-rates', { classification: 'uncertain', input: undefined, output: undefined, request: undefined }),
  ], []);
  assert.equal(data.prices.get('free-private\u0000vendor/positive')?.kind, 'nonzero');
  assert.equal(data.prices.get('free-private\u0000vendor/uncertain')?.kind, 'uncertain');
  assert.equal(data.prices.get('free-private\u0000vendor/incomplete')?.kind, 'incomplete');
  assert.equal(data.prices.get('free-private\u0000vendor/conflict')?.kind, 'conflict');
  assert.equal(data.prices.get('free-private\u0000vendor/missing-rates')?.kind, 'uncertain');
});

test('accepts the three literal classification labels in one offset snapshot and detects claimed-zero conflict', () => {
  const entries: (readonly [Group, string])[] = [
    ['free-private', 'vendor/zero-null-request'],
    ['free-private', 'vendor/nonzero'],
    ['free-private', 'vendor/uncertain'],
    ['free-private', 'vendor/conflict'],
  ];
  const data = parseFixture(entries, [
    priceRow('free-private', 'vendor/zero-null-request', {
      classification: 'zero listed text rates',
      input: 0,
      output: '0.0',
      request: null,
    }),
    priceRow('free-private', 'vendor/nonzero', {
      classification: 'nonzero list price',
      input: 0,
      output: '0.0001',
      request: 0,
    }),
    priceRow('free-private', 'vendor/uncertain', {
      classification: 'uncertain',
      input: null,
      output: 0,
      request: '0',
    }),
    priceRow('free-private', 'vendor/conflict', {
      classification: 'zero listed text rates',
      input: '0',
      output: 0,
      request: 1,
    }),
  ], [], '2026-01-01T12:34:56.123456+05:30');
  assert.equal(data.prices.get('free-private\u0000vendor/zero-null-request')?.kind, 'incomplete');
  assert.equal(data.prices.get('free-private\u0000vendor/nonzero')?.kind, 'nonzero');
  assert.equal(data.prices.get('free-private\u0000vendor/uncertain')?.kind, 'uncertain');
  assert.equal(data.prices.get('free-private\u0000vendor/conflict')?.kind, 'conflict');
});

test('rejects duplicate catalog listings for the same group and exact ID', () => {
  assert.throws(
    () => parseRanking(
      catalogOf([
        ['free-private', 'vendor/model:1'],
        ['free-private', 'vendor/model:1'],
      ]),
      pricesOf([]),
      evidenceOf([]),
    ),
    InputError,
  );
});

test('preserves nested mixed-case IDs exactly with evidence version and effort', () => {
  const id = 'Vendor/Nested/Model:AbC';
  const data = parseFixture(
    [['free-private', id]],
    [priceRow('free-private', id)],
    [evidenceRow('free-private', id, { version: 'Version-Mixed/2026.01', effort: 'XHigh' })],
  );
  const row = rank(data, { role: 'lead' }, NOW).rows[0];
  assert.equal(row?.id, id);
  assert.equal(row?.version, 'Version-Mixed/2026.01');
  assert.equal(row?.effort, 'XHigh');
  assert.equal(row?.roles.lead?.status, 'qualified');
});

test('parses string zero lexically even beyond numeric precision', () => {
  const tiny = `0.${'0'.repeat(400)}1`;
  const data = parseFixture(
    [['free-private', 'vendor/model:1']],
    [priceRow('free-private', 'vendor/model:1', { classification: 'nonzero list price', input: tiny })],
    [],
  );
  assert.equal(data.prices.get('free-private\u0000vendor/model:1')?.kind, 'nonzero');
});

test('rejects malformed, negative, signed, exponent, and nonfinite rates', () => {
  for (const rate of [-0.1, Number.NaN, Number.POSITIVE_INFINITY, '-0', '+0', '1e-4', 'abc', '', '1.']) {
    assert.throws(
      () => parseFixture(
        [['free-private', 'vendor/model:1']],
        [priceRow('free-private', 'vendor/model:1', { input: rate })],
        [],
      ),
      InputError,
    );
  }
});

test('rejects malformed price shape, unsafe URLs, bad dates, and unknown classifications', () => {
  const entries: (readonly [Group, string])[] = [['free-private', 'vendor/model:1']];
  for (const override of [
    { source: 'http://example.com/pricing' },
    { source: 'https://example.com/pricing?x=1' },
    { source: 'https://example.com/pricing#fragment' },
    { source: 'https://example.com/pricing?' },
    { source: 'https://example.com/pricing#' },
    { source: 'https://user@example.com/pricing' },
    { classification: 'free' },
    { classification: 'zero' },
    { input: true },
  ]) {
    assert.throws(() => parseFixture(entries, [priceRow('free-private', 'vendor/model:1', override)], []), InputError);
  }
  assert.throws(() => parseFixture(entries, [priceRow('free-private', 'vendor/model:1')], [], '2026-02-30'), InputError);
  assert.throws(() => parseFixture(entries, [priceRow('free-private', 'vendor/model:1')], [], '2026-01-01T00:00:00'), InputError);
});

test('missing evidence emits every machine-readable missing reason and no picks', () => {
  const data = parseFixture(
    [['free-private', 'vendor/model:1']],
    [priceRow('free-private', 'vendor/model:1')],
    [],
  );
  const output = rank(data, { role: 'lead' }, NOW);
  const assessment = output.rows[0]?.roles.lead;
  assert.equal(assessment?.status, 'research');
  assert.deepEqual(assessment?.reasons, [
    'evidence.missing',
    ...CHECKS.map((check) => `check.${check}.missing`),
    'evidence.source.missing',
    'evidence.checked-at.missing',
    'evidence.expires-at.missing',
    'evidence.version.missing',
    'evidence.effort.missing',
    'role.lead.result.missing',
  ]);
  assert.equal(output.picks.length, 0);
});

for (const check of CHECKS) {
  test(`false ${check} check blocks every role`, () => {
    const checks = { ...allChecks(), [check]: false };
    const data = parseFixture(
      [['free-private', 'vendor/model:1']],
      [priceRow('free-private', 'vendor/model:1')],
      [evidenceRow('free-private', 'vendor/model:1', { checks })],
    );
    const output = rank(data, {}, NOW);
    for (const role of ['lead', 'coder', 'reviewer'] as const) {
      assert.equal(output.rows[0]?.roles[role]?.status, 'blocked');
      assert.deepEqual(output.rows[0]?.roles[role]?.reasons, [`check.${check}.false`]);
    }
    assert.equal(output.picks.length, 0);
  });

  test(`missing ${check} check is a research gap`, () => {
    const checks: Partial<Record<Check, boolean>> = allChecks();
    delete checks[check];
    const data = parseFixture(
      [['free-private', 'vendor/model:1']],
      [priceRow('free-private', 'vendor/model:1')],
      [evidenceRow('free-private', 'vendor/model:1', { checks })],
    );
    const output = rank(data, { role: 'lead' }, NOW);
    assert.equal(output.rows[0]?.roles.lead?.status, 'research');
    assert.deepEqual(output.rows[0]?.roles.lead?.reasons, [`check.${check}.missing`]);
  });
}

test('expired, future, missing, and stale dates follow blocker and gap policy', () => {
  const id = 'vendor/model:1';
  const entry: readonly [Group, string] = ['free-private', id];
  const make = (evidenceOverride: Record<string, unknown>, priceCheckedAt = '2026-01-01T00:00:00Z') =>
    rank(parseFixture([entry], [priceRow('free-private', id)], [evidenceRow('free-private', id, evidenceOverride)], priceCheckedAt), { role: 'lead' }, NOW).rows[0]?.roles.lead;

  assert.equal(make({ expiresAt: undefined })?.status, 'research');
  assert.ok(make({ expiresAt: undefined })?.reasons.includes('evidence.expires-at.missing'));
  assert.equal(make({ expiresAt: '2026-02-01T00:00:00Z' })?.status, 'blocked');
  assert.ok(make({ expiresAt: '2026-02-01T00:00:00Z' })?.reasons.includes('evidence.expired'));
  assert.equal(make({ checkedAt: undefined })?.status, 'research');
  assert.ok(make({ checkedAt: undefined })?.reasons.includes('evidence.checked-at.missing'));
  assert.equal(make({ checkedAt: '2026-02-02T00:00:00Z' })?.status, 'blocked');
  assert.ok(make({ checkedAt: '2026-02-02T00:00:00Z' })?.reasons.includes('evidence.checked-at-future'));
  assert.equal(make({}, '2026-02-02T00:00:00Z')?.status, 'blocked');
  assert.ok(make({}, '2026-02-02T00:00:00Z')?.reasons.includes('price.checked-at-future'));

  const stalePrice = make({ checkedAt: '2025-12-31T00:00:00Z' }, '2026-01-01T00:00:00Z');
  assert.equal(stalePrice?.status, 'research');
  assert.ok(stalePrice?.reasons.includes('evidence.stale-before-price'));

  const futureResult = make({ roles: { lead: result({ checkedAt: '2026-02-02T00:00:00Z' }) } });
  assert.equal(futureResult?.status, 'blocked');
  assert.ok(futureResult?.reasons.includes('role.lead.result-future'));

  const staleResult = make({
    checkedAt: '2026-01-02T00:00:00Z',
    roles: { lead: result({ checkedAt: '2026-01-03T00:00:00Z' }) },
  });
  assert.equal(staleResult?.status, 'research');
  assert.ok(staleResult?.reasons.includes('evidence.stale-before-result'));
});

test('missing metadata, missing role result, zero passes, incomplete price, and blocking price kinds', () => {
  const id = 'vendor/model:1';
  const entry: readonly [Group, string] = ['free-private', id];
  const outputFor = (evidenceOverride: Record<string, unknown>, priceOverride: Record<string, unknown> = {}) =>
    rank(
      parseFixture([entry], [priceRow('free-private', id, priceOverride)], [evidenceRow('free-private', id, evidenceOverride)]),
      { role: 'lead' },
      NOW,
    ).rows[0]?.roles.lead;

  for (const [field, reason] of [
    ['version', 'evidence.version.missing'],
    ['effort', 'evidence.effort.missing'],
    ['source', 'evidence.source.missing'],
  ] as const) {
    const assessment = outputFor({ [field]: undefined });
    assert.equal(assessment?.status, 'research');
    assert.deepEqual(assessment?.reasons, [reason]);
  }

  const missingRole = outputFor({ roles: {} });
  assert.equal(missingRole?.status, 'research');
  assert.deepEqual(missingRole?.reasons, ['role.lead.result.missing']);
  assert.equal(missingRole?.confidence, 'none');

  const zeroPasses = outputFor({ roles: { lead: result({ passed: 0 }) } });
  assert.equal(zeroPasses?.status, 'blocked');
  assert.deepEqual(zeroPasses?.reasons, ['role.lead.zero-passes']);

  assert.equal(outputFor({}, { classification: 'nonzero list price', input: 1 })?.status, 'blocked');
  assert.equal(outputFor({}, { classification: 'uncertain', input: null })?.status, 'blocked');
  assert.equal(outputFor({}, { classification: 'nonzero list price' })?.status, 'blocked');
  const incomplete = outputFor({}, { request: null });
  assert.equal(incomplete?.status, 'research');
  assert.deepEqual(incomplete?.reasons, ['price.request-rate-incomplete']);
});

test('auto, openrouter/free, kilo-auto, and latest aliases are blocked without evidence transfer', () => {
  for (const id of [
    'vendor/auto',
    'vendor/model:auto',
    'auto-router/model',
    'vendor/kilo-auto',
    'openrouter/free',
    'openrouter/openrouter/free',
    'gateway/openrouter/free',
    'openrouter/openrouter/free:nitro',
    'vendor/free-router',
    'free-router/model',
    'vendor/free_router',
    'vendor/latest',
    'vendor/model:latest',
    'vendor/~org/model-latest:free',
  ]) {
    const data = qualifiedFixture([['free-private', id]]);
    const output = rank(data, { role: 'lead' }, NOW);
    assert.equal(output.rows[0]?.roles.lead?.status, 'blocked', id);
    assert.ok(output.rows[0]?.roles.lead?.reasons.includes('model.alias.auto-or-latest'));
    assert.equal(output.picks.length, 0);
  }
});

test('non-alias :free, -free, and auto-prefixed model names qualify with complete evidence', () => {
  for (const id of [
    'openrouter/vendor/model:free',
    'openrouter/free-model',
    'vendor/model-free',
    'vendor/autocode',
  ]) {
    const data = qualifiedFixture([['free-private', id]]);
    const output = rank(data, { role: 'lead' }, NOW);
    assert.equal(output.rows[0]?.roles.lead?.status, 'qualified', id);
    assert.deepEqual(output.rows[0]?.roles.lead?.reasons, [], id);
    assert.equal(output.picks.length, 1);
  }
});

test('public group blocks by default and qualifies only with per-run clearance', () => {
  const data = qualifiedFixture([['free-public', 'vendor/public-model']]);
  const blocked = rank(data, { role: 'lead' }, NOW);
  assert.equal(blocked.rows[0]?.roles.lead?.status, 'blocked');
  assert.deepEqual(blocked.rows[0]?.roles.lead?.reasons, ['access.public-clearance-required']);
  const cleared = rank(data, { role: 'lead', publicCleared: true }, NOW);
  assert.equal(cleared.rows[0]?.roles.lead?.status, 'qualified');
  assert.equal(cleared.picks.length, 1);
  assert.equal(JSON.stringify(data).includes('publicCleared'), false);
});

test('unknown extra capture fields are redacted and evidence checks are not output wholesale', () => {
  const canary = 'private-capture-canary';
  const row = evidenceRow('free-private', 'vendor/model:1', {
    transcript: canary,
    workspace: canary,
    roles: {
      lead: { ...result(), patch: canary },
    },
  });
  const data = parseFixture(
    [['free-private', 'vendor/model:1']],
    [{ ...priceRow('free-private', 'vendor/model:1'), capture: canary }],
    [{ ...row, capture: canary }],
  );
  const output = rank(data, { role: 'lead' }, NOW);
  assert.equal(output.rows[0]?.roles.lead?.status, 'qualified');
  assert.equal(JSON.stringify(output).includes(canary), false);
  assert.equal(JSON.stringify(output).includes('entitlement'), false);
});

test('pick ordering uses kind, fraction, total, exact lexical ID, five cap, and retains all rows', () => {
  const specs = [
    ['vendor/zz-synthetic-best', 'synthetic', 10, 10],
    ['vendor/zz-role-best', 'role', 10, 10],
    ['vendor/e-high-large', 'coding-agent', 12, 20],
    ['vendor/a-high-large', 'coding-agent', 12, 20],
    ['vendor/m-high-small', 'coding-agent', 6, 10],
    ['vendor/z-low', 'coding-agent', 5, 10],
    ['vendor/b-low', 'coding-agent', 5, 10],
  ] as const;
  const entries = specs.map(([id]) => ['free-private', id] as const);
  const data = parseFixture(
    entries,
    entries.map(([group, id]) => priceRow(group, id)),
    specs.map(([id, kind, passed, total]) =>
      evidenceRow('free-private', id, { roles: { lead: result({ kind, passed, total }) } }),
    ),
  );
  const output = rank(data, { role: 'lead' }, NOW);
  assert.equal(output.rows.length, 7);
  assert.deepEqual(
    output.picks.map((pick) => pick.id),
    [
      'vendor/a-high-large',
      'vendor/e-high-large',
      'vendor/m-high-small',
      'vendor/b-low',
      'vendor/z-low',
    ],
  );
  assert.deepEqual(output.picks.map((pick) => pick.rank), [1, 2, 3, 4, 5]);
  assert.equal(output.picks[0]?.label, '01 Lead: vendor/a-high-large');
  assert.equal(output.picks.some((pick) => pick.id.includes('synthetic')), false);
  assert.equal(output.picks.some((pick) => pick.id.includes('role-best')), false);
});

test('rows use stable group order and exact non-locale ID ordering', () => {
  const entries: (readonly [Group, string])[] = [
    ['included-private', 'vendor/b'],
    ['free-public', 'vendor/z'],
    ['free-private', 'vendor/Z'],
    ['free-private', 'vendor/a'],
    ['free-private', 'vendor/B'],
  ];
  const output = rank(qualifiedFixture(entries), { publicCleared: true }, NOW);
  assert.deepEqual(
    output.rows.map((row) => `${row.group}:${row.id}`),
    [
      'free-private:vendor/B',
      'free-private:vendor/Z',
      'free-private:vendor/a',
      'free-public:vendor/z',
      'included-private:vendor/b',
    ],
  );
});

test('all filters combine exactly and no-match filters produce an empty output', () => {
  const entries: (readonly [Group, string])[] = [
    ['free-private', 'alpha/Target:One'],
    ['free-private', 'alpha/target:one'],
    ['free-private', 'beta/Target:One'],
    ['free-public', 'alpha/Target:One'],
  ];
  const output = rank(qualifiedFixture(entries), {
    id: 'Target',
    provider: 'alpha',
    group: 'free-private',
    role: 'coder',
    status: 'qualified',
    publicCleared: true,
  }, NOW);
  assert.equal(output.rows.length, 1);
  assert.equal(output.rows[0]?.id, 'alpha/Target:One');
  assert.deepEqual(Object.keys(output.rows[0]?.roles ?? {}), ['coder']);
  assert.equal(output.summary.rows, 1);
  assert.equal(output.summary.roles.coder.qualified, 1);
  assert.equal(output.summary.roles.lead.qualified, 0);

  const none = rank(qualifiedFixture(entries), { id: 'does-not-exist' }, NOW);
  assert.equal(none.rows.length, 0);
  assert.equal(none.picks.length, 0);
  assert.equal(none.summary.rows, 0);
});

test('status filter retains only matching role assessments and drops empty rows', () => {
  const data = parseFixture(
    [['free-private', 'vendor/model:1']],
    [priceRow('free-private', 'vendor/model:1')],
    [evidenceRow('free-private', 'vendor/model:1', {
      roles: {
        lead: result(),
        coder: result({ passed: 0 }),
      },
    })],
  );
  const output = rank(data, { status: 'blocked' }, NOW);
  assert.equal(output.rows.length, 1);
  assert.deepEqual(Object.keys(output.rows[0]?.roles ?? {}), ['coder']);
  const qualified = rank(data, { status: 'qualified' }, NOW);
  assert.deepEqual(Object.keys(qualified.rows[0]?.roles ?? {}), ['lead']);
  const research = rank(data, { status: 'research' }, NOW);
  assert.equal(research.rows.length, 1);
  assert.deepEqual(Object.keys(research.rows[0]?.roles ?? {}), ['reviewer']);
});

test('parser rejects malformed evidence values and projects only known fields', () => {
  const valid = evidenceRow('free-private', 'vendor/model:1');
  for (const override of [
    { version: 1 },
    { effort: '' },
    { source: 'http://example.com/evidence' },
    { checkedAt: 'not-a-date' },
    { checks: { entitlement: 'true' } },
    { checks: { unknownCheck: true } },
    { roles: { unknown: result() } },
    { roles: { lead: { ...result(), kind: 'benchmark' } } },
    { roles: { lead: { ...result(), passed: 11 } } },
    { roles: { lead: { ...result(), total: 0 } } },
    { roles: { lead: { ...result(), total: 1000001 } } },
    { roles: { lead: { ...result(), passed: 1.5 } } },
  ]) {
    assert.throws(
      () => parseFixture(
        [['free-private', 'vendor/model:1']],
        [priceRow('free-private', 'vendor/model:1')],
        [{ ...valid, ...override }],
      ),
      InputError,
      JSON.stringify(override),
    );
  }
});

function runCli(args: readonly string[]) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd: root,
    encoding: 'utf8',
  });
}

test('CLI rank demo text shows picks, reasons, and synthetic framing', () => {
  const output = runCli(['rank', '--demo']);
  assert.equal(output.status, 0, output.stderr);
  assert.equal(output.stderr, '');
  assert.match(output.stdout, /synthetic rank demo/);
  assert.match(output.stdout, /01 Lead: example-vendor\/example-model/);
  assert.match(output.stdout, /check\.retention\.false/);
  assert.match(output.stdout, /price\.request-rate-incomplete/);
});

test('CLI rank demo JSON emits detailed rows, picks, and summary', () => {
  const output = runCli(['rank', '--demo', '--json']);
  assert.equal(output.status, 0, output.stderr);
  const parsed = JSON.parse(output.stdout) as {
    roles: Role[];
    rows: { id: string }[];
    picks: { label: string }[];
    summary: { rows: number };
  };
  assert.deepEqual(parsed.roles, ['lead', 'coder', 'reviewer']);
  assert.equal(parsed.rows.length, 3);
  assert.ok(parsed.picks.length > 0);
  assert.equal(parsed.summary.rows, 3);
});

test('CLI real text is aggregate only and does not leak model IDs, unlike explicit JSON', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-trails-rank-'));
  try {
    const secretId = 'secret-vendor/secret-model';
    const catalog = catalogOf([['free-private', secretId]]);
    const prices = pricesOf([]);
    writeFileSync(join(dir, 'catalog.json'), JSON.stringify(catalog));
    writeFileSync(join(dir, 'prices.json'), JSON.stringify(prices));
    const text = runCli(['rank', '--catalog', join(dir, 'catalog.json'), '--prices', join(dir, 'prices.json')]);
    assert.equal(text.status, 0, text.stderr);
    assert.match(text.stdout, /aggregate only/);
    assert.equal(text.stdout.includes(secretId), false);
    assert.equal(text.stdout.includes(dir), false);

    const json = runCli(['rank', '--catalog', join(dir, 'catalog.json'), '--prices', join(dir, 'prices.json'), '--json']);
    assert.equal(json.status, 0, json.stderr);
    assert.equal(json.stdout.includes(secretId), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI rank rejects repeated, invalid, and mixed arguments without partial output or path leaks', () => {
  const secretPath = join(tmpdir(), 'secret-input-path-rank.json');
  for (const args of [
    ['rank', '--bogus'],
    ['rank', '--demo', '--demo'],
    ['rank', '--demo', '--catalog', secretPath],
    ['rank', '--catalog', secretPath],
    ['rank', '--demo', '--group', 'bad'],
    ['rank', '--demo', '--role', 'bad'],
    ['rank', '--demo', '--status', 'bad'],
    ['rank', '--help', '--demo'],
  ]) {
    const output = runCli(args);
    assert.equal(output.status, 2, args.join(' '));
    assert.equal(output.stdout, '');
    assert.match(output.stderr, /invalid arguments/);
    assert.equal(output.stderr.includes(secretPath), false);
  }
});

test('CLI rank invalid input errors are redacted and produce no partial output', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-trails-bad-rank-'));
  const canary = 'secret-input-canary';
  try {
    writeFileSync(join(dir, 'catalog.json'), JSON.stringify(catalogOf([['free-private', 'vendor/model:1']])));
    writeFileSync(join(dir, 'prices.json'), JSON.stringify({ checkedAt: '2026-01-01', scope: canary, rows: [{ bad: true }] }));
    const output = runCli(['rank', '--catalog', join(dir, 'catalog.json'), '--prices', join(dir, 'prices.json'), '--json']);
    assert.equal(output.status, 1);
    assert.equal(output.stdout, '');
    assert.match(output.stderr, /invalid input/);
    assert.equal(output.stderr.includes(dir), false);
    assert.equal(output.stderr.includes(canary), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI rank filters real inputs without evidence and keeps text aggregate-only', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-trails-filter-'));
  try {
    const catalog = catalogOf([
      ['free-private', 'alpha/one:free'],
      ['free-private', 'alpha/two:free'],
      ['free-private', 'beta/one:free'],
      ['free-public', 'alpha/pub:free'],
      ['included-private', 'gamma/inc'],
    ]);
    const prices = pricesOf([
      priceRow('free-private', 'alpha/one:free'),
      priceRow('free-private', 'alpha/two:free', { classification: 'nonzero list price', input: '0.001' }),
      priceRow('free-public', 'alpha/pub:free'),
      priceRow('included-private', 'gamma/inc', { request: null }),
    ]);
    const catalogPath = join(dir, 'catalog.json');
    const pricesPath = join(dir, 'prices.json');
    writeFileSync(catalogPath, JSON.stringify(catalog));
    writeFileSync(pricesPath, JSON.stringify(prices));

    const privateFilterArgs = [
      'rank',
      '--catalog',
      catalogPath,
      '--prices',
      pricesPath,
      '--id',
      ':free',
      '--provider',
      'alpha',
      '--group',
      'free-private',
      '--role',
      'coder',
      '--status',
      'research',
    ];
    const text = runCli(privateFilterArgs);
    assert.equal(text.status, 0, text.stderr);
    assert.equal(text.stderr, '');
    assert.match(text.stdout, /aggregate only/);
    assert.match(text.stdout, /rows\s+\|\s+1\b/);
    assert.match(text.stdout, /picks\s+\|\s+0\b/);
    for (const leaked of ['alpha/one:free', 'alpha/two:free', 'beta/one:free', 'alpha/pub:free', 'gamma/inc', dir]) {
      assert.equal(text.stdout.includes(leaked), false, leaked);
    }

    const json = runCli([...privateFilterArgs, '--json']);
    assert.equal(json.status, 0, json.stderr);
    const parsed = JSON.parse(json.stdout) as {
      picks: unknown[];
      rows: {
        group: Group;
        id: string;
        access: string;
        roles: Record<string, { status: Status; reasons: string[] }>;
      }[];
      summary: { rows: number };
    };
    assert.equal(parsed.summary.rows, 1);
    assert.deepEqual(parsed.picks, []);
    assert.equal(parsed.rows.length, 1);
    assert.equal(parsed.rows[0]?.id, 'alpha/one:free');
    assert.equal(parsed.rows[0]?.access, 'unverified');
    assert.equal(parsed.rows[0]?.roles.coder?.status, 'research');
    assert.ok(parsed.rows[0]?.roles.coder?.reasons.includes('evidence.missing'));

    const publicCleared = runCli([
      'rank',
      '--catalog',
      catalogPath,
      '--prices',
      pricesPath,
      '--group',
      'free-public',
      '--role',
      'lead',
      '--status',
      'research',
      '--public-cleared',
      '--json',
    ]);
    assert.equal(publicCleared.status, 0, publicCleared.stderr);
    const clearedParsed = JSON.parse(publicCleared.stdout) as typeof parsed;
    assert.equal(clearedParsed.rows.length, 1);
    assert.deepEqual(clearedParsed.picks, []);
    assert.equal(clearedParsed.rows[0]?.id, 'alpha/pub:free');
    assert.equal(clearedParsed.rows[0]?.access, 'unverified');
    assert.ok(clearedParsed.rows[0]?.roles.lead?.reasons.includes('evidence.missing'));

    const publicBlockedText = runCli([
      'rank',
      '--catalog',
      catalogPath,
      '--prices',
      pricesPath,
      '--group',
      'free-public',
      '--role',
      'lead',
      '--status',
      'blocked',
    ]);
    assert.equal(publicBlockedText.status, 0, publicBlockedText.stderr);
    assert.match(publicBlockedText.stdout, /role\.lead\.blocked\s+\|\s+1\b/);
    assert.equal(publicBlockedText.stdout.includes('alpha/pub:free'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rejects catalog listings whose access is not unverified', () => {
  assert.throws(
    () =>
      parseRanking(
        {
          items: [],
          selectedPlanIds: [],
          listings: [{ group: 'free-private', id: 'vendor/model:1', access: 'verified' }],
        },
        pricesOf([]),
        evidenceOf([]),
      ),
    InputError,
  );
});

test('CLI rank missing input file fails without partial output or path leaks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-trails-missing-rank-'));
  const canary = 'secret-missing-catalog-canary.json';
  const missingCatalogPath = join(dir, canary);
  const pricesPath = join(dir, 'prices.json');
  try {
    writeFileSync(pricesPath, JSON.stringify(pricesOf([])));
    const output = runCli(['rank', '--catalog', missingCatalogPath, '--prices', pricesPath, '--json']);
    assert.equal(output.status, 1);
    assert.equal(output.stdout, '');
    assert.match(output.stderr, /could not be read/);
    assert.equal(output.stderr.includes(dir), false);
    assert.equal(output.stderr.includes(canary), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rankingDateNs preserves nanosecond precision, offsets, pre-1970 fractions, and date-only UTC', () => {
  const base = rankingDateNs('2026-01-10T00:00:00Z');
  assert.equal(rankingDateNs('2026-01-10'), base);
  assert.equal(rankingDateNs('2026-01-10T00:00:00.1Z'), base + 100_000_000n);
  assert.equal(rankingDateNs('2026-01-10T00:00:00.123455Z'), base + 123_455_000n);
  assert.equal(rankingDateNs('2026-01-10T00:00:00.123456Z'), base + 123_456_000n);
  assert.equal(rankingDateNs('2026-01-10T00:00:00.123456789Z'), base + 123_456_789n);
  assert.equal(
    rankingDateNs('2026-01-10T05:30:00.123456789+05:30') - rankingDateNs('2026-01-10T00:00:00.123456788Z'),
    1n,
  );
  assert.equal(rankingDateNs('1969-12-31T23:59:59.5Z'), -500_000_000n);
  assert.equal(rankingDateMs('1969-12-31T23:59:59.500001Z'), -500);
  assert.equal(rankingDateMs('2026-01-10T00:00:00.123456789Z'), Number(base / 1_000_000n) + 123);
  assert.throws(() => rankingDateNs('2026-01-10T00:00:00.123456'), InputError);
  assert.throws(() => rankingDateNs('2026-01-10T00:00:00.1234567890Z'), InputError);
});

test('sub-millisecond timestamps distinguish stale, future, and expiry checks exactly', () => {
  const id = 'vendor/model:1';
  const entry: readonly [Group, string] = ['free-private', id];
  const make = (
    evidenceOverride: Record<string, unknown>,
    priceCheckedAt = '2026-01-10T00:00:00.123456Z',
    now: number | bigint = NOW,
  ) =>
    rank(
      parseFixture([entry], [priceRow('free-private', id)], [evidenceRow('free-private', id, evidenceOverride)], priceCheckedAt),
      { role: 'lead' },
      now,
    ).rows[0]?.roles.lead;

  const stalePrice = make({ checkedAt: '2026-01-10T00:00:00.123455Z' });
  assert.equal(stalePrice?.status, 'research');
  assert.deepEqual(stalePrice?.reasons, ['evidence.stale-before-price']);

  const equalPrice = make({ checkedAt: '2026-01-10T00:00:00.123456Z' });
  assert.equal(equalPrice?.status, 'qualified');

  const staleResult = make({
    checkedAt: '2026-01-10T00:00:00.123455Z',
    roles: { lead: result({ checkedAt: '2026-01-10T00:00:00.123456Z' }) },
  }, '2026-01-01T00:00:00Z');
  assert.equal(staleResult?.status, 'research');
  assert.deepEqual(staleResult?.reasons, ['evidence.stale-before-result']);

  const nowMs = Date.parse('2026-02-01T00:00:00.123Z');
  assert.equal(make({ checkedAt: '2026-02-01T00:00:00.123000001Z' }, '2026-02-01T00:00:00.123000001Z', nowMs)?.status, 'blocked');
  assert.ok(make({ checkedAt: '2026-02-01T00:00:00.123Z' }, '2026-02-01T00:00:00.123000001Z', nowMs)?.reasons.includes('price.checked-at-future'));
  assert.ok(make({ checkedAt: '2026-02-01T00:00:00.123000001Z' }, '2026-01-01T00:00:00Z', nowMs)?.reasons.includes('evidence.checked-at-future'));
  assert.ok(
    make(
      { checkedAt: '2026-01-03T00:00:00Z', roles: { lead: result({ checkedAt: '2026-02-01T00:00:00.123000001Z' }) } },
      '2026-01-01T00:00:00Z',
      nowMs,
    )?.reasons.includes('role.lead.result-future'),
  );
  assert.equal(make({ expiresAt: '2026-02-01T00:00:00.123000001Z' }, '2026-01-01T00:00:00Z', nowMs)?.status, 'qualified');
  assert.ok(make({ expiresAt: '2026-02-01T00:00:00.123Z' }, '2026-01-01T00:00:00Z', nowMs)?.reasons.includes('evidence.expired'));

  const nowNs = rankingDateNs('2026-02-01T00:00:00.123456Z');
  assert.ok(make({ checkedAt: '2026-01-03T00:00:00Z' }, '2026-02-01T00:00:00.123456001Z', nowNs)?.reasons.includes('price.checked-at-future'));
  assert.ok(make({ checkedAt: '2026-02-01T00:00:00.123456001Z' }, '2026-01-01T00:00:00Z', nowNs)?.reasons.includes('evidence.checked-at-future'));
  assert.ok(
    make(
      { checkedAt: '2026-01-03T00:00:00Z', roles: { lead: result({ checkedAt: '2026-02-01T00:00:00.123456001Z' }) } },
      '2026-01-01T00:00:00Z',
      nowNs,
    )?.reasons.includes('role.lead.result-future'),
  );
  assert.equal(make({ expiresAt: '2026-02-01T00:00:00.123456001Z' }, '2026-01-01T00:00:00Z', nowNs)?.status, 'qualified');
  assert.ok(make({ expiresAt: '2026-02-01T00:00:00.123456Z' }, '2026-01-01T00:00:00Z', nowNs)?.reasons.includes('evidence.expired'));
  assert.ok(make({ expiresAt: '2026-02-01T00:00:00.123455999Z' }, '2026-01-01T00:00:00Z', nowNs)?.reasons.includes('evidence.expired'));
});
