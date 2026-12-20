import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  rmdirSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { join, parse } from 'node:path';
import { INVENTORY_GROUPS } from '../adapters/public.ts';
import type { Group } from './types.ts';

export type Documents<K extends string = Group> = Record<K, string>;
export type Review<K extends string = Group> = {
  digest: string;
  changes: {
    group: K;
    action: 'create' | 'replace' | 'unchanged' | 'remove';
    before: string | null;
    after: string | null;
  }[];
};

export class TransactionError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(`transaction ${code}`);
    this.name = 'TransactionError';
    this.code = code;
  }
}

type FileState = { exists: boolean; bytes: Buffer; mode: number };
type StoredState = { exists: boolean; data: string; mode: number };
type StoredTransition = { before: StoredState; after: StoredState };
type Entry = { path: string; expected: FileState; desired: FileState; temporary: string | null };
type Commit = { entry: Entry; before: FileState; after: FileState };
const MANAGED_MODE = 0o600;
const HEX_64 = /^[0-9a-f]{64}$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const NONBLOCK = constants.O_NONBLOCK ?? 0;

function fail(code: string): never {
  throw new TransactionError(code);
}

function absent(): FileState {
  return { exists: false, bytes: Buffer.alloc(0), mode: -1 };
}

function copy(bytes: Buffer, mode: number): FileState {
  return { exists: true, bytes: Buffer.from(bytes), mode };
}

function same(left: FileState, right: FileState): boolean {
  return left.exists === right.exists && left.mode === right.mode && left.bytes.equals(right.bytes);
}

function lockPath(root: string): string {
  return join(root, '.agent-trails.lock');
}

function validateRoot(root: string): string {
  if (typeof root !== 'string' || root.length === 0 || root.includes('\0')) fail('invalid-input');
  let direct;
  try {
    direct = lstatSync(root);
  } catch {
    fail('insecure-root');
  }
  if (direct.isSymbolicLink() || !direct.isDirectory()) fail('insecure-root');
  let canonical: string;
  try {
    canonical = realpathSync(root);
  } catch {
    fail('insecure-root');
  }
  let stat;
  try {
    stat = lstatSync(canonical);
  } catch {
    fail('insecure-root');
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) fail('insecure-root');
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) fail('insecure-root');
  if ((stat.mode & 0o077) !== 0) fail('insecure-root');
  if (parse(canonical).root === canonical) fail('insecure-root');
  const home = homedir();
  if (home.length > 0) {
    let realHome = home;
    try {
      realHome = realpathSync(home);
    } catch {
      realHome = home;
    }
    if (canonical === home || canonical === realHome) fail('insecure-root');
  }
  return canonical;
}

function closeBestEffort(fd: number): void {
  try {
    closeSync(fd);
  } catch {
    // The original filesystem failure is sanitized by the caller.
  }
}

function readState(path: string): FileState {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | NOFOLLOW | NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return absent();
    fail('invalid-input');
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) fail('invalid-input');
    return copy(readFileSync(fd), stat.mode & 0o777);
  } catch (error) {
    if (error instanceof TransactionError) throw error;
    fail('invalid-input');
  } finally {
    closeBestEffort(fd);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function exactKeys(record: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(record);
  return keys.length === expected.length && expected.every((key) => keys.includes(key));
}

function validDigest(value: unknown): value is string {
  return typeof value === 'string' && HEX_64.test(value);
}

function validStoredState(value: unknown): StoredState | null {
  if (!isRecord(value) || !exactKeys(value, ['exists', 'data', 'mode'])) return null;
  if (typeof value.exists !== 'boolean' || typeof value.data !== 'string' || typeof value.mode !== 'number') return null;
  if (!Number.isInteger(value.mode)) return null;
  if (value.exists && value.mode !== MANAGED_MODE) return null;
  if (!value.exists && (value.mode !== -1 || value.data.length !== 0)) return null;
  if (!BASE64.test(value.data)) return null;
  const bytes = Buffer.from(value.data, 'base64');
  if (bytes.toString('base64') !== value.data) return null;
  return { exists: value.exists, data: value.data, mode: value.mode };
}

function sameStored(left: StoredState, right: StoredState): boolean {
  return left.exists === right.exists && left.mode === right.mode && left.data === right.data;
}

function stored(value: FileState): StoredState {
  return {
    exists: value.exists,
    data: value.exists ? value.bytes.toString('base64') : '',
    mode: value.mode,
  };
}

function unstore(value: StoredState): FileState {
  return value.exists ? copy(Buffer.from(value.data, 'base64'), value.mode) : absent();
}

function hash(parts: readonly unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function stage(root: string, name: string, content: FileState): string {
  const temporary = join(root, `.agent-trails-${name}-${randomBytes(8).toString('hex')}.tmp`);
  let created = false;
  let fd: number | null = null;
  try {
    fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, MANAGED_MODE);
    created = true;
    fchmodSync(fd, MANAGED_MODE);
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1 || (opened.mode & 0o777) !== MANAGED_MODE) fail('apply-failed');
    let offset = 0;
    while (offset < content.bytes.length) offset += writeSync(fd, content.bytes, offset, content.bytes.length - offset);
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    return temporary;
  } catch (error) {
    if (fd !== null) closeBestEffort(fd);
    if (created) {
      try {
        rmSync(temporary, { force: true });
      } catch {
        // Best-effort cleanup of a temporary created by this call.
      }
    }
    throw error;
  }
}

function current(entry: Entry): FileState {
  try {
    return readState(entry.path);
  } catch {
    fail('concurrent-edit');
  }
}

function assertCurrent(entry: Entry, expected: FileState): void {
  if (!same(current(entry), expected)) fail('concurrent-edit');
}

function restoreCommits(commits: readonly Commit[]): { concurrent: boolean; failed: boolean } {
  let concurrent = false;
  let failed = false;
  for (const commit of [...commits].reverse()) {
    const { entry } = commit;
    let after: FileState;
    try {
      after = current(entry);
    } catch {
      failed = true;
      continue;
    }
    if (!same(after, commit.after)) {
      concurrent = true;
      continue;
    }
    let temporary: string | null = null;
    let created = false;
    try {
      if (commit.before.exists) {
        temporary = stage(parse(entry.path).dir, 'restore', commit.before);
        created = true;
        assertCurrent(entry, commit.after);
        renameSync(temporary, entry.path);
        temporary = null;
      } else {
        assertCurrent(entry, commit.after);
        unlinkSync(entry.path);
      }
      if (!same(current(entry), commit.before)) failed = true;
    } catch (error) {
      if (error instanceof TransactionError && error.code === 'concurrent-edit') concurrent = true;
      else failed = true;
    } finally {
      if (temporary !== null && created) {
        try {
          rmSync(temporary, { force: true });
        } catch {
          // Best-effort cleanup of a temporary created by this transaction.
        }
      }
    }
  }
  return { concurrent, failed };
}

function desiredMatches(entries: readonly Entry[]): boolean {
  for (const entry of entries) {
    try {
      if (!same(current(entry), entry.desired)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function transition(entries: readonly Entry[], verify: (() => void) | null): void {
  const commits: Commit[] = [];
  try {
    for (const entry of entries) {
      if (!same(entry.expected, entry.desired) && entry.desired.exists) {
        entry.temporary = stage(parse(entry.path).dir, 'stage', entry.desired);
      }
    }
    for (const entry of entries) {
      if (same(entry.expected, entry.desired)) continue;
      assertCurrent(entry, entry.expected);
      if (entry.desired.exists) {
        if (entry.temporary === null) fail('apply-failed');
        renameSync(entry.temporary, entry.path);
        entry.temporary = null;
      } else {
        unlinkSync(entry.path);
      }
      commits.push({ entry, before: entry.expected, after: entry.desired });
    }

    if (!desiredMatches(entries)) fail('concurrent-edit');
    let callerFailed = false;
    if (verify !== null) {
      try {
        verify();
      } catch {
        callerFailed = true;
      }
    }
    const concurrent = !desiredMatches(entries);
    if (callerFailed || concurrent) fail(concurrent ? 'concurrent-edit' : 'verify-failed');
  } catch (error) {
    const recovery = restoreCommits(commits);
    if (recovery.concurrent) fail('concurrent-edit');
    if (recovery.failed) fail('apply-incomplete');
    if (error instanceof TransactionError) throw error;
    fail('apply-failed');
  } finally {
    for (const entry of entries) {
      if (entry.temporary !== null) {
        try {
          rmSync(entry.temporary, { force: true });
        } catch {
          // Best-effort cleanup of a temporary created by this transaction.
        }
        entry.temporary = null;
      }
    }
  }
}

function acquireLock(root: string): string {
  const path = lockPath(root);
  try {
    mkdirSync(path, 0o700);
  } catch {
    fail('lock-busy');
  }
  return path;
}

function releaseLock(path: string): void {
  try {
    rmdirSync(path);
  } catch {
    // Preserve foreign lock contents rather than recursively removing them.
  }
}

function transactions<K extends string>(
  keys: readonly K[],
  filename: (key: K) => string,
  options: { domain?: string; receipt?: string } = {},
) {
  type Receipt = {
    version: 1;
    digest: string;
    bindingHash: string;
    undo: boolean;
    files: Record<K, StoredTransition>;
    baseline: Record<K, StoredState>;
    integrity: string;
  };
  type Snapshot = {
    root: string;
    files: Record<K, FileState>;
    receiptState: FileState;
    receipt: Receipt | null;
  };
  type Desired = { files: Record<K, FileState>; receipt: FileState };
  type ReceiptCore = Omit<Receipt, 'integrity'>;

  const domain = options.domain ?? 'agent-trails';
  const receiptFilename = options.receipt ?? '.agent-trails.json';

  function receiptPath(root: string): string {
    return join(root, receiptFilename);
  }

  function targetPath(root: string, key: K): string {
    return join(root, filename(key));
  }

  function bindingHash(binding: string): string {
    return hash([`${domain}-binding-v1`, binding]);
  }

  function receiptIntegrity(root: string, receipt: ReceiptCore): string {
    return hash([`${domain}-receipt-v1`, root, receipt]);
  }

  function parseReceipt(bytes: Buffer, root: string): Receipt {
    let value: unknown;
    try {
      value = JSON.parse(bytes.toString('utf8')) as unknown;
    } catch {
      fail('receipt-invalid');
    }
    if (!isRecord(value) || !exactKeys(value, ['version', 'digest', 'bindingHash', 'undo', 'files', 'baseline', 'integrity'])) {
      fail('receipt-invalid');
    }
    if (
      value.version !== 1 ||
      !validDigest(value.digest) ||
      !validDigest(value.bindingHash) ||
      typeof value.undo !== 'boolean' ||
      !validDigest(value.integrity) ||
      !isRecord(value.files) ||
      !exactKeys(value.files, keys) ||
      !isRecord(value.baseline) ||
      !exactKeys(value.baseline, keys)
    ) {
      fail('receipt-invalid');
    }

    const files = {} as Record<K, StoredTransition>;
    const baseline = {} as Record<K, StoredState>;
    for (const key of keys) {
      const transition = value.files[key];
      if (!isRecord(transition) || !exactKeys(transition, ['before', 'after'])) fail('receipt-invalid');
      const before = validStoredState(transition.before);
      const after = validStoredState(transition.after);
      const base = validStoredState(value.baseline[key]);
      if (before === null || after === null || base === null) fail('receipt-invalid');
      if (after.exists && after.mode !== MANAGED_MODE) fail('receipt-invalid');
      if (base.exists && base.mode !== MANAGED_MODE) fail('receipt-invalid');
      if (value.undo === true && !sameStored(after, base)) fail('receipt-invalid');
      files[key] = { before, after };
      baseline[key] = base;
    }

    const core: ReceiptCore = {
      version: 1,
      digest: value.digest,
      bindingHash: value.bindingHash,
      undo: value.undo,
      files,
      baseline,
    };
    if (receiptIntegrity(root, core) !== value.integrity) fail('receipt-invalid');
    return { ...core, integrity: value.integrity };
  }

  function validateDocuments(value: unknown): Record<K, string> {
    if (!isRecord(value) || !exactKeys(value, keys)) fail('invalid-input');
    const documents = {} as Record<K, string>;
    for (const key of keys) {
      if (typeof value[key] !== 'string') fail('invalid-input');
      documents[key] = value[key];
    }
    return documents;
  }

  function validateBinding(value: unknown): string {
    if (typeof value !== 'string' || value.length === 0 || /[\u0000-\u001f\u007f-\u009f]/.test(value)) fail('invalid-input');
    return value;
  }

  function inspect(rootInput: string): Omit<Snapshot, 'files'> {
    const root = validateRoot(rootInput);
    const receiptState = readState(receiptPath(root));
    const receipt = receiptState.exists ? parseReceipt(receiptState.bytes, root) : null;
    if (receiptState.exists && receiptState.mode !== MANAGED_MODE) fail('receipt-invalid');
    return { root, receiptState, receipt };
  }

  function readSnapshot(rootInput: string): Snapshot {
    const base = inspect(rootInput);
    const files = {} as Record<K, FileState>;
    for (const key of keys) files[key] = readState(targetPath(base.root, key));

    if (base.receipt === null) {
      for (const key of keys) {
        if (files[key].exists) fail('unmanaged-target');
      }
    } else {
      for (const key of keys) {
        if (!same(files[key], unstore(base.receipt.baseline[key]))) fail('concurrent-edit');
      }
    }
    return { ...base, files };
  }

  function snapshot(rootInput: string, documentsInput: unknown): { snap: Snapshot; documents: Record<K, string> } {
    return { snap: readSnapshot(rootInput), documents: validateDocuments(documentsInput) };
  }

  function digestFor(snap: Snapshot, binding: string, documents: Record<K, string>): string {
    return hash([
      `${domain}-transaction-v2`,
      snap.root,
      keys.map((key) => [
        key,
        snap.files[key].exists,
        snap.files[key].bytes.toString('base64'),
        snap.files[key].mode,
      ]),
      [snap.receiptState.exists, snap.receiptState.bytes.toString('base64'), snap.receiptState.mode],
      binding,
      keys.map((key) => [key, Buffer.from(documents[key], 'utf8').toString('base64')]),
    ]);
  }

  function preview(root: string, docs: Documents<K>, binding: string): Review<K> {
    try {
      const cleanBinding = validateBinding(binding);
      const { snap, documents } = snapshot(root, docs);
      return {
        digest: digestFor(snap, cleanBinding, documents),
        changes: keys.map((key) => {
          const beforeState = snap.files[key];
          const before = beforeState.exists ? beforeState.bytes.toString('utf8') : null;
          const after = documents[key];
          const action = !beforeState.exists ? 'create' : before === after ? 'unchanged' : 'replace';
          return { group: key, action, before, after };
        }),
      };
    } catch (error) {
      if (error instanceof TransactionError) throw error;
      fail('preview-failed');
    }
  }

  function makeReceipt(root: string, digest: string, binding: string, before: Snapshot, desiredFiles: Record<K, FileState>): Buffer {
    const files = {} as Record<K, StoredTransition>;
    const baseline = {} as Record<K, StoredState>;
    for (const key of keys) {
      files[key] = { before: stored(before.files[key]), after: stored(desiredFiles[key]) };
      baseline[key] = stored(desiredFiles[key]);
    }
    const core: ReceiptCore = {
      version: 1,
      digest,
      bindingHash: bindingHash(binding),
      undo: true,
      files,
      baseline,
    };
    return Buffer.from(JSON.stringify({ ...core, integrity: receiptIntegrity(root, core) }), 'utf8');
  }

  function makeBaselineReceipt(root: string, receipt: Receipt): Buffer {
    const baseline = {} as Record<K, StoredState>;
    for (const key of keys) baseline[key] = receipt.files[key].before;
    const core: ReceiptCore = {
      version: 1,
      digest: receipt.digest,
      bindingHash: receipt.bindingHash,
      undo: false,
      files: receipt.files,
      baseline,
    };
    return Buffer.from(JSON.stringify({ ...core, integrity: receiptIntegrity(root, core) }), 'utf8');
  }

  function desiredFor(snap: Snapshot, documents: Record<K, string>, digest: string, binding: string): Desired {
    const files = {} as Record<K, FileState>;
    for (const key of keys) {
      const bytes = Buffer.from(documents[key], 'utf8');
      files[key] = snap.files[key].exists && snap.files[key].bytes.equals(bytes)
        ? copy(bytes, snap.files[key].mode)
        : copy(bytes, MANAGED_MODE);
    }
    const unchanged = keys.every((key) => same(files[key], snap.files[key]));
    return {
      files,
      receipt: unchanged ? snap.receiptState : copy(makeReceipt(snap.root, digest, binding, snap, files), MANAGED_MODE),
    };
  }

  function entriesFor(root: string, snap: Snapshot, desired: Desired): Entry[] {
    const entries = keys.map((key) => ({
      path: targetPath(root, key),
      expected: snap.files[key],
      desired: desired.files[key],
      temporary: null,
    }));
    entries.push({ path: receiptPath(root), expected: snap.receiptState, desired: desired.receipt, temporary: null });
    return entries;
  }

  function apply(root: string, docs: Documents<K>, binding: string, digest: string, verify: () => void): string | null {
    try {
      const cleanBinding = validateBinding(binding);
      if (!validDigest(digest) || typeof verify !== 'function') fail('invalid-input');
      const initial = snapshot(root, docs);
      if (digestFor(initial.snap, cleanBinding, initial.documents) !== digest) fail('digest-mismatch');

      const lock = acquireLock(initial.snap.root);
      try {
        const locked = snapshot(initial.snap.root, docs);
        if (digestFor(locked.snap, cleanBinding, locked.documents) !== digest) fail('digest-mismatch');
        const desired = desiredFor(locked.snap, locked.documents, digest, cleanBinding);
        const unchanged = same(desired.receipt, locked.snap.receiptState);
        transition(entriesFor(locked.snap.root, locked.snap, desired), verify);
        if (!unchanged) return digest;
        return locked.snap.receipt?.undo === true ? locked.snap.receipt.digest : null;
      } finally {
        releaseLock(lock);
      }
    } catch (error) {
      if (error instanceof TransactionError) throw error;
      fail('apply-failed');
    }
  }

  function rollback(root: string, digest: string, guard?: (documents: Record<K, string>) => void): void {
    try {
      if (!validDigest(digest) || (guard !== undefined && typeof guard !== 'function')) fail('invalid-input');
      const first = { snap: readSnapshot(root) };
      if (first.snap.receipt === null) fail('receipt-invalid');
      if (first.snap.receipt.digest !== digest) fail('digest-mismatch');
      if (!first.snap.receipt.undo) fail('digest-mismatch');

      const lock = acquireLock(first.snap.root);
      try {
        const locked = { snap: readSnapshot(first.snap.root) };
        const receipt = locked.snap.receipt;
        if (receipt === null || receipt.digest !== digest || !receipt.undo) fail('digest-mismatch');
        if (guard !== undefined) {
          const managed = {} as Record<K, string>;
          for (const key of keys) {
            managed[key] = locked.snap.files[key].bytes.toString('utf8');
          }
          guard(managed);
        }
        const files = {} as Record<K, FileState>;
        for (const key of keys) files[key] = unstore(receipt.files[key].before);
        const desired: Desired = {
          files,
          receipt: copy(makeBaselineReceipt(locked.snap.root, receipt), MANAGED_MODE),
        };
        transition(entriesFor(locked.snap.root, locked.snap, desired), null);
      } finally {
        releaseLock(lock);
      }
    } catch (error) {
      if (error instanceof TransactionError) throw error;
      fail('rollback-failed');
    }
  }
  return { preview, apply, rollback };
}

export const { preview, apply, rollback } = transactions(INVENTORY_GROUPS, (group) => `acp-${group}.json`);
export const desktopTransaction = transactions(['desktop'] as const, () => 'opencode.json', { domain: 'agent-trails-desktop' });
export const acpProfilesTransaction = transactions(INVENTORY_GROUPS, (group) => `acp-${group}.json`, {
  domain: 'agent-trails-acp',
  receipt: '.agent-trails-acp.json',
});
export const acpGroupTransactions = {
  'free-private': transactions(['free-private'] as const, () => 'acp-free-private.json', {
    domain: 'agent-trails-acp-free-private',
    receipt: '.agent-trails-acp-free-private.json',
  }),
  'free-public': transactions(['free-public'] as const, () => 'acp-free-public.json', {
    domain: 'agent-trails-acp-free-public',
    receipt: '.agent-trails-acp-free-public.json',
  }),
  'included-private': transactions(['included-private'] as const, () => 'acp-included-private.json', {
    domain: 'agent-trails-acp-included-private',
    receipt: '.agent-trails-acp-included-private.json',
  }),
} as const;
