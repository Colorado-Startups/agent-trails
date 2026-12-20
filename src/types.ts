export type Item = {
  kind: 'plan' | 'guide' | 'perk' | 'hub';
  id: string;
  name: string;
  provider: string;
  source: string;
  checked: string;
  overage: 'stops' | 'bills' | 'unknown';
  trainsOnData: boolean | null;
};

export type Group = 'free-private' | 'free-public' | 'included-private';

export type Listing = {
  group: Group;
  id: string;
  access: 'unverified';
};

export type Catalog = {
  items: Item[];
  selectedPlanIds: string[];
  listings: Listing[];
};

export const ROLES = ['lead', 'coder', 'reviewer'] as const;
export type Role = (typeof ROLES)[number];
export type Status = 'blocked' | 'research' | 'qualified';
export type Identity = Pick<Listing, 'group' | 'id'>;
export const CHECKS = [
  'entitlement',
  'costCoverage',
  'hardStop',
  'region',
  'retention',
  'training',
  'tools',
  'context',
] as const;
export type Check = (typeof CHECKS)[number];
export type Result = {
  kind: 'coding-agent' | 'role' | 'synthetic';
  passed: number;
  total: number;
  source: string;
  checkedAt: string;
};
export type Evidence = Identity & {
  version?: string;
  effort?: string;
  source?: string;
  checkedAt?: string;
  expiresAt?: string;
  checks: Partial<Record<Check, boolean>>;
  roles: Partial<Record<Role, Result>>;
};
export type Price = Identity & {
  kind: 'nonzero' | 'uncertain' | 'conflict' | 'incomplete' | 'zero';
  source: string;
  checkedAt: string;
};
export type Filters = {
  id?: string;
  provider?: string;
  group?: Group;
  role?: Role;
  status?: Status;
  publicCleared?: boolean;
};
