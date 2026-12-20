import assert from 'node:assert/strict';
import test from 'node:test';
import { InputError } from '../adapters/public.ts';
import { createTeam, createTeamGate, parseTeamRoster, teamInputs, type Agent, type TeamData, type TeamIO, type TurnResult, type Worker } from '../src/team.ts';
import type { Group } from '../src/types.ts';

const NOW = Date.parse('2026-02-01T00:00:00Z');

type Calls = { agent: Agent; authorized: number }[];

function fullCapacity(extra: Record<string, number> = {}): Record<string, number> {
  return {
    'pool-lead': 10,
    'pool-lead-alt': 10,
    'pool-lead-extra': 10,
    'pool-coder': 10,
    'pool-coder-alt': 10,
    'pool-review': 10,
    'pool-review-alt': 10,
    ...extra,
  };
}

function makeIo(
  script: Partial<Record<Agent, TurnResult>> = {},
  hooks: Partial<Record<Agent, (worker: Worker, authorize: () => boolean, signal: AbortSignal) => void>> = {},
  testResult: boolean | (() => Promise<boolean>) = true,
): TeamIO & { calls: Calls; testCalls: number } {
  const calls: Calls = [];
  const io = {
    calls,
    testCalls: 0,
    async turn(worker: Worker, authorize: () => boolean, signal: AbortSignal): Promise<TurnResult> {
      hooks[worker.agent]?.(worker, authorize, signal);
      const granted = authorize();
      calls.push({ agent: worker.agent, authorized: granted ? 1 : 0 });
      if (!granted) return 'failed';
      return script[worker.agent] ?? defaultResult(worker.agent);
    },
    async test(_signal: AbortSignal): Promise<boolean> {
      io.testCalls += 1;
      return typeof testResult === 'function' ? testResult() : testResult;
    },
  };
  return io;
}

function defaultResult(agent: Agent): TurnResult {
  if (agent === 'research') return 'found';
  if (agent === 'writer') return 'written';
  return 'approve';
}

function scriptFor(intent: 'simple' | 'research' | 'change'): Partial<Record<Agent, TurnResult>> {
  return { team: intent === 'simple' ? 'answer' : intent === 'research' ? 'research' : 'change' };
}

function makeTeam(options: {
  capacity?: Record<string, number>;
  now?: () => number;
  timeoutMs?: number;
  group?: Group;
  publicCleared?: boolean;
  mutate?: (data: ReturnType<typeof teamInputs>) => void;
} = {}) {
  const data = teamInputs();
  options.mutate?.(data);
  return createTeam(data, {
    group: options.group ?? 'free-private',
    publicCleared: options.publicCleared,
    capacity: options.capacity ?? fullCapacity(),
    now: options.now ?? (() => NOW),
    timeoutMs: options.timeoutMs,
  });
}

test('successful routes run in order for all three intents', async () => {
  for (const [intent, trace] of [
    ['simple', ['team']],
    ['research', ['team', 'research']],
    ['change', ['team', 'writer', 'test', 'reviewer']],
  ] as const) {
    const team = makeTeam();
    const io = makeIo(scriptFor(intent));
    const outcome = await team.run(intent, io);
    assert.equal(outcome.status, 'done');
    assert.deepEqual(outcome.trace, [...trace]);
    assert.deepEqual(io.calls.map((call) => call.agent), trace.filter((step) => step !== 'test'));
  }
});

test('workers use lead, coder, and reviewer roles with exact example-vendor selections', async () => {
  const seen: string[] = [];
  const team = makeTeam();
  const io = makeIo(scriptFor('change'), {
    team: (worker) => seen.push(`team:${worker.id}`),
    writer: (worker) => seen.push(`writer:${worker.id}`),
    reviewer: (worker) => seen.push(`reviewer:${worker.id}`),
  });
  const outcome = await team.run('change', io);
  assert.equal(outcome.status, 'done');
  assert.deepEqual(seen, [
    'team:example-vendor/team/lead-a',
    'writer:example-vendor/team/writer-a',
    'reviewer:example-vendor/team/reviewer-a',
  ]);
});

test('missing coverage stops before any request', async () => {
  const team = makeTeam({
    capacity: {
      'pool-lead': 10,
      'pool-lead-alt': 10,
      'pool-lead-extra': 10,
      'pool-coder': 10,
      'pool-coder-alt': 10,
    },
    mutate: (data) => {
      data.roster = data.roster.filter((worker) => worker.agent !== 'reviewer');
    },
  });
  const io = makeIo(scriptFor('change'));
  const outcome = await team.run('change', io);
  assert.equal(outcome.status, 'stopped');
  assert.equal(outcome.reason, 'no-eligible-worker');
  assert.deepEqual(outcome.trace, []);
  assert.equal(io.calls.length, 0);
});

test('unknown roster identity, inconsistent metadata, and group drift are rejected', () => {
  assert.throws(
    () => makeTeam({ mutate: (data) => { data.roster[0]!.id = 'example-vendor/unknown-model'; } }),
    InputError,
  );
  assert.throws(
    () => makeTeam({ mutate: (data) => { data.roster[0]!.version = 'other-version'; } }),
    InputError,
  );
  assert.throws(
    () => makeTeam({ mutate: (data) => { data.roster[0]!.effort = 'high'; } }),
    InputError,
  );
  assert.throws(
    () => makeTeam({ mutate: (data) => { data.roster[0]!.id = 'realvendor/model'; } }),
    InputError,
  );
  assert.throws(
    () => makeTeam({ mutate: (data) => { data.roster[0]!.group = 'included-private'; } }),
    InputError,
  );
});

test('same-family reviewer versus writer or lead is rejected', () => {
  assert.throws(
    () => makeTeam({
      mutate: (data) => {
        for (const worker of data.roster) {
          if (worker.agent === 'reviewer') worker.family = 'family-gamma';
        }
      },
    }),
    InputError,
  );
  assert.throws(
    () => makeTeam({
      mutate: (data) => {
        for (const worker of data.roster) {
          if (worker.agent === 'reviewer') worker.family = 'family-alpha';
        }
      },
    }),
    InputError,
  );
});

test('unknown and invalid quotas are rejected', () => {
  assert.throws(() => makeTeam({ capacity: { ...fullCapacity(), 'pool-stranger': 1 } }), InputError);
  assert.throws(() => makeTeam({ capacity: { ...fullCapacity(), 'pool-lead': -1 } }), InputError);
  assert.throws(() => makeTeam({ capacity: { ...fullCapacity(), 'pool-lead': 1.5 } }), InputError);
});

function moveToGroup(data: ReturnType<typeof teamInputs>, group: Group): void {
  const inputs = data.inputs as {
    catalog: { listings: { group: Group }[] };
    inventory: { groups: Record<Group, string[]> };
    prices: { rows: { group: Group }[] };
    evidence: { rows: { group: Group }[] };
    acp: { groups: Record<Group, { id: string }[]> };
  };
  for (const listing of inputs.catalog.listings) listing.group = group;
  for (const row of inputs.prices.rows) row.group = group;
  for (const row of inputs.evidence.rows) row.group = group;
  const inventoryIds = inputs.inventory.groups['free-private'];
  const acpEntries = inputs.acp.groups['free-private'];
  inputs.inventory.groups['free-private'] = [];
  inputs.acp.groups['free-private'] = [];
  inputs.inventory.groups[group] = inventoryIds;
  inputs.acp.groups[group] = acpEntries;
  for (const worker of data.roster) worker.group = group;
}

test('free-public group is denied without clearance and allowed with it', async () => {
  assert.throws(
  () => makeTeam({ group: 'free-public', mutate: (data) => moveToGroup(data, 'free-public') }),
  InputError,
);
const team = makeTeam({
  group: 'free-public',
  publicCleared: true,
  mutate: (data) => moveToGroup(data, 'free-public'),
});
const outcome = await team.run('simple', makeIo(scriptFor('simple')));
assert.equal(outcome.status, 'done');
});

test('exact shared budgets are planned per pool across agents', async () => {
  const exact = makeTeam({
  capacity: fullCapacity({ 'pool-lead': 3, 'pool-lead-alt': 0, 'pool-lead-extra': 0 }),
});
const io = makeIo(scriptFor('research'));
const outcome = await exact.run('research', io);
assert.equal(outcome.status, 'done');
assert.equal(io.calls.reduce((sum, call) => sum + call.authorized, 0), 2);

// The shared pool now has one unit left, short of the three the intent needs.
const second = await exact.run('research', makeIo(scriptFor('research')));
assert.equal(second.status, 'stopped');
assert.equal(second.reason, 'no-eligible-worker');

const shortTeam = makeTeam({
  capacity: fullCapacity({ 'pool-lead': 2, 'pool-lead-alt': 0, 'pool-lead-extra': 0 }),
});
const shortIo = makeIo(scriptFor('research'));
const shortOutcome = await shortTeam.run('research', shortIo);
assert.equal(shortOutcome.status, 'stopped');
assert.equal(shortOutcome.reason, 'no-eligible-worker');
assert.equal(shortIo.calls.length, 0);
});

test('specialist budget allows one tool plus one final but not a third request', async () => {
  const team = makeTeam();
const grants: boolean[] = [];
const io = makeIo(scriptFor('research'), {
  research: (_worker, authorize) => {
    grants.push(authorize(), authorize(), authorize());
  },
});
// The hook consumes the budget before the default turn body, which then fails.
const outcome = await team.run('research', io);
assert.deepEqual(grants, [true, true, false]);
assert.equal(outcome.status, 'stopped');
});

test('throttle freezes the whole pool for sixty seconds and never retries that run', async () => {
  let clock = NOW;
const team = makeTeam({ now: () => clock });
const throttled = await team.run('research', makeIo({ ...scriptFor('research'), research: 'throttled' }));
assert.equal(throttled.status, 'stopped');
assert.equal(throttled.reason, 'throttled');
assert.deepEqual(throttled.trace, ['team']);

// The frozen pool is shared with the team lead, so nothing can start.
const frozenIo = makeIo(scriptFor('research'));
const during = await team.run('research', frozenIo);
assert.equal(during.status, 'stopped');
assert.equal(during.reason, 'no-eligible-worker');
assert.equal(frozenIo.calls.length, 0);
clock += 61_000;
const after = await team.run('research', makeIo(scriptFor('research')));
assert.equal(after.status, 'done');
});

test('at most one pre-start alternative is selected on capacity grounds', async () => {
  const team = makeTeam({
  capacity: fullCapacity({ 'pool-lead': 1, 'pool-lead-alt': 0, 'pool-lead-extra': 10 }),
});
const io = makeIo(scriptFor('research'));
const outcome = await team.run('research', io);
assert.equal(outcome.status, 'stopped');
assert.equal(outcome.reason, 'no-eligible-worker');
assert.equal(io.calls.length, 0);
});

test('one qualified pre-start alternative is used when the primary lacks capacity', async () => {
  const team = makeTeam({ capacity: fullCapacity({ 'pool-lead': 1 }) });
const seen: string[] = [];
const io = makeIo(scriptFor('research'), { research: (worker) => seen.push(worker.id) });
const outcome = await team.run('research', io);
assert.equal(outcome.status, 'done');
assert.deepEqual(seen, ['example-vendor/team/research-b']);
});

test('recursive and concurrent runs are rejected', async () => {
  const team = makeTeam();
let inner: unknown;
const io = makeIo(scriptFor('simple'), {
  team: () => {
    inner = team.run('simple', makeIo(scriptFor('simple'))).catch((error: unknown) => error);
  },
});
const outcome = await team.run('simple', io);
assert.equal(outcome.status, 'done');
const settled = await inner;
assert.ok(settled instanceof Error);
assert.match((settled as Error).message, /active/);
});

test('stale, late, and extra authorize callbacks are denied', async () => {
  const team = makeTeam();
let captured: (() => boolean) | null = null;
const grants: boolean[] = [];
const io: TeamIO = {
  async turn(_worker, authorize) {
    captured = authorize;
    grants.push(authorize(), authorize());
    return 'answer';
  },
  async test() {
    return true;
  },
};
const outcome = await team.run('simple', io);
assert.equal(outcome.status, 'done');
// The team budget is one: the first grant succeeds, the extra is denied.
assert.deepEqual(grants, [true, false]);
assert.ok(captured !== null);
// Late and stale after the turn closed.
assert.equal((captured as unknown as () => boolean)(), false);
});

test('invalid decisions never advance the run', async () => {
  for (const [intent, decision] of [
    ['simple', 'research'],
    ['research', 'answer'],
    ['change', 'answer'],
  ] as const) {
    const team = makeTeam();
    const io = makeIo({ ...scriptFor(intent), team: decision });
    const outcome = await team.run(intent, io);
    assert.equal(outcome.status, 'stopped');
    assert.equal(outcome.reason, 'invalid-decision');
    assert.deepEqual(outcome.trace, []);
    assert.equal(io.calls.length, 1);
  }
});

test('io errors stop the run without advancing', async () => {
  const team = makeTeam();
const io: TeamIO = {
  async turn() {
    throw new Error('transport broken');
  },
  async test() {
    return true;
  },
};
const outcome = await team.run('simple', io);
assert.equal(outcome.status, 'stopped');
assert.equal(outcome.reason, 'io-error');
assert.deepEqual(outcome.trace, []);
});

test('a successful turn without an authorized request is rejected', async () => {
  const team = makeTeam();
const io: TeamIO = {
  async turn() {
    return 'answer';
  },
  async test() {
    return true;
  },
};
const outcome = await team.run('simple', io);
assert.equal(outcome.status, 'stopped');
assert.equal(outcome.reason, 'unauthorized-result');
assert.deepEqual(outcome.trace, []);
});

test('blocked review stops after the test with no replay', async () => {
  const team = makeTeam();
const io = makeIo({ ...scriptFor('change'), reviewer: 'block' });
const outcome = await team.run('change', io);
assert.equal(outcome.status, 'stopped');
assert.equal(outcome.reason, 'review-blocked');
assert.deepEqual(outcome.trace, ['team', 'writer', 'test']);
assert.equal(io.calls.filter((call) => call.agent === 'writer').length, 1);
});

test('failed host test stops before review', async () => {
  const team = makeTeam();
const io = makeIo(scriptFor('change'), {}, false);
const outcome = await team.run('change', io);
assert.equal(outcome.status, 'stopped');
assert.equal(outcome.reason, 'test-failed');
assert.deepEqual(outcome.trace, ['team', 'writer']);
assert.equal(io.calls.some((call) => call.agent === 'reviewer'), false);
});

test('timeout after writer revokes the gate, signals cancellation, and never replays', async () => {
  const team = makeTeam({ timeoutMs: 60 });
let writerAuthorize: (() => boolean) | null = null;
let writerSignal: AbortSignal | null = null;
const io: TeamIO = {
  async turn(worker, authorize, signal) {
    if (worker.agent === 'writer') {
      writerAuthorize = authorize;
      writerSignal = signal;
    }
    authorize();
    if (worker.agent === 'reviewer') {
      await new Promise(() => {});
    }
    return worker.agent === 'team' ? 'change' : worker.agent === 'writer' ? 'written' : 'approve';
  },
  async test() {
    return true;
  },
};
const outcome = await team.run('change', io);
assert.equal(outcome.status, 'stopped');
assert.equal(outcome.reason, 'timeout');
assert.deepEqual(outcome.trace, ['team', 'writer', 'test']);
assert.ok(writerSignal !== null);
assert.equal((writerSignal as unknown as AbortSignal).aborted, true);
assert.ok(writerAuthorize !== null);
assert.equal((writerAuthorize as unknown as () => boolean)(), false);
});

test('worker failure stops the run', async () => {
  const team = makeTeam();
const io = makeIo({ ...scriptFor('research'), research: 'failed' });
const outcome = await team.run('research', io);
assert.equal(outcome.status, 'stopped');
assert.equal(outcome.reason, 'worker-failed');
assert.deepEqual(outcome.trace, ['team']);
});

test('writer and reviewer primaries out of budget stop before any dispatch', async () => {
  // Both alternates could cover their own pool, but one reassignment total
  // per run means the second swap is never attempted.
  const team = makeTeam({
    capacity: fullCapacity({ 'pool-coder': 1, 'pool-coder-alt': 10, 'pool-review': 1, 'pool-review-alt': 10 }),
  });
  const io = makeIo(scriptFor('change'));
  const outcome = await team.run('change', io);
  assert.equal(outcome.status, 'stopped');
  assert.equal(outcome.reason, 'no-eligible-worker');
  assert.deepEqual(outcome.trace, []);
  assert.equal(io.calls.length, 0);
});

test('reviewer expiring after the lead decision prevents the write', async () => {
  let clock = NOW;
  const team = makeTeam({
    now: () => clock,
    mutate: (data) => {
      const inputs = data.inputs as { evidence: { rows: { id: string; expiresAt: string }[] } };
      for (const row of inputs.evidence.rows) {
        if (row.id === 'example-vendor/team/reviewer-a') row.expiresAt = '2026-02-01T00:30:00Z';
      }
    },
  });
  const io = makeIo(scriptFor('change'), {
    writer: () => {
      clock = Date.parse('2026-02-01T01:00:00Z');
    },
  });
  const outcome = await team.run('change', io);
  assert.equal(outcome.status, 'stopped');
  // The writer's first authorize is denied, so the edit never starts.
  assert.equal(io.calls.filter((call) => call.agent === 'writer').every((call) => call.authorized === 0), true);
  assert.equal(io.testCalls, 0);
  assert.deepEqual(outcome.trace, ['team']);
});

test('invalidated observation blocks dispatch as stopped, never uncaught', async () => {
  const data = teamInputs();
  const team = createTeam(data, {
    group: 'free-private',
    capacity: fullCapacity(),
    now: () => NOW,
  });
  // Observation drift after creation invalidates the next eligibility snapshot.
  const inputs = data.inputs as { acp: { groups: Record<string, unknown[]> } };
  inputs.acp.groups['free-private'] = [];
  const io = makeIo(scriptFor('simple'));
  const outcome = await team.run('simple', io);
  assert.equal(outcome.status, 'stopped');
  assert.equal(outcome.reason, 'stale-data');
  assert.equal(io.calls.length, 0);
});

test('workers handed to io are frozen snapshots', async () => {
  const team = makeTeam();
  let frozen = false;
  let mutationSafe = true;
  const io: TeamIO = {
    async turn(worker, authorize) {
      frozen = Object.isFrozen(worker);
      try {
        (worker as { id: string }).id = 'example-vendor/mutated';
        mutationSafe = worker.id !== 'example-vendor/mutated';
      } catch {
        mutationSafe = true;
      }
      authorize();
      return worker.agent === 'team' ? 'answer' : 'found';
    },
    async test() {
      return true;
    },
  };
  const outcome = await team.run('simple', io);
  assert.equal(outcome.status, 'done');
  assert.equal(frozen, true);
  assert.equal(mutationSafe, true);
});

test('unsafe integer quotas and timeouts are rejected', () => {
  assert.throws(
    () => makeTeam({ capacity: { ...fullCapacity(), 'pool-lead': Number.MAX_SAFE_INTEGER + 1 } }),
    InputError,
  );
  assert.throws(() => makeTeam({ timeoutMs: 1.5 }), InputError);
});

test('missing test io stops a change run before any request', async () => {
  const team = makeTeam();
  const io = {
    turn: makeIo(scriptFor('change')).turn,
  } as unknown as TeamIO;
  const outcome = await team.run('change', io);
  assert.equal(outcome.status, 'stopped');
  assert.equal(outcome.reason, 'io-invalid');
  assert.deepEqual(outcome.trace, []);
});

test('a worker qualified only beyond the top-five picks for its required role is rejected', () => {
  const data = teamInputs();
  const inputs = data.inputs as {
    catalog: { listings: unknown[] };
    inventory: { groups: Record<string, string[]> };
    prices: { rows: unknown[] };
    evidence: { rows: Record<string, unknown>[] };
    acp: { groups: Record<string, unknown[]> };
  };
  // Five stronger lead-qualified entries push the team lead past pick five
  // while it stays visible in the profile through a secondary coder result.
  for (let index = 0; index < 5; index += 1) {
    const id = `example-vendor/team/outside-${index}`;
    inputs.catalog.listings.push({ group: 'free-private', id, access: 'unverified' });
    inputs.inventory.groups['free-private']!.push(id);
    inputs.prices.rows.push({
      group: 'free-private',
      id,
      source: 'https://example.com/pricing/team',
      classification: 'zero listed text rates',
      input: '0',
      output: '0',
      request: '0',
    });
    inputs.evidence.rows.push({
      group: 'free-private',
      id,
      version: `synthetic-outside-v${index}`,
      effort: 'medium',
      source: 'https://example.com/evidence/team',
      checkedAt: '2026-01-03T00:00:00Z',
      expiresAt: '2099-01-01T00:00:00Z',
      checks: Object.fromEntries(['entitlement', 'costCoverage', 'hardStop', 'region', 'retention', 'training', 'tools', 'context'].map((check) => [check, true])),
      roles: {
        lead: {
          kind: 'synthetic',
          passed: 10,
          total: 10,
          source: 'https://example.com/results/team-lead',
          checkedAt: '2026-01-02T00:00:00Z',
        },
      },
    });
    inputs.acp.groups['free-private']!.push({ id, name: `Example Vendor / outside-${index}`, efforts: ['medium'] });
  }
  const leadRow = inputs.evidence.rows.find((row) => row.id === 'example-vendor/team/lead-a');
  (leadRow?.roles as Record<string, unknown>).coder = {
    kind: 'synthetic',
    passed: 5,
    total: 10,
    source: 'https://example.com/results/team-coder',
    checkedAt: '2026-01-02T00:00:00Z',
  };
  assert.throws(
    () => createTeam(data, { group: 'free-private', capacity: fullCapacity(), now: () => NOW }),
    InputError,
  );
});

function realShapedTeamData(): TeamData {
  const group: Group = 'included-private';
  const roster: Worker[] = [
    { agent: 'team', group, id: 'alpha-vendor/lead-a', version: 'v1', effort: 'default', family: 'fam-alpha', pool: 'pool-alpha' },
    { agent: 'research', group, id: 'alpha-vendor/research-a', version: 'v1', effort: 'default', family: 'fam-alpha', pool: 'pool-alpha' },
    { agent: 'writer', group, id: 'beta-vendor/writer-a', version: 'v2', effort: 'default', family: 'fam-beta', pool: 'pool-beta' },
    { agent: 'reviewer', group, id: 'gamma-vendor/reviewer-a', version: 'v3', effort: 'default', family: 'fam-gamma', pool: 'pool-gamma' },
  ];
  const roleMap: Record<Agent, 'lead' | 'coder' | 'reviewer'> = {
    team: 'lead',
    research: 'lead',
    writer: 'coder',
    reviewer: 'reviewer',
  };
  return {
    roster,
    inputs: {
      catalog: {
        items: [],
        selectedPlanIds: [],
        listings: roster.map((worker) => ({ group, id: worker.id, access: 'unverified' })),
      },
      inventory: {
        version: 1,
        groups: { 'free-private': [], 'free-public': [], 'included-private': roster.map((worker) => worker.id) },
      },
      prices: {
        checkedAt: '2026-01-01T00:00:00Z',
        scope: 'synthetic real-shaped rates',
        rows: roster.map((worker) => ({
          group,
          id: worker.id,
          source: 'https://example.com/pricing',
          classification: 'zero listed text rates',
          input: '0',
          output: '0',
          request: '0',
        })),
      },
      evidence: {
        version: 1,
        rows: roster.map((worker) => ({
          group,
          id: worker.id,
          version: worker.version,
          effort: worker.effort,
          source: 'https://example.com/evidence',
          checkedAt: '2026-01-03T00:00:00Z',
          expiresAt: '2099-01-01T00:00:00Z',
          checks: Object.fromEntries(
            ['entitlement', 'costCoverage', 'hardStop', 'region', 'retention', 'training', 'tools', 'context'].map((check) => [check, true]),
          ),
          roles: {
            [roleMap[worker.agent]]: {
              kind: 'role',
              passed: 3,
              total: 3,
              source: 'https://example.com/results',
              checkedAt: '2026-01-02T00:00:00Z',
            },
          },
        })),
      },
      acp: {
        version: 1,
        groups: {
          'free-private': [],
          'free-public': [],
          'included-private': roster.map((worker) => ({
            id: worker.id,
            name: worker.id,
            efforts: [],
          })),
        },
      },
    },
  };
}

test('createTeam supports non-example-vendor included-private rosters with default effort', async () => {
  const data = realShapedTeamData();
  const capacity = { 'pool-alpha': 10, 'pool-beta': 10, 'pool-gamma': 10 };
  for (const [intent, trace] of [
    ['simple', ['team']],
    ['research', ['team', 'research']],
    ['change', ['team', 'writer', 'test', 'reviewer']],
  ] as const) {
    const seen: string[] = [];
    const team = createTeam(data, { group: 'included-private', capacity, now: () => NOW });
    const io = makeIo(scriptFor(intent), {
      team: (worker) => seen.push(worker.id),
      research: (worker) => seen.push(worker.id),
      writer: (worker) => seen.push(worker.id),
      reviewer: (worker) => seen.push(worker.id),
    });
    const outcome = await team.run(intent, io);
    assert.equal(outcome.status, 'done');
    assert.deepEqual(outcome.trace, [...trace]);
    assert.ok(seen.every((id) => !id.startsWith('example-vendor/')));
  }
});

test('parseTeamRoster accepts valid real-shaped rosters and rejects extra fields, duplicates, and malformed IDs', () => {
  const { roster } = realShapedTeamData();
  const parsed = parseTeamRoster({ version: 1, workers: roster });
  assert.deepEqual(parsed, roster);

  assert.throws(() => parseTeamRoster({ version: 2, workers: roster }), InputError);
  assert.throws(() => parseTeamRoster({ version: 1, workers: [] }), InputError);
  assert.throws(() => parseTeamRoster({ version: 1, workers: roster, extra: true }), InputError);
  assert.throws(
    () => parseTeamRoster({ version: 1, workers: [{ ...roster[0], trials: { lead: { passed: 1, total: 1 } } }] }),
    InputError,
  );
  assert.throws(
    () => parseTeamRoster({ version: 1, workers: [roster[0], { ...roster[0], agent: 'research' }] }),
    InputError,
  );
  for (const badId of ['no-slash', 'bad vendor/m', 'vendor/', 'vendor/m\n']) {
    assert.throws(
      () => parseTeamRoster({ version: 1, workers: [{ ...roster[0], id: badId }] }),
      InputError,
      `expected rejection for ${JSON.stringify(badId)}`,
    );
  }
});

test('createTeamGate enforces loopback exact slots, single use, body limit, and stats', async () => {
  const gate = await createTeamGate(0);
  try {
    assert.ok(gate.port >= 1024 && gate.port <= 65535);
    const url = `http://127.0.0.1:${gate.port}/team/authorize`;
    const post = (body: string, target = url, method = 'POST') => fetch(target, {
      method,
      body: method === 'GET' ? undefined : body,
      redirect: 'error',
    });

    // Disarmed denial.
    const disarmed = await post(JSON.stringify({ sessionID: 's1', agent: 'writer', id: 'beta-vendor/writer-a', effort: 'default' }));
    assert.equal(disarmed.status, 403);

    let budget = 1;
    gate.arm({
      sessionID: 's1',
      agent: 'writer',
      id: 'beta-vendor/writer-a',
      effort: 'default',
      authorize: () => {
        if (budget <= 0) return false;
        budget -= 1;
        return true;
      },
    });
    assert.throws(
      () => gate.arm({ sessionID: 's2', agent: 'writer', id: 'beta-vendor/writer-a', effort: 'default', authorize: () => true }),
      InputError,
    );

    // Exact match returns 204 once, second call hits exhausted budget -> 403.
    const ok = await post(JSON.stringify({ sessionID: 's1', agent: 'writer', id: 'beta-vendor/writer-a', effort: 'default' }));
    assert.equal(ok.status, 204);
    const exhausted = await post(JSON.stringify({ sessionID: 's1', agent: 'writer', id: 'beta-vendor/writer-a', effort: 'default' }));
    assert.equal(exhausted.status, 403);

    // Mismatched fields -> denied.
    for (const payload of [
      { sessionID: 'other', agent: 'writer', id: 'beta-vendor/writer-a', effort: 'default' },
      { sessionID: 's1', agent: 'reviewer', id: 'beta-vendor/writer-a', effort: 'default' },
      { sessionID: 's1', agent: 'writer', id: 'alpha-vendor/lead-a', effort: 'default' },
      { sessionID: 's1', agent: 'writer', id: 'beta-vendor/writer-a', effort: 'high' },
    ]) {
      assert.equal((await post(JSON.stringify(payload))).status, 403);
    }

    // Wrong method, wrong path, malformed JSON, and oversized body -> malformed.
    assert.equal((await post('', url, 'GET')).status, 403);
    assert.equal((await post('{}', `http://127.0.0.1:${gate.port}/other`)).status, 403);
    assert.equal((await post('{not-json')).status, 403);
    assert.equal((await post(JSON.stringify({ pad: 'x'.repeat(5000) }))).status, 403);

    gate.disarm();
    assert.throws(
      () => gate.arm({ sessionID: 's1', agent: 'writer', id: 'beta-vendor/writer-a', effort: 'default', authorize: () => true }),
      InputError,
    );
    assert.throws(
      () => gate.arm({ sessionID: 's-ctrl', agent: 'writer', id: 'beta-vendor/writer-a', effort: 'medium\n', authorize: () => true }),
      InputError,
    );
    gate.arm({
      sessionID: 's-throw',
      agent: 'writer',
      id: 'beta-vendor/writer-a',
      effort: 'default',
      authorize: () => {
        throw new Error('boom');
      },
    });
    assert.equal(
      (await post(JSON.stringify({ sessionID: 's-throw', agent: 'writer', id: 'beta-vendor/writer-a', effort: 'default' }))).status,
      403,
    );
    gate.disarm();
    assert.deepEqual(gate.stats(), { granted: 1, denied: 7, malformed: 4 });
  } finally {
    await gate.close();
  }

  assert.throws(
    () => gate.arm({ sessionID: 's3', agent: 'team', id: 'alpha-vendor/lead-a', effort: 'default', authorize: () => true }),
    InputError,
  );
  await assert.rejects(() => createTeamGate(80), InputError);
});
