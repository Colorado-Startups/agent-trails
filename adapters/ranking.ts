import {
  cleanHttpsUrl,
  cleanRequiredString,
  expectArray,
  expectRecord,
  INVENTORY_GROUPS,
  InputError,
  isValidCheckedDate,
  validInventoryId,
} from './public.ts';
import { CHECKS, ROLES, type Evidence, type Group, type Identity, type Listing, type Price, type Result, type Role } from '../src/types.ts';

function fail(): never {
  throw new InputError();
}

export function key({ group, id }: Identity): string {
  return `${group}\u0000${id}`;
}

function validGroup(value: unknown): Group {
  if (typeof value !== 'string' || !INVENTORY_GROUPS.includes(value as Group)) fail();
  return value as Group;
}

function validId(value: unknown): string {
  if (typeof value !== 'string' || !validInventoryId(value)) fail();
  return value;
}

function parseListings(catalog: unknown): Listing[] {
  const root = expectRecord(catalog);
  const seenByGroup = new Map<Group, Set<string>>();
  const listings: Listing[] = [];
  for (const raw of expectArray(root.listings)) {
    const row = expectRecord(raw);
    const group = validGroup(row.group);
    const id = validId(row.id);
    if (row.access !== 'unverified') fail();
    const seen = seenByGroup.get(group) ?? new Set<string>();
    if (seen.has(id)) fail();
    seen.add(id);
    seenByGroup.set(group, seen);
    listings.push({ group, id, access: 'unverified' });
  }
  return listings;
}

function hasTimeZone(value: string): boolean {
  return /[Zz]$/.test(value) || /[+-]\d{2}:\d{2}$/.test(value);
}

export function rankingDateMs(value: string): number {
  if (!isValidCheckedDate(value)) fail();
  if (value.includes('T') || value.includes('t')) {
    if (!hasTimeZone(value)) fail();
    const time = Date.parse(value);
    if (!Number.isFinite(time)) fail();
    return time;
  }
  return Date.parse(`${value}T00:00:00Z`);
}

function cleanRankingDate(record: Record<string, unknown>, field: string): string {
  const value = cleanRequiredString(record, field);
  rankingDateMs(value);
  return value;
}

function cleanRankingHttpsUrl(record: Record<string, unknown>, field: string): string {
  const value = cleanHttpsUrl(record, field);
  const url = new URL(value);
  if (url.search || url.hash || value.includes('?') || value.includes('#')) fail();
  return value;
}

const UNSIGNED_DECIMAL = /^(?:\d+(?:\.\d+)?|\.\d+)$/;

type Rate = {
  unknown: boolean;
  positive: boolean;
};

function cleanRate(record: Record<string, unknown>, field: 'input' | 'output' | 'request'): Rate {
  if (!(field in record) || record[field] === undefined || record[field] === null) {
    return { unknown: true, positive: false };
  }
  const raw = record[field];
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0) fail();
    return { unknown: false, positive: raw > 0 };
  }
  if (typeof raw === 'string') {
    if (!UNSIGNED_DECIMAL.test(raw)) fail();
    return { unknown: false, positive: /[1-9]/.test(raw) };
  }
  fail();
}

function parsePriceRows(prices: unknown, catalogKeys: Set<string>): Map<string, Price> {
  const root = expectRecord(prices);
  const snapshotCheckedAt = cleanRankingDate(root, 'checkedAt');
  cleanRequiredString(root, 'scope');
  const rows = expectArray(root.rows);
  const result = new Map<string, Price>();
  for (const raw of rows) {
    const row = expectRecord(raw);
    const group = validGroup(row.group);
    const id = validId(row.id);
    const identity = { group, id };
    const joined = key(identity);
    if (!catalogKeys.has(joined) || result.has(joined)) fail();
    const source = cleanRankingHttpsUrl(row, 'source');
    const classification = cleanRequiredString(row, 'classification');
    const stated = classification === 'zero listed text rates'
      ? 'zero'
      : classification === 'nonzero list price'
        ? 'nonzero'
        : classification === 'uncertain'
          ? 'uncertain'
          : fail();

    const input = cleanRate(row, 'input');
    const output = cleanRate(row, 'output');
    const request = cleanRate(row, 'request');

    let derived: 'nonzero' | 'uncertain' | 'zero';
    if (input.positive || output.positive || request.positive) {
      derived = 'nonzero';
    } else if (input.unknown || output.unknown) {
      derived = 'uncertain';
    } else {
      derived = 'zero';
    }

    let kind: Price['kind'] = derived === stated ? derived : 'conflict';
    if (kind === 'zero' && request.unknown) kind = 'incomplete';
    result.set(joined, { group, id, kind, source, checkedAt: snapshotCheckedAt });
  }
  return result;
}

function cleanOptionalDate(row: Record<string, unknown>, field: 'checkedAt' | 'expiresAt'): string | undefined {
  if (row[field] === undefined) return undefined;
  return cleanRankingDate(row, field);
}

function cleanOptionalString(row: Record<string, unknown>, field: 'version' | 'effort'): string | undefined {
  if (row[field] === undefined) return undefined;
  return cleanRequiredString(row, field);
}

function cleanOptionalSource(row: Record<string, unknown>): string | undefined {
  if (row.source === undefined) return undefined;
  return cleanRankingHttpsUrl(row, 'source');
}

function cleanChecks(value: unknown): Evidence['checks'] {
  if (value === undefined) return {};
  const record = expectRecord(value);
  const checks: Evidence['checks'] = {};
  for (const [name, raw] of Object.entries(record)) {
    if (!CHECKS.includes(name as (typeof CHECKS)[number]) || typeof raw !== 'boolean') fail();
    checks[name as (typeof CHECKS)[number]] = raw;
  }
  return checks;
}

function cleanResult(value: unknown): Result {
  const row = expectRecord(value);
  const kind = row.kind;
  if (kind !== 'coding-agent' && kind !== 'role' && kind !== 'synthetic') fail();
  const passed = row.passed;
  const total = row.total;
  if (
    typeof passed !== 'number' ||
    typeof total !== 'number' ||
    !Number.isInteger(passed) ||
    !Number.isInteger(total) ||
    passed < 0 ||
    total < 1 ||
    total > 1_000_000 ||
    passed > total
  ) {
    fail();
  }
  return {
    kind,
    passed,
    total,
    source: cleanRankingHttpsUrl(row, 'source'),
    checkedAt: cleanRankingDate(row, 'checkedAt'),
  };
}

function cleanRoleResults(value: unknown): Evidence['roles'] {
  if (value === undefined) return {};
  const record = expectRecord(value);
  const roles: Evidence['roles'] = {};
  for (const [name, raw] of Object.entries(record)) {
    if (!ROLES.includes(name as Role)) fail();
    roles[name as Role] = cleanResult(raw);
  }
  return roles;
}

function parseEvidenceRows(evidence: unknown, catalogKeys: Set<string>): Map<string, Evidence> {
  const result = new Map<string, Evidence>();
  if (evidence === undefined) return result;
  const root = expectRecord(evidence);
  if (root.version !== 1) fail();
  for (const raw of expectArray(root.rows)) {
    const row = expectRecord(raw);
    const group = validGroup(row.group);
    const id = validId(row.id);
    const identity = { group, id };
    const joined = key(identity);
    if (!catalogKeys.has(joined) || result.has(joined)) fail();

    const projected: Evidence = {
      group,
      id,
      checks: cleanChecks(row.checks),
      roles: cleanRoleResults(row.roles),
    };
    const version = cleanOptionalString(row, 'version');
    const effort = cleanOptionalString(row, 'effort');
    const source = cleanOptionalSource(row);
    const checkedAt = cleanOptionalDate(row, 'checkedAt');
    const expiresAt = cleanOptionalDate(row, 'expiresAt');
    if (version !== undefined) projected.version = version;
    if (effort !== undefined) projected.effort = effort;
    if (source !== undefined) projected.source = source;
    if (checkedAt !== undefined) projected.checkedAt = checkedAt;
    if (expiresAt !== undefined) projected.expiresAt = expiresAt;
    result.set(joined, projected);
  }
  return result;
}

export function parseRanking(
  catalog: unknown,
  prices: unknown,
  evidence?: unknown,
): { listings: Listing[]; prices: Map<string, Price>; evidence: Map<string, Evidence> } {
  const listings = parseListings(catalog);
  const catalogKeys = new Set(listings.map((listing) => key(listing)));
  return {
    listings,
    prices: parsePriceRows(prices, catalogKeys),
    evidence: parseEvidenceRows(evidence, catalogKeys),
  };
}
