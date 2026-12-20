import type { Group, Item, Listing } from '../src/types.ts';

export const PYLON_PIN = Object.freeze({
  commit: '08b4e0aa8f5c3e56e15fd8d118c9bae523b59716',
  files: Object.freeze({
    'plans.json': '2f7d0e7955ec9062d9282956ebbc1d597af0d25e0ed13116b45e055ed4587957',
    'logins.json': '2384a10244530ba9f5a2f152c051f264b18adf51053a1c3149061c8080d4d5b6',
  }),
});

export const PERKS_PIN = Object.freeze({
  commit: 'eb56ab955eee081fad9071b5c7979a21c64f9ca2',
  files: Object.freeze({
    'dist/perks.json': '22978c8b2e380ee96c20f092549d48c0566c29cf931aaa9ce3d1a76c41c8ccf3',
  }),
});

export const PERKULES_CONTRACT_PIN = Object.freeze({
  commit: '1918dc629daa75ce010cd27788c68e822a4270d5',
  file: 'worker/src/index.ts',
});

export class InputError extends Error {
  constructor() {
    super('invalid input');
    this.name = 'InputError';
  }
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;
const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATE_TIME =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:([Zz])|([+-])(\d{2}):(\d{2}))?$/;

function fail(): never {
  throw new InputError();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function expectRecord(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) fail();
  return value;
}

export function expectArray(value: unknown): unknown[] {
  if (!Array.isArray(value)) fail();
  return value;
}

export function cleanRequiredString(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== 'string' || value.trim().length === 0 || CONTROL_CHARS.test(value)) fail();
  return value;
}

function validCalendarDay(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const lengths = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day <= (lengths[month - 1] ?? 0);
}

export function isValidCheckedDate(value: string): boolean {
  const dateOnly = DATE_ONLY.exec(value);
  if (dateOnly) {
    return validCalendarDay(Number(dateOnly[1]), Number(dateOnly[2]), Number(dateOnly[3]));
  }

  const iso = ISO_DATE_TIME.exec(value);
  if (!iso) return false;
  if (!validCalendarDay(Number(iso[1]), Number(iso[2]), Number(iso[3]))) return false;
  const hour = Number(iso[4]);
  const minute = Number(iso[5]);
  const second = iso[6] === undefined ? 0 : Number(iso[6]);
  if (hour > 23 || minute > 59 || second > 59) return false;
  if (iso[8] !== undefined) {
    const offsetHour = Number(iso[9]);
    const offsetMinute = Number(iso[10]);
    if (offsetHour > 23 || offsetMinute > 59) return false;
  }
  return true;
}

export function cleanHttpsUrl(record: Record<string, unknown>, key: string): string {
  const value = cleanRequiredString(record, key);
  if (value !== value.trim()) fail();
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    fail();
  }
  if (url.protocol !== 'https:' || url.username || url.password) fail();
  return value;
}

function cleanChecked(record: Record<string, unknown>, key: string): string {
  const value = cleanRequiredString(record, key);
  if (!isValidCheckedDate(value)) fail();
  return value;
}

function normalizeOverage(value: unknown): Item['overage'] {
  return value === 'stops' || value === 'bills' ? value : 'unknown';
}

function normalizeTrainsOnData(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

function item(
  kind: Item['kind'],
  row: Record<string, unknown>,
  nameKey: 'name' | 'program',
  sourceKey: 'source' | 'sourceUrl',
  checkedKey: 'checked' | 'checkedAt',
  overage: unknown,
  trainsOnData: unknown,
): Item {
  return {
    kind,
    id: cleanRequiredString(row, 'id'),
    name: cleanRequiredString(row, nameKey),
    provider: cleanRequiredString(row, 'provider'),
    source: cleanHttpsUrl(row, sourceKey),
    checked: cleanChecked(row, checkedKey),
    overage: normalizeOverage(overage),
    trainsOnData: normalizeTrainsOnData(trainsOnData),
  };
}

function rejectDuplicateKindAndId(items: readonly Item[]): void {
  const seen = new Set<string>();
  for (const entry of items) {
    const key = `${entry.kind}\u0000${entry.id}`;
    if (seen.has(key)) fail();
    seen.add(key);
  }
}

function versionedRows(value: unknown): Record<string, unknown>[] {
  const root = expectRecord(value);
  if (root.version !== 1) fail();
  return expectArray(root.rows).map((row) => expectRecord(row));
}

export function parsePylonPlans(value: unknown): Item[] {
  const items = versionedRows(value).map((row) =>
    item('plan', row, 'name', 'source', 'checked', row.overage, row.trains_on_data),
  );
  rejectDuplicateKindAndId(items);
  return items;
}

export function parsePylonLogins(value: unknown): Item[] {
  const items = versionedRows(value).map((row) =>
    item('guide', row, 'name', 'source', 'checked', undefined, undefined),
  );
  rejectDuplicateKindAndId(items);
  return items;
}

export function parsePerks(value: unknown): Item[] {
  const items = expectArray(value).map((raw) => {
    const row = expectRecord(raw);
    const traps = expectRecord(row.traps);
    return item(
      'perk',
      row,
      'program',
      'source',
      'checked',
      traps.overage,
      traps.trains_on_data,
    );
  });
  rejectDuplicateKindAndId(items);
  return items;
}

export function parsePerkules(value: unknown): Item[] {
  const root = expectRecord(value);
  cleanRequiredString(root, 'community');
  cleanRequiredString(root, 'topic');
  const items = expectArray(root.perks).map((raw) => {
    const row = expectRecord(raw);
    const traps = expectRecord(row.traps);
    return item(
      'hub',
      row,
      'program',
      'sourceUrl',
      'checkedAt',
      traps.overage,
      traps.trainsOnData,
    );
  });
  rejectDuplicateKindAndId(items);
  return items;
}

export function parseMine(value: unknown): string[] {
  const root = expectRecord(value);
  if (root.version !== 1) fail();
  const selected: string[] = [];
  for (const raw of expectArray(root.plans)) {
    const row = expectRecord(raw);
    const id = cleanRequiredString(row, 'id');
    if (typeof row.have !== 'boolean') fail();
    const status = cleanRequiredString(row, 'status');
    if (row.have === true && status === 'use') selected.push(id);
  }
  return selected;
}

export function cleanPlanId(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0 || CONTROL_CHARS.test(value)) fail();
  return value;
}

export const INVENTORY_GROUPS: readonly Group[] = Object.freeze([
  'free-private',
  'free-public',
  'included-private',
]);

export function validInventoryId(value: string): boolean {
  const [provider, ...parts] = value.split('/');
  return (
    /^[a-zA-Z0-9._-]+$/.test(provider) &&
    parts.length > 0 &&
    parts.every((part) => part.length > 0 && !/\s/.test(part) && !CONTROL_CHARS.test(part))
  );
}

export function parseInventory(value: unknown): Listing[] {
  const root = expectRecord(value);
  if (root.version !== 1) fail();
  const groups = expectRecord(root.groups);
  for (const key of Object.keys(groups)) {
    if (!INVENTORY_GROUPS.includes(key as Group)) fail();
  }

  const listings: Listing[] = [];
  for (const group of INVENTORY_GROUPS) {
    const rawEntries = groups[group];
    if (rawEntries === undefined) continue;
    const seen = new Set<string>();
    for (const rawEntry of expectArray(rawEntries)) {
      if (typeof rawEntry !== 'string' || !validInventoryId(rawEntry)) fail();
      if (seen.has(rawEntry)) fail();
      seen.add(rawEntry);
      listings.push({ group, id: rawEntry, access: 'unverified' });
    }
  }
  return listings;
}
