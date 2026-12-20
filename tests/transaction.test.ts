import assert from 'node:assert/strict';
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  apply,
  desktopTransaction,
  preview,
  rollback,
  TransactionError,
  type Documents,
} from '../src/transaction.ts';
import type { Group } from '../src/types.ts';

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), 'agent-trails-transaction-'));
  return {
    root,
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function docsFor(values: readonly [string, string, string]): Documents {
  return {
    'free-private': values[0],
    'free-public': values[1],
    'included-private': values[2],
  };
}

function target(root: string, group: Group): string {
  return join(root, `acp-${group}.json`);
}

function readTarget(root: string, group: Group): string {
  return readFileSync(target(root, group), 'utf8');
}

function receiptPath(root: string): string {
  return join(root, '.agent-trails.json');
}

function lockPath(root: string): string {
  return join(root, '.agent-trails.lock');
}

function errorCode(error: unknown): string {
  assert.ok(error instanceof TransactionError);
  return error.code;
}

function applyError(root: string, docs: Documents, binding: string, digest: string): string {
  try {
    apply(root, docs, binding, digest, () => {});
  } catch (error) {
    return errorCode(error);
  }
  throw new Error('apply unexpectedly succeeded');
}

test('preview is read-only and reports create actions with a stable digest', () => {
  const box = sandbox();
  try {
    const docs = docsFor(['private', 'public', 'included']);
    const before = readdirSync(box.root);
    const first = preview(box.root, docs, 'binding');
    const second = preview(box.root, docs, 'binding');
    assert.equal(first.digest, second.digest);
    assert.match(first.digest, /^[0-9a-f]{64}$/);
    assert.deepEqual(first.changes.map((change) => change.action), ['create', 'create', 'create']);
    assert.deepEqual(readdirSync(box.root), before);
  } finally {
    box.cleanup();
  }
});

test('wrong digest or changed binding fails without mutation or verification', () => {
  const box = sandbox();
  try {
    const docs = docsFor(['private', 'public', 'included']);
    const review = preview(box.root, docs, 'binding');
    assert.equal(applyError(box.root, docs, 'binding', '0'.repeat(64)), 'digest-mismatch');
    assert.equal(applyError(box.root, docs, 'other-binding', review.digest), 'digest-mismatch');
    assert.notEqual(preview(box.root, docs, 'other-binding').digest, review.digest);
    assert.deepEqual(readdirSync(box.root), []);
  } finally {
    box.cleanup();
  }
});

test('root, target, receipt, and hardlink or symlink attacks are rejected', () => {
  const box = sandbox();
  const linked = sandbox();
  try {
    const docs = docsFor(['private', 'public', 'included']);
    const rootLink = join(box.root, 'root-link');
    symlinkSync(linked.root, rootLink, 'dir');
    assert.throws(() => preview(rootLink, docs, 'binding'), TransactionError);

    symlinkSync(join(box.root, 'outside'), target(box.root, 'free-private'));
    assert.throws(() => preview(box.root, docs, 'binding'), TransactionError);
    rmSync(target(box.root, 'free-private'), { force: true });

    const hardlinkSource = join(box.root, 'hardlink-source');
    writeFileSync(hardlinkSource, '');
    linkSync(hardlinkSource, target(box.root, 'free-private'));
    assert.throws(() => preview(box.root, docs, 'binding'), TransactionError);
  } finally {
    box.cleanup();
    linked.cleanup();
  }
});

test('insecure root permissions are rejected without following parent symlink rules incorrectly', () => {
  const box = sandbox();
  try {
    chmodSync(box.root, 0o755);
    assert.throws(
      () => preview(box.root, docsFor(['private', 'public', 'included']), 'binding'),
      (error: unknown) => errorCode(error) === 'insecure-root',
    );
  } finally {
    chmodSync(box.root, 0o700);
    box.cleanup();
  }
});

test('preexisting unmanaged target content is preserved and rejected', () => {
  const box = sandbox();
  try {
    writeFileSync(target(box.root, 'free-private'), 'private-data');
    const docs = docsFor(['private', 'public', 'included']);
    assert.throws(
      () => preview(box.root, docs, 'binding'),
      (error: unknown) => {
        if (errorCode(error) !== 'unmanaged-target') return false;
        const message = error instanceof Error ? error.message : String(error);
        return !message.includes(box.root) && !message.includes('private-data');
      },
    );
    assert.equal(readTarget(box.root, 'free-private'), 'private-data');
  } finally {
    box.cleanup();
  }
});

test('even an empty preexisting target is unmanaged and rejected', () => {
  const box = sandbox();
  try {
    writeFileSync(target(box.root, 'free-public'), '');
    assert.throws(
      () => preview(box.root, docsFor(['private', 'public', 'included']), 'binding'),
      (error: unknown) => errorCode(error) === 'unmanaged-target',
    );
    assert.equal(readTarget(box.root, 'free-public'), '');
  } finally {
    box.cleanup();
  }
});

test('tampered receipt before bytes are rejected before rollback can use them', () => {
  const box = sandbox();
  try {
    const docs = docsFor(['private', 'public', 'included']);
    const review = preview(box.root, docs, 'binding');
    apply(box.root, docs, 'binding', review.digest, () => {});
    const receipt = JSON.parse(readFileSync(receiptPath(box.root), 'utf8')) as {
      files: Record<Group, { before: { exists: boolean; data: string; mode: number } }>;
    };
    receipt.files['free-private'].before = {
      exists: true,
      data: Buffer.from('arbitrary-before').toString('base64'),
      mode: 0o600,
    };
    writeFileSync(receiptPath(box.root), JSON.stringify(receipt));

    assert.throws(
      () => preview(box.root, docs, 'binding'),
      (error: unknown) => errorCode(error) === 'receipt-invalid',
    );
    assert.throws(
      () => rollback(box.root, review.digest),
      (error: unknown) => errorCode(error) === 'receipt-invalid',
    );
    assert.equal(readTarget(box.root, 'free-private'), 'private');
  } finally {
    box.cleanup();
  }
});

test('stale edits invalidate the reviewed digest and are preserved without partial writes', () => {
  const box = sandbox();
  try {
    const firstDocs = docsFor(['one', 'public-one', 'included-one']);
    const first = preview(box.root, firstDocs, 'binding');
    apply(box.root, firstDocs, 'binding', first.digest, () => {});

    const secondDocs = docsFor(['two', 'public-two', 'included-two']);
    const second = preview(box.root, secondDocs, 'binding');
    writeFileSync(target(box.root, 'free-private'), 'third-party-edit');
    assert.equal(applyError(box.root, secondDocs, 'binding', second.digest), 'concurrent-edit');
    assert.equal(readTarget(box.root, 'free-private'), 'third-party-edit');
    assert.equal(readTarget(box.root, 'free-public'), 'public-one');
    assert.equal(readTarget(box.root, 'included-private'), 'included-one');
  } finally {
    box.cleanup();
  }
});

test('no-op reapply verifies but preserves the receipt, then rollback restores absence', () => {
  const box = sandbox();
  try {
    const docs = docsFor(['private', 'public', 'included']);
    const first = preview(box.root, docs, 'binding');
    let verified = 0;
    apply(box.root, docs, 'binding', first.digest, () => {
      verified += 1;
    });
    const receiptBefore = readFileSync(receiptPath(box.root));

    const second = preview(box.root, docs, 'binding');
    assert.deepEqual(second.changes.map((change) => change.action), ['unchanged', 'unchanged', 'unchanged']);
    apply(box.root, docs, 'binding', second.digest, () => {
      verified += 1;
    });
    assert.equal(verified, 2);
    assert.deepEqual(readFileSync(receiptPath(box.root)), receiptBefore);

    rollback(box.root, first.digest);
    assert.deepEqual(readdirSync(box.root).filter((name) => name.startsWith('acp-')), []);
    assert.equal(readdirSync(box.root).includes('.agent-trails.json'), true);
    assert.throws(
      () => rollback(box.root, first.digest),
      (error: unknown) => errorCode(error) === 'digest-mismatch',
    );
  } finally {
    box.cleanup();
  }
});

test('replace rollback recovers exact bytes and private mode', () => {
  const box = sandbox();
  try {
    const original = docsFor(['private\n unicode ✓', 'public-one', 'included-one']);
    const replacement = docsFor(['private-two', 'public-two', 'included-two']);
    const first = preview(box.root, original, 'binding');
    apply(box.root, original, 'binding', first.digest, () => {});
    const second = preview(box.root, replacement, 'binding');
    apply(box.root, replacement, 'binding', second.digest, () => {});
    assert.equal(readTarget(box.root, 'free-private'), 'private-two');

    rollback(box.root, second.digest);
    assert.equal(readFileSync(target(box.root, 'free-private'), 'utf8'), 'private\n unicode ✓');
    assert.equal(readFileSync(target(box.root, 'free-public'), 'utf8'), 'public-one');
    assert.equal(statSync(target(box.root, 'free-private')).mode & 0o777, 0o600);
  } finally {
    box.cleanup();
  }
});

test('repeated updates keep the single-undo receipt bounded', () => {
  const box = sandbox();
  try {
    const sizes: number[] = [];
    for (let index = 0; index < 8; index += 1) {
      const docs = docsFor([`private-${index}`, 'public', 'included']);
      const review = preview(box.root, docs, 'binding');
      apply(box.root, docs, 'binding', review.digest, () => {});
      sizes.push(statSync(receiptPath(box.root)).size);
    }
    assert.ok(Math.max(...sizes) < 2048, JSON.stringify(sizes));
    assert.ok(sizes.at(-1) !== undefined && sizes.at(-1)! < 1024, JSON.stringify(sizes));
  } finally {
    box.cleanup();
  }
});

test('rollback leaves a compact managed baseline usable by the next preview and apply', () => {
  const box = sandbox();
  try {
    const firstDocs = docsFor(['private-one', 'public-one', 'included-one']);
    const secondDocs = docsFor(['private-two', 'public-two', 'included-two']);
    const thirdDocs = docsFor(['private-three', 'public-three', 'included-three']);
    const first = preview(box.root, firstDocs, 'binding');
    apply(box.root, firstDocs, 'binding', first.digest, () => {});
    const second = preview(box.root, secondDocs, 'binding');
    apply(box.root, secondDocs, 'binding', second.digest, () => {});
    rollback(box.root, second.digest);

    const third = preview(box.root, thirdDocs, 'binding');
    assert.deepEqual(third.changes.map((change) => change.action), ['replace', 'replace', 'replace']);
    apply(box.root, thirdDocs, 'binding', third.digest, () => {});
    assert.equal(readTarget(box.root, 'free-private'), 'private-three');
  } finally {
    box.cleanup();
  }
});

test('verify failure restores every committed target and the prior receipt', () => {
  const box = sandbox();
  try {
    const original = docsFor(['private-one', 'public-one', 'included-one']);
    const replacement = docsFor(['private-two', 'public-two', 'included-two']);
    const first = preview(box.root, original, 'binding');
    apply(box.root, original, 'binding', first.digest, () => {});
    const receiptBefore = readFileSync(receiptPath(box.root));
    const second = preview(box.root, replacement, 'binding');

    assert.throws(
      () => apply(box.root, replacement, 'binding', second.digest, () => {
        throw new Error('caller controlled failure');
      }),
      (error: unknown) => errorCode(error) === 'verify-failed',
    );
    assert.equal(readTarget(box.root, 'free-private'), 'private-one');
    assert.equal(readTarget(box.root, 'free-public'), 'public-one');
    assert.equal(readTarget(box.root, 'included-private'), 'included-one');
    assert.deepEqual(readFileSync(receiptPath(box.root)), receiptBefore);
  } finally {
    box.cleanup();
  }
});

test('concurrent edit during verify is preserved while other committed files restore', () => {
  const box = sandbox();
  try {
    const original = docsFor(['private-one', 'public-one', 'included-one']);
    const replacement = docsFor(['private-two', 'public-two', 'included-two']);
    const first = preview(box.root, original, 'binding');
    apply(box.root, original, 'binding', first.digest, () => {});
    const second = preview(box.root, replacement, 'binding');

    assert.throws(
      () => apply(box.root, replacement, 'binding', second.digest, () => {
        writeFileSync(target(box.root, 'free-public'), 'third-party-edit');
      }),
      (error: unknown) => errorCode(error) === 'concurrent-edit',
    );
    assert.equal(readTarget(box.root, 'free-private'), 'private-one');
    assert.equal(readTarget(box.root, 'free-public'), 'third-party-edit');
    assert.equal(readTarget(box.root, 'included-private'), 'included-one');
  } finally {
    box.cleanup();
  }
});

test('missing document groups and deletions are rejected as invalid input', () => {
  const box = sandbox();
  try {
    const original = docsFor(['private-one', 'public-one', 'included-one']);
    const first = preview(box.root, original, 'binding');
    apply(box.root, original, 'binding', first.digest, () => {});
    const partial = { 'free-private': 'private-two' } as Documents;
    assert.throws(
      () => preview(box.root, partial, 'binding'),
      (error: unknown) => errorCode(error) === 'invalid-input',
    );
    assert.equal(readTarget(box.root, 'free-private'), 'private-one');
    assert.equal(readTarget(box.root, 'free-public'), 'public-one');
    assert.equal(readTarget(box.root, 'included-private'), 'included-one');
  } finally {
    box.cleanup();
  }
});

test('busy lock blocks apply before mutation or caller verification', () => {
  const box = sandbox();
  try {
    mkdirSync(lockPath(box.root));
    const docs = docsFor(['private', 'public', 'included']);
    const review = preview(box.root, docs, 'binding');
    let verified = 0;
    assert.throws(
      () => apply(box.root, docs, 'binding', review.digest, () => {
        verified += 1;
      }),
      (error: unknown) => errorCode(error) === 'lock-busy',
    );
    assert.equal(verified, 0);
    assert.deepEqual(readdirSync(box.root).filter((name) => name.startsWith('acp-')), []);
  } finally {
    box.cleanup();
  }
});

test('rollback refuses a mismatched current file and preserves it', () => {
  const box = sandbox();
  try {
    const docs = docsFor(['private', 'public', 'included']);
    const review = preview(box.root, docs, 'binding');
    apply(box.root, docs, 'binding', review.digest, () => {});
    writeFileSync(target(box.root, 'free-private'), 'third-party-edit');
    assert.throws(
      () => rollback(box.root, review.digest),
      (error: unknown) => errorCode(error) === 'concurrent-edit',
    );
    assert.equal(readTarget(box.root, 'free-private'), 'third-party-edit');
    assert.equal(readTarget(box.root, 'free-public'), 'public');
  } finally {
    box.cleanup();
  }
});

test('desktop transaction manages only opencode.json with byte-exact undo and private mode', () => {
  const box = sandbox();
  try {
    const firstDocs = { desktop: 'desktop-one\n unicode ✓' };
    const first = desktopTransaction.preview(box.root, firstDocs, 'desktop-binding');
    assert.deepEqual(first.changes.map((change) => [change.group, change.action]), [['desktop', 'create']]);
    desktopTransaction.apply(box.root, firstDocs, 'desktop-binding', first.digest, () => {});
    const targetPath = join(box.root, 'opencode.json');
    assert.equal(readFileSync(targetPath, 'utf8'), 'desktop-one\n unicode ✓');
    assert.equal(statSync(targetPath).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(box.root).filter((name) => name.startsWith('acp-')), []);

    const secondDocs = { desktop: 'desktop-two' };
    const second = desktopTransaction.preview(box.root, secondDocs, 'desktop-binding');
    desktopTransaction.apply(box.root, secondDocs, 'desktop-binding', second.digest, () => {});
    assert.equal(readFileSync(targetPath, 'utf8'), 'desktop-two');
    desktopTransaction.rollback(box.root, second.digest);
    assert.equal(readFileSync(targetPath, 'utf8'), 'desktop-one\n unicode ✓');
  } finally {
    box.cleanup();
  }
});

test('desktop verify failure recovers installed bytes and prior receipt exactly', () => {
  const box = sandbox();
  try {
    const original = { desktop: 'desktop-original' };
    const replacement = { desktop: 'desktop-replacement' };
    const first = desktopTransaction.preview(box.root, original, 'desktop-binding');
    desktopTransaction.apply(box.root, original, 'desktop-binding', first.digest, () => {});
    const targetPath = join(box.root, 'opencode.json');
    const receiptBefore = readFileSync(join(box.root, '.agent-trails.json'));
    const second = desktopTransaction.preview(box.root, replacement, 'desktop-binding');

    assert.throws(
      () => desktopTransaction.apply(box.root, replacement, 'desktop-binding', second.digest, () => {
        throw new Error('verification failure');
      }),
      (error: unknown) => errorCode(error) === 'verify-failed',
    );
    assert.equal(readFileSync(targetPath, 'utf8'), 'desktop-original');
    assert.deepEqual(readFileSync(join(box.root, '.agent-trails.json')), receiptBefore);
  } finally {
    box.cleanup();
  }
});

test('desktop digests bind the fixed document layout and reject stale or cross-state edits', () => {
  const box = sandbox();
  try {
    const docs = { desktop: 'desktop-state' };
    const review = desktopTransaction.preview(box.root, docs, 'desktop-binding');
    assert.equal(desktopTransaction.preview(box.root, docs, 'other-binding').digest === review.digest, false);
    writeFileSync(join(box.root, 'opencode.json'), 'unmanaged');
    assert.throws(
      () => desktopTransaction.preview(box.root, docs, 'desktop-binding'),
      (error: unknown) => errorCode(error) === 'unmanaged-target',
    );
    rmSync(join(box.root, 'opencode.json'));
    desktopTransaction.apply(box.root, docs, 'desktop-binding', review.digest, () => {});
    writeFileSync(join(box.root, 'opencode.json'), 'third-party-edit');
    assert.throws(
      () => desktopTransaction.rollback(box.root, review.digest),
      (error: unknown) => errorCode(error) === 'concurrent-edit',
    );
    assert.equal(readFileSync(join(box.root, 'opencode.json'), 'utf8'), 'third-party-edit');
  } finally {
    box.cleanup();
  }
});
