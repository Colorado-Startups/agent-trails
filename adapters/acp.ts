import { cleanRequiredString, expectArray, expectRecord, INVENTORY_GROUPS, InputError, validInventoryId } from './public.ts';
import type { Group } from '../src/types.ts';

export type Observed = { id: string; name: string; efforts: string[] };
export type Snapshot = { version: 1; groups: Record<Group, Observed[]> };

function fail(): never {
  throw new InputError();
}

function exactKeys(record: Record<string, unknown>, expected: readonly string[]): void {
  const keys = Object.keys(record);
  if (keys.length !== expected.length || !expected.every((key) => keys.includes(key))) fail();
}

function cleanObserved(value: unknown): Observed {
  const row = expectRecord(value);
  exactKeys(row, ['id', 'name', 'efforts']);
  if (typeof row.id !== 'string' || !validInventoryId(row.id)) fail();
  const efforts: string[] = [];
  const seenEfforts = new Set<string>();
  for (const rawEffort of expectArray(row.efforts)) {
    if (typeof rawEffort !== 'string') fail();
    const effortRecord = { effort: rawEffort };
    const effort = cleanRequiredString(effortRecord, 'effort');
    if (seenEfforts.has(effort)) fail();
    seenEfforts.add(effort);
    efforts.push(effort);
  }
  return {
    id: row.id,
    name: cleanRequiredString(row, 'name'),
    efforts,
  };
}

export function parseAcp(input: unknown): Snapshot {
  const root = expectRecord(input);
  exactKeys(root, ['version', 'groups']);
  if (root.version !== 1) fail();
  const rawGroups = expectRecord(root.groups);
  exactKeys(rawGroups, INVENTORY_GROUPS);

  const groups = {} as Record<Group, Observed[]>;
  for (const group of INVENTORY_GROUPS) {
    const seen = new Set<string>();
    const observed = expectArray(rawGroups[group]).map(cleanObserved);
    for (const entry of observed) {
      if (seen.has(entry.id)) fail();
      seen.add(entry.id);
    }
    groups[group] = observed;
  }
  return { version: 1, groups };
}
