import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import {
  cleanRequiredString,
  expectArray,
  expectRecord,
  INVENTORY_GROUPS,
  InputError,
  validInventoryId,
} from '../adapters/public.ts';
import { key, parseRanking } from '../adapters/ranking.ts';
import { rank } from './rank.ts';
import { projectProfiles, type ProjectionInputs } from './setup.ts';
import { CHECKS, type Group, type Role } from './types.ts';

export type Intent = 'simple' | 'research' | 'change';
export type Agent = 'team' | 'research' | 'writer' | 'reviewer';
export type Worker = {
  agent: Agent;
  group: Group;
  id: string;
  version: string;
  effort: string;
  family: string;
  pool: string;
};
export type TurnResult =
  | 'answer'
  | 'research'
  | 'change'
  | 'found'
  | 'written'
  | 'approve'
  | 'block'
  | 'throttled'
  | 'failed';
export type TeamIO = {
  turn(worker: Worker, authorize: () => boolean, signal: AbortSignal): Promise<TurnResult>;
  test(signal: AbortSignal): Promise<boolean>;
};
export type RunOutcome = {
  status: 'done' | 'stopped';
  reason: string;
  trace: (Agent | 'test')[];
};

export type TeamData = { inputs: ProjectionInputs; roster: Worker[] };
export type TeamGateSlot = {
  sessionID: string;
  agent: Agent | 'build' | 'plan';
  id: string;
  effort: string;
  authorize: () => boolean;
};
export type TeamGateStats = { granted: number; denied: number; malformed: number };
export type TeamGate = {
  readonly port: number;
  arm(slot: TeamGateSlot): void;
  disarm(): void;
  stats(): TeamGateStats;
  close(): Promise<void>;
};

const AGENTS: readonly Agent[] = ['team', 'research', 'writer', 'reviewer'];
const GATE_AGENTS: readonly (Agent | 'build' | 'plan')[] = ['team', 'research', 'writer', 'reviewer', 'build', 'plan'];
const ROSTER_KEYS = 'agent,effort,family,group,id,pool,version';
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;
const MAX_GATE_BODY_BYTES = 4096;
const INTENTS: readonly Intent[] = ['simple', 'research', 'change'];
const EXAMPLE_PREFIX = 'example-vendor/';
const COOLDOWN_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 10_000;

// The team lead decides; research also reads through a lead-qualified worker.
const REQUIRED_ROLE: Record<Agent, Role> = {
  team: 'lead',
  research: 'lead',
  writer: 'coder',
  reviewer: 'reviewer',
};

// team answers once; specialists may use one tool call plus one final answer.
const TURN_BUDGET: Record<Agent, number> = {
  team: 1,
  research: 2,
  writer: 2,
  reviewer: 2,
};

function fail(): never {
  throw new InputError();
}

function cleanString(value: unknown): string {
  if (typeof value !== 'string') fail();
  return cleanRequiredString({ value }, 'value');
}

function cleanTrial(value: unknown): { passed: number; total: number } {
  const row = expectRecord(value);
  const { passed, total } = row;
  if (
    typeof passed !== 'number' ||
    typeof total !== 'number' ||
    !Number.isSafeInteger(passed) ||
    !Number.isSafeInteger(total) ||
    passed < 1 ||
    total < 1 ||
    passed > total ||
    total > 1_000_000
  ) {
    fail();
  }
  return { passed, total };
}

export function parseWorker(raw: unknown): Worker {
  const row = expectRecord(raw);
  const { agent, group, id } = row;
  if (typeof agent !== 'string' || !AGENTS.includes(agent as Agent)) fail();
  if (typeof group !== 'string' || !INVENTORY_GROUPS.includes(group as Group)) fail();
  if (typeof id !== 'string' || !validInventoryId(id)) fail();
  return {
    agent: agent as Agent,
    group: group as Group,
    id,
    version: cleanString(row.version),
    effort: cleanString(row.effort),
    family: cleanString(row.family),
    pool: cleanString(row.pool),
  };
}

export function parseTeamRoster(raw: unknown): Worker[] {
  const root = expectRecord(raw);
  if (Object.keys(root).sort().join(',') !== 'version,workers') fail();
  if (root.version !== 1) fail();
  const seenIds = new Set<string>();
  const workers = expectArray(root.workers).map((entry) => {
    const row = expectRecord(entry);
    if (Object.keys(row).sort().join(',') !== ROSTER_KEYS) fail();
    const worker = parseWorker(row);
    if (seenIds.has(worker.id)) fail();
    seenIds.add(worker.id);
    return worker;
  });
  if (workers.length === 0) fail();
  return workers;
}

type RosterEntry = { worker: Worker; trial: { passed: number; total: number } };

function parseRosterEntry(raw: unknown): RosterEntry {
  const worker = parseWorker(raw);
  if (!worker.id.startsWith(EXAMPLE_PREFIX)) fail();
  const trials = expectRecord(expectRecord(raw).trials);
  // Only the trial for the worker's own required role is read; anything else
  // in the file is ignored rather than interpreted.
  const trial = cleanTrial(trials[REQUIRED_ROLE[worker.agent]]);
  return { worker, trial };
}

function emptyGroupLists<T>(): Record<Group, T[]> {
  return { 'free-private': [], 'free-public': [], 'included-private': [] };
}

function buildInputs(entries: readonly RosterEntry[]): ProjectionInputs {
  const seen = new Set<string>();
  const listings: { group: Group; id: string; access: 'unverified' }[] = [];
  const inventoryGroups: Record<Group, string[]> = emptyGroupLists();
  const acpGroups: Record<Group, { id: string; name: string; efforts: string[] }[]> = emptyGroupLists();
  const priceRows: unknown[] = [];
  const evidenceRows: unknown[] = [];

  for (const { worker, trial } of entries) {
    const joined = key({ group: worker.group, id: worker.id });
    if (seen.has(joined)) fail();
    seen.add(joined);

    listings.push({ group: worker.group, id: worker.id, access: 'unverified' });
    inventoryGroups[worker.group].push(worker.id);
    acpGroups[worker.group].push({
      id: worker.id,
      name: `Example Vendor / ${worker.id.split('/').at(-1) ?? worker.id}`,
      efforts: [worker.effort],
    });
    priceRows.push({
      group: worker.group,
      id: worker.id,
      source: 'https://example.com/pricing/team',
      classification: 'zero listed text rates',
      input: '0',
      output: '0',
      request: '0',
    });

    const role = REQUIRED_ROLE[worker.agent];
    evidenceRows.push({
      group: worker.group,
      id: worker.id,
      version: worker.version,
      effort: worker.effort,
      source: 'https://example.com/evidence/team',
      checkedAt: '2026-01-03T00:00:00Z',
      expiresAt: '2099-01-01T00:00:00Z',
      checks: Object.fromEntries(CHECKS.map((check) => [check, true])),
      roles: {
        [role]: {
          kind: 'synthetic',
          passed: trial.passed,
          total: trial.total,
          source: `https://example.com/results/team-${role}`,
          checkedAt: '2026-01-02T00:00:00Z',
        },
      },
    });
  }

  return {
    catalog: { items: [], selectedPlanIds: [], listings },
    inventory: { version: 1, groups: inventoryGroups },
    prices: { checkedAt: '2026-01-01T00:00:00Z', scope: 'synthetic team text rates', rows: priceRows },
    evidence: { version: 1, rows: evidenceRows },
    acp: { version: 1, groups: acpGroups },
  };
}

export function teamInputs(): { inputs: ProjectionInputs; roster: Worker[] } {
  const path = fileURLToPath(new URL('../examples/team.example.json', import.meta.url));
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    fail();
  }
  const root = expectRecord(parsed);
  if (root.version !== 1) fail();
  const entries = expectArray(root.workers).map(parseRosterEntry);
  if (entries.length === 0) fail();
  return { inputs: buildInputs(entries), roster: entries.map((entry) => entry.worker) };
}

function parseTeamData(data: unknown): { inputs: ProjectionInputs; roster: Worker[] } {
  const root = expectRecord(data);
  if (Object.keys(root).sort().join(',') !== 'inputs,roster') fail();
  const roster = expectArray(root.roster).map(parseWorker);
  if (roster.length === 0) fail();
  return { inputs: expectRecord(root.inputs) as ProjectionInputs, roster };
}

// One eligibility snapshot at a single timestamp: profile blockers reject the
// whole group, and exact qualified pick ranks key by id joined on the
// worker's role, version, effort, and group.
type Eligibility = {
  choice: Map<string, { version: string; effort: string }>;
  rankFor: (worker: Worker) => number | null;
};

export function createTeam(
  data: TeamData,
  options: {
    group: Group;
    publicCleared?: boolean;
    capacity: Record<string, number>;
    now?: () => number;
    timeoutMs?: number;
  },
): { run(intent: Intent, io: TeamIO): Promise<RunOutcome> } {
  const { inputs, roster } = parseTeamData(data);
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) fail();
  if (!INVENTORY_GROUPS.includes(options.group)) fail();

  const rosterPools = new Set(roster.map((worker) => worker.pool));
  const remaining = new Map<string, number>();
  for (const [pool, amount] of Object.entries(expectRecord(options.capacity))) {
    if (!rosterPools.has(pool)) fail();
    if (typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount < 0) fail();
    remaining.set(pool, amount);
  }

  function eligible(): Eligibility | null {
    const at = now();
    let profiles;
    let ranked;
    try {
      profiles = projectProfiles(inputs, { publicCleared: options.publicCleared }, at);
      ranked = rank(parseRanking(inputs.catalog, inputs.prices, inputs.evidence), { publicCleared: options.publicCleared }, at);
    } catch {
      return null;
    }
    const profile = profiles.find((entry) => entry.group === options.group);
    if (profile === undefined || profile.blockers.length > 0) return null;

    const roleRanks = new Map(
      ranked.picks
        .filter((pick) => pick.group === options.group)
        .map((pick) => [JSON.stringify([pick.role, pick.id]), pick.rank]),
    );
    return {
      choice: new Map(profile.choices.map((choice) => [choice.id, { version: choice.version, effort: choice.effort }])),
      rankFor(worker: Worker): number | null {
        if (worker.group !== options.group) return null;
        const choice = this.choice.get(worker.id);
        if (choice === undefined || choice.version !== worker.version || choice.effort !== worker.effort) return null;
        return roleRanks.get(JSON.stringify([REQUIRED_ROLE[worker.agent], worker.id])) ?? null;
      },
    };
  }

  const initial = eligible();
  if (initial === null) fail();

  // Roster metadata must exactly join the projection, stay inside the team
  // group, and keep the reviewer's family independent of writer and lead.
  const seenIds = new Set<string>();
  const leadFamilies = new Set<string>();
  const reviewerFamilies = new Set<string>();
  for (const worker of roster) {
    if (worker.group !== options.group) fail();
    if (seenIds.has(worker.id)) fail();
    seenIds.add(worker.id);
    if (initial.rankFor(worker) === null) fail();
    if (worker.agent === 'reviewer') reviewerFamilies.add(worker.family);
    else leadFamilies.add(worker.family);
  }
  for (const family of reviewerFamilies) {
    if (leadFamilies.has(family)) fail();
  }

  const cooldowns = new Map<string, number>();
  let active = false;

  function frozen(pool: string): boolean {
    return (cooldowns.get(pool) ?? 0) > now();
  }

  async function run(intent: Intent, io: TeamIO): Promise<RunOutcome> {
    if (!INTENTS.includes(intent)) fail();
    if (active) throw new Error('team run already active');
    active = true;
    const trace: (Agent | 'test')[] = [];
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const stop = (reason: string): RunOutcome => ({ status: 'stopped', reason, trace: [...trace] });

    try {
      if (typeof io?.turn !== 'function' || (intent === 'change' && typeof io.test !== 'function')) {
        return stop('io-invalid');
      }

      // Plan the whole intent up front at one snapshot: pick workers and
      // group budgets by pool, including shared use, before any request.
      const snapshot = eligible();
      if (snapshot === null) return stop('stale-data');
      const agents: Agent[] =
        intent === 'simple' ? ['team'] : intent === 'research' ? ['team', 'research'] : ['team', 'writer', 'reviewer'];
      const plannedUse = new Map<string, number>();
      const selected = new Map<Agent, Worker>();
      let reassigned = false;
      for (const agent of agents) {
        const candidates = roster
          .filter((worker) => worker.agent === agent)
          .map((worker) => ({ worker, order: snapshot.rankFor(worker) ?? Number.MAX_SAFE_INTEGER }))
          .sort((left, right) => left.order - right.order || (left.worker.id < right.worker.id ? -1 : 1))
          .map((entry) => entry.worker);
        let chosen: Worker | null = null;
        for (const [index, candidate] of candidates.slice(0, 2).entries()) {
          const usable = snapshot.rankFor(candidate) !== null &&
            !frozen(candidate.pool) &&
            (remaining.get(candidate.pool) ?? 0) - (plannedUse.get(candidate.pool) ?? 0) >= TURN_BUDGET[agent];
          if (!usable) continue;
          if (index > 0) {
            if (reassigned) break; // one reassignment total per run
            reassigned = true;
          }
          chosen = candidate;
          break;
        }
        if (chosen === null) return stop('no-eligible-worker');
        plannedUse.set(chosen.pool, (plannedUse.get(chosen.pool) ?? 0) + TURN_BUDGET[agent]);
        selected.set(agent, chosen);
      }

      function makeAuthorize(worker: Worker): { authorize: () => boolean; close: () => void; used: () => number } {
        const budget = TURN_BUDGET[worker.agent];
        let open = true;
        let used = 0;
        return {
          authorize(): boolean {
            if (!open || controller.signal.aborted) return false;
            if (used >= budget || frozen(worker.pool) || (remaining.get(worker.pool) ?? 0) <= 0) return false;
            const current = eligible();
            if (current === null || current.rankFor(worker) === null) return false;
            if (worker.agent === 'writer' && used === 0) {
              // The writer must not start an edit the selected reviewer can no
              // longer judge; reassignment after work starts is forbidden.
              const reviewer = selected.get('reviewer');
              if (reviewer === undefined || current.rankFor(reviewer) === null || frozen(reviewer.pool)) return false;
            }
            remaining.set(worker.pool, (remaining.get(worker.pool) ?? 0) - 1);
            used += 1;
            return true;
          },
          close(): void {
            open = false;
          },
          used(): number {
            return used;
          },
        };
      }

      const TIMEOUT = Symbol('timeout');
      const onAbort = new Promise<typeof TIMEOUT>((resolve) => {
        if (controller.signal.aborted) resolve(TIMEOUT);
        else controller.signal.addEventListener('abort', () => resolve(TIMEOUT), { once: true });
      });

      type Step = { outcome: 'advance' } | { outcome: 'stop'; reason: string };

      async function stepTurn(worker: Worker, expected: TurnResult): Promise<Step> {
        const auth = makeAuthorize(worker);
        let result: TurnResult | typeof TIMEOUT;
        let errored = false;
        try {
          result = await Promise.race([
            io.turn(Object.freeze({ ...worker }), auth.authorize, controller.signal),
            onAbort,
          ]);
        } catch {
          errored = true;
          result = 'failed';
        } finally {
          auth.close();
        }
        if (timedOut || result === TIMEOUT) return { outcome: 'stop', reason: 'timeout' };
        if (errored) return { outcome: 'stop', reason: 'io-error' };
        if (result === 'throttled') {
          cooldowns.set(worker.pool, now() + COOLDOWN_MS);
          return { outcome: 'stop', reason: 'throttled' };
        }
        if (result === 'failed') return { outcome: 'stop', reason: 'worker-failed' };
        if (result === 'block') {
          return { outcome: 'stop', reason: worker.agent === 'reviewer' ? 'review-blocked' : 'invalid-result' };
        }
        if (result !== expected) {
          return { outcome: 'stop', reason: worker.agent === 'team' ? 'invalid-decision' : 'invalid-result' };
        }
        if (auth.used() === 0) return { outcome: 'stop', reason: 'unauthorized-result' };
        trace.push(worker.agent);
        return { outcome: 'advance' };
      }

      const expectedDecision: TurnResult = intent === 'simple' ? 'answer' : intent === 'research' ? 'research' : 'change';
      const decision = await stepTurn(selected.get('team') as Worker, expectedDecision);
      if (decision.outcome === 'stop') return stop(decision.reason);
      if (intent === 'simple') return { status: 'done', reason: 'complete', trace: [...trace] };

      if (intent === 'research') {
        const step = await stepTurn(selected.get('research') as Worker, 'found');
        if (step.outcome === 'stop') return stop(step.reason);
        return { status: 'done', reason: 'complete', trace: [...trace] };
      }

      const written = await stepTurn(selected.get('writer') as Worker, 'written');
      if (written.outcome === 'stop') return stop(written.reason);

      let testResult: boolean | typeof TIMEOUT;
      let testErrored = false;
      try {
        testResult = await Promise.race([io.test(controller.signal), onAbort]);
      } catch {
        testErrored = true;
        testResult = false;
      }
      if (timedOut || testResult === TIMEOUT) return stop('timeout');
      if (testErrored) return stop('io-error');
      if (testResult !== true) return stop('test-failed');
      trace.push('test');

      const verdict = await stepTurn(selected.get('reviewer') as Worker, 'approve');
      if (verdict.outcome === 'stop') return stop(verdict.reason);
      return { status: 'done', reason: 'complete', trace: [...trace] };
    } finally {
      clearTimeout(timer);
      active = false;
    }
  }

  return { run };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function createTeamGate(port = 0): Promise<TeamGate> {
  if (port !== 0 && (!Number.isInteger(port) || port < 1024 || port > 65535)) fail();

  let activeSlot: TeamGateSlot | null = null;
  let closed = false;
  let granted = 0;
  let denied = 0;
  let malformed = 0;
  const seenSessions = new Set<string>();

  const server: Server = createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/team/authorize') {
      malformed += 1;
      res.writeHead(403).end();
      return;
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let finished = false;

    const finish = (status: number): void => {
      if (finished) return;
      finished = true;
      res.writeHead(status).end();
    };

    req.on('data', (chunk: Buffer) => {
      if (finished) return;
      totalBytes += chunk.length;
      if (totalBytes > MAX_GATE_BODY_BYTES) {
        malformed += 1;
        chunks.length = 0;
        finished = true;
        res.once('finish', () => {
          req.destroy();
        });
        res.writeHead(403, { Connection: 'close' }).end();
        return;
      }
      chunks.push(chunk);
    });

    req.on('error', () => {
      if (!finished) {
        malformed += 1;
        finish(403);
      }
    });

    req.on('end', () => {
      if (finished) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
      } catch {
        malformed += 1;
        finish(403);
        return;
      }
      if (
        !isPlainRecord(parsed) ||
        typeof parsed.sessionID !== 'string' ||
        typeof parsed.agent !== 'string' ||
        typeof parsed.id !== 'string' ||
        typeof parsed.effort !== 'string'
      ) {
        malformed += 1;
        finish(403);
        return;
      }
      if (
        activeSlot !== null &&
        parsed.sessionID === activeSlot.sessionID &&
        parsed.agent === activeSlot.agent &&
        parsed.id === activeSlot.id &&
        parsed.effort === activeSlot.effort
      ) {
        let allowed = false;
        try {
          allowed = activeSlot.authorize() === true;
        } catch {
          allowed = false;
        }
        if (allowed) {
          granted += 1;
          finish(204);
          return;
        }
      }
      denied += 1;
      finish(403);
    });
  });

  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') {
    server.close();
    fail();
  }
  const boundPort = address.port;

  return {
    get port(): number {
      return boundPort;
    },
    arm(slot: TeamGateSlot): void {
      if (closed || activeSlot !== null) fail();
      if (
        !isPlainRecord(slot) ||
        typeof slot.sessionID !== 'string' ||
        slot.sessionID.length === 0 ||
        !GATE_AGENTS.includes(slot.agent) ||
        typeof slot.id !== 'string' ||
        !validInventoryId(slot.id) ||
        typeof slot.effort !== 'string' ||
        slot.effort.trim().length === 0 ||
        CONTROL_CHARS.test(slot.effort) ||
        typeof slot.authorize !== 'function'
      ) {
        fail();
      }
      if (seenSessions.has(slot.sessionID)) fail();
      seenSessions.add(slot.sessionID);
      activeSlot = { ...slot };
    },
    disarm(): void {
      activeSlot = null;
    },
    stats(): TeamGateStats {
      return { granted, denied, malformed };
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      activeSlot = null;
      const closing = once(server, 'close');
      server.close();
      await closing;
    },
  };
}
