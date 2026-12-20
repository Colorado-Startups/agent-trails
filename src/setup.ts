import { parseAcp, type Observed } from '../adapters/acp.ts';
import { INVENTORY_GROUPS, InputError, parseInventory } from '../adapters/public.ts';
import { key, parseRanking } from '../adapters/ranking.ts';
import { rank, type PickRow, type RankRow } from './rank.ts';
import { ROLES, type Group, type Listing, type Role } from './types.ts';

export type Choice = { id: string; label: string; effort: string; version: string };
export type Profile = { group: Group; choices: Choice[]; defaultId: string | null; blockers: string[] };

export type ProjectionInputs = {
  catalog: unknown;
  inventory: unknown;
  prices: unknown;
  evidence?: unknown;
  acp?: unknown;
};

export type ProjectionOptions = {
  publicCleared?: boolean;
  full?: boolean;
};

type Candidate = {
  id: string;
  role: Role;
  rank: number | null;
  effort: string;
  version: string;
};

function fail(): never {
  throw new InputError();
}

function exactInputKeys(inputs: ProjectionInputs): void {
  const allowed = ['catalog', 'inventory', 'prices', 'evidence', 'acp'];
  const keys = Object.keys(inputs);
  if (!keys.every((keyName) => allowed.includes(keyName))) fail();
  if (inputs.catalog === undefined || inputs.inventory === undefined || inputs.prices === undefined) fail();
}

function sameIdentitySet(left: readonly Listing[], right: readonly Listing[]): boolean {
  const leftKeys = new Set(left.map((listing) => key(listing)));
  const rightKeys = new Set(right.map((listing) => key(listing)));
  return leftKeys.size === rightKeys.size && [...leftKeys].every((joined) => rightKeys.has(joined));
}

function cap(role: Role): string {
  return `${role[0]?.toUpperCase() ?? ''}${role.slice(1)}`;
}

function candidateFor(row: RankRow, picks: readonly PickRow[], full: boolean): Candidate | null {
  if (row.effort === undefined || row.version === undefined) return null;
  const picked = picks.find((pick) =>
    pick.group === row.group && pick.id === row.id && row.roles[pick.role]?.status === 'qualified',
  );
  const role = picked?.role ?? (full ? ROLES.find((name) => row.roles[name]?.status === 'qualified') : undefined);
  return role === undefined ? null : {
    id: row.id,
    role,
    rank: picked?.rank ?? null,
    effort: row.effort,
    version: row.version,
  };
}

function labelFor(candidate: Candidate, observedName: string | null): string {
  const name = observedName ?? candidate.id;
  const role = cap(candidate.role);
  if (candidate.rank === null) return `${role}: ${name}`;
  return `${String(candidate.rank).padStart(2, '0')} ${role}: ${name}`;
}

function addBlocker(blockers: string[], blocker: string): void {
  if (!blockers.includes(blocker)) blockers.push(blocker);
}

export function projectProfiles(
  inputs: ProjectionInputs,
  options: ProjectionOptions,
  now = Date.now(),
): Profile[] {
  exactInputKeys(inputs);
  const inventoryListings = parseInventory(inputs.inventory);
  const rankingData = parseRanking(inputs.catalog, inputs.prices, inputs.evidence);
  if (!sameIdentitySet(rankingData.listings, inventoryListings)) fail();

  const snapshot = inputs.acp === undefined ? null : parseAcp(inputs.acp);
  const inventoryKeys = new Set(inventoryListings.map((listing) => key(listing)));
  if (snapshot !== null) {
    for (const group of INVENTORY_GROUPS) {
      for (const entry of snapshot.groups[group]) {
        if (!inventoryKeys.has(key({ group, id: entry.id }))) fail();
      }
    }
  }

  const ranked = rank(rankingData, { publicCleared: options.publicCleared }, now);
  const candidatesByKey = new Map<string, Candidate>();
  for (const row of ranked.rows) {
    const candidate = candidateFor(row, ranked.picks, options.full === true);
    if (candidate !== null) candidatesByKey.set(key(row), candidate);
  }

  const profiles: Profile[] = [];
  for (const group of INVENTORY_GROUPS) {
    const blockers: string[] = [];
    const choices: Choice[] = [];
    const choiceMeta = new Map<string, Candidate>();
    let projectionIntegrity = true;

    if (group === 'free-public' && options.publicCleared !== true) {
      addBlocker(blockers, 'access.public-clearance-required');
      projectionIntegrity = false;
    }
    if (snapshot === null) addBlocker(blockers, 'observation.missing');

    const orderedInventory = inventoryListings.filter((listing) => listing.group === group);
    const orderedIds = snapshot === null
      ? orderedInventory.map((listing) => listing.id)
      : snapshot.groups[group].map((entry) => entry.id);
    const observedById = new Map<string, Observed>();
    if (snapshot !== null) {
      for (const entry of snapshot.groups[group]) observedById.set(entry.id, entry);
    }

    let qualifiedInGroup = 0;
    for (const listing of orderedInventory) {
      const candidate = candidatesByKey.get(key(listing));
      if (candidate !== undefined) qualifiedInGroup += 1;
    }
    if (qualifiedInGroup === 0) {
      addBlocker(blockers, 'qualified.none');
      projectionIntegrity = false;
    }

    if (
      snapshot !== null &&
      orderedInventory.some((row) => candidatesByKey.has(key(row)) && !observedById.has(row.id))
    ) {
      addBlocker(blockers, 'observation.qualified-entry-missing');
      projectionIntegrity = false;
    }

    for (const id of orderedIds) {
      const joined = key({ group, id });
      const candidate = candidatesByKey.get(joined);
      if (candidate === undefined) continue;
      const observed = observedById.get(id) ?? null;
      if (
        observed !== null &&
        candidate.effort !== 'default' &&
        !observed.efforts.includes(candidate.effort)
      ) {
        addBlocker(blockers, 'effort.unsupported');
        projectionIntegrity = false;
        continue;
      }
      choices.push({
        id,
        label: labelFor(candidate, observed?.name ?? null),
        effort: candidate.effort,
        version: candidate.version,
      });
      choiceMeta.set(id, candidate);
    }

    let defaultId: string | null = null;
    if (snapshot !== null && projectionIntegrity) {
      for (const role of ['coder', 'lead'] as const) {
        const top = ranked.picks.find((pick) => pick.group === group && pick.role === role && pick.rank === 1);
        if (top !== undefined && choiceMeta.has(top.id)) {
          defaultId = top.id;
          break;
        }
      }
    }
    if (defaultId === null) addBlocker(blockers, 'default.unavailable');

    profiles.push({ group, choices, defaultId, blockers });
  }
  return profiles;
}
