import { InputError } from '../adapters/public.ts';
import { key, rankingDateNs, type parseRanking } from '../adapters/ranking.ts';
import {
  CHECKS,
  ROLES,
  type Evidence,
  type Filters,
  type Group,
  type Price,
  type Result,
  type Role,
  type Status,
} from './types.ts';
import { INVENTORY_GROUPS } from '../adapters/public.ts';

export type Confidence = 'none' | 'high' | 'medium' | 'low';

export type RoleAssessment = {
  status: Status;
  reasons: string[];
  result: Result | null;
  confidence: Confidence;
};

export type RankRow = {
  group: Group;
  id: string;
  access: 'unverified';
  provider: string;
  price: Price | null;
  version?: string;
  effort?: string;
  source?: string;
  checkedAt?: string;
  expiresAt?: string;
  roles: Partial<Record<Role, RoleAssessment>>;
};

export type PickRow = {
  group: Group;
  id: string;
  role: Role;
  rank: number;
  label: string;
};

export type RankSummary = {
  rows: number;
  groups: Record<Group, number>;
  prices: Record<Price['kind'] | 'missing', number>;
  roles: Record<Role, Record<Status, number>>;
};

export type RankOutput = {
  roles: Role[];
  rows: RankRow[];
  picks: PickRow[];
  summary: RankSummary;
};

type RankingData = ReturnType<typeof parseRanking>;

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function groupOrder(group: Group): number {
  return INVENTORY_GROUPS.indexOf(group);
}

const FREE_ROUTER_ALIAS =
  /(?:^|\/)openrouter\/free(?:$|[:/])|(?:^|[^a-z0-9])free[-_]?router(?:$|[^a-z0-9])/;

function isAliasBlocked(id: string): boolean {
  const lower = id.toLowerCase();
  if (FREE_ROUTER_ALIAS.test(lower)) return true;
  return lower
    .split(/[^a-z0-9]+/)
    .some((token) => token === 'auto' || token === 'latest');
}

function confidenceFor(result: Result | null): Confidence {
  if (result === null) return 'none';
  if (result.kind === 'coding-agent') return 'high';
  if (result.kind === 'role') return 'medium';
  return 'low';
}

function resultDate(result: Result): bigint {
  return rankingDateNs(result.checkedAt);
}

function assessRole(
  role: Role,
  price: Price | null,
  evidence: Evidence | undefined,
  publicBlocked: boolean,
  aliasBlocked: boolean,
  nowNs: bigint,
): RoleAssessment {
  const blockers: string[] = [];
  const gaps: string[] = [];
  const result = evidence?.roles[role] ?? null;

  if (aliasBlocked) blockers.push('model.alias.auto-or-latest');
  if (publicBlocked) blockers.push('access.public-clearance-required');

  if (price === null) {
    gaps.push('price.missing');
  } else {
    if (price.kind === 'nonzero') blockers.push('price.nonzero-list-price');
    if (price.kind === 'uncertain') blockers.push('price.uncertain-list-price');
    if (price.kind === 'conflict') blockers.push('price.conflicting-rates');
    if (price.kind === 'incomplete') gaps.push('price.request-rate-incomplete');
    if (rankingDateNs(price.checkedAt) > nowNs) blockers.push('price.checked-at-future');
  }

  if (evidence === undefined) {
    gaps.push('evidence.missing');
    for (const check of CHECKS) gaps.push(`check.${check}.missing`);
    gaps.push('evidence.source.missing', 'evidence.checked-at.missing', 'evidence.expires-at.missing');
    gaps.push('evidence.version.missing', 'evidence.effort.missing', `role.${role}.result.missing`);
  } else {
    for (const check of CHECKS) {
      const value = evidence.checks[check];
      if (value === false) blockers.push(`check.${check}.false`);
      if (value === undefined) gaps.push(`check.${check}.missing`);
    }

    if (evidence.source === undefined) gaps.push('evidence.source.missing');
    if (evidence.version === undefined) gaps.push('evidence.version.missing');
    if (evidence.effort === undefined) gaps.push('evidence.effort.missing');
    if (evidence.expiresAt === undefined) {
      gaps.push('evidence.expires-at.missing');
    } else if (rankingDateNs(evidence.expiresAt) <= nowNs) {
      blockers.push('evidence.expired');
    }

    if (evidence.checkedAt === undefined) {
      gaps.push('evidence.checked-at.missing');
    } else {
      const evidenceAt = rankingDateNs(evidence.checkedAt);
      if (evidenceAt > nowNs) blockers.push('evidence.checked-at-future');
      if (price !== null && evidenceAt < rankingDateNs(price.checkedAt)) gaps.push('evidence.stale-before-price');
      if (result !== null && evidenceAt < resultDate(result)) gaps.push('evidence.stale-before-result');
    }

    if (result === null) {
      gaps.push(`role.${role}.result.missing`);
    } else {
      if (resultDate(result) > nowNs) blockers.push(`role.${role}.result-future`);
      if (result.passed === 0) blockers.push(`role.${role}.zero-passes`);
    }
  }

  const status: Status = blockers.length > 0 ? 'blocked' : gaps.length > 0 ? 'research' : 'qualified';
  return {
    status,
    reasons: status === 'blocked' ? [...blockers, ...gaps] : status === 'research' ? gaps : [],
    result,
    confidence: confidenceFor(result),
  };
}

function sortListings(data: RankingData) {
  return [...data.listings].sort((left, right) => {
    const groups = groupOrder(left.group) - groupOrder(right.group);
    return groups !== 0 ? groups : compareText(left.id, right.id);
  });
}

function kindPriority(kind: Result['kind']): number {
  if (kind === 'coding-agent') return 0;
  if (kind === 'role') return 1;
  return 2;
}

function buildPicks(rows: readonly RankRow[], roles: readonly Role[]): PickRow[] {
  const picks: PickRow[] = [];
  for (const group of INVENTORY_GROUPS) {
    for (const role of roles) {
      const candidates = rows
        .filter((row) => row.group === group && row.roles[role]?.status === 'qualified')
        .sort((left, right) => {
          const leftResult = left.roles[role]?.result;
          const rightResult = right.roles[role]?.result;
          if (leftResult === null || leftResult === undefined || rightResult === null || rightResult === undefined) {
            return compareText(left.id, right.id);
          }
          const kinds = kindPriority(leftResult.kind) - kindPriority(rightResult.kind);
          if (kinds !== 0) return kinds;
          const fractions = rightResult.passed * leftResult.total - leftResult.passed * rightResult.total;
          if (fractions !== 0) return fractions;
          const totals = rightResult.total - leftResult.total;
          if (totals !== 0) return totals;
          return compareText(left.id, right.id);
        })
        .slice(0, 5);
      candidates.forEach((row, index) => {
        const rank = index + 1;
        picks.push({
          group,
          id: row.id,
          role,
          rank,
          label: `${String(rank).padStart(2, '0')} ${role[0]?.toUpperCase() ?? ''}${role.slice(1)}: ${row.id}`,
        });
      });
    }
  }
  return picks;
}

function emptySummary(): RankSummary {
  return {
    rows: 0,
    groups: { 'free-private': 0, 'free-public': 0, 'included-private': 0 },
    prices: { nonzero: 0, uncertain: 0, conflict: 0, incomplete: 0, zero: 0, missing: 0 },
    roles: {
      lead: { blocked: 0, research: 0, qualified: 0 },
      coder: { blocked: 0, research: 0, qualified: 0 },
      reviewer: { blocked: 0, research: 0, qualified: 0 },
    },
  };
}

function summarize(rows: readonly RankRow[], roles: readonly Role[]): RankSummary {
  const summary = emptySummary();
  summary.rows = rows.length;
  for (const row of rows) {
    summary.groups[row.group] += 1;
    summary.prices[row.price?.kind ?? 'missing'] += 1;
    for (const role of roles) {
      const assessment = row.roles[role];
      if (assessment !== undefined) summary.roles[role][assessment.status] += 1;
    }
  }
  return summary;
}

function toNowNs(now: number | bigint): bigint {
  if (typeof now === 'bigint') return now;
  if (!Number.isFinite(now)) throw new InputError();
  return BigInt(Math.trunc(now)) * 1_000_000n;
}

export function rank(data: RankingData, filters: Filters = {}, now: number | bigint = Date.now()): RankOutput {
  const nowNs = toNowNs(now);
  const roles: Role[] = filters.role === undefined ? [...ROLES] : [filters.role];
  const rows: RankRow[] = [];

  for (const listing of sortListings(data)) {
    if (filters.id !== undefined && !listing.id.includes(filters.id)) continue;
    const provider = listing.id.split('/')[0] ?? '';
    if (filters.provider !== undefined && provider !== filters.provider) continue;
    if (filters.group !== undefined && listing.group !== filters.group) continue;

    const joined = key(listing);
    const price = data.prices.get(joined) ?? null;
    const evidence = data.evidence.get(joined);
    const aliasBlocked = isAliasBlocked(listing.id);
    const publicBlocked = listing.group === 'free-public' && filters.publicCleared !== true;

    const assessments: RankRow['roles'] = {};
    for (const role of roles) {
      assessments[role] = assessRole(role, price, evidence, publicBlocked, aliasBlocked, nowNs);
    }

    const row: RankRow = {
      group: listing.group,
      id: listing.id,
      access: listing.access,
      provider,
      price,
      roles: assessments,
    };
    if (evidence?.version !== undefined) row.version = evidence.version;
    if (evidence?.effort !== undefined) row.effort = evidence.effort;
    if (evidence?.source !== undefined) row.source = evidence.source;
    if (evidence?.checkedAt !== undefined) row.checkedAt = evidence.checkedAt;
    if (evidence?.expiresAt !== undefined) row.expiresAt = evidence.expiresAt;

    if (filters.status !== undefined) {
      for (const role of roles) {
        if (row.roles[role]?.status !== filters.status) delete row.roles[role];
      }
      if (roles.every((role) => row.roles[role] === undefined)) continue;
    }
    rows.push(row);
  }

  return {
    roles,
    rows,
    picks: buildPicks(rows, roles),
    summary: summarize(rows, roles),
  };
}
