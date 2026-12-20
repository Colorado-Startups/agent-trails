import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import type { Group } from '../src/types.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const cliPath = join(root, 'src', 'cli.ts');
const port = 47821;

function cli(args: readonly string[], env: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, [cliPath, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
}

function sandbox() {
  const rootPath = mkdtempSync(join(tmpdir(), 'agent-trails-desktop-'));
  mkdirSync(join(rootPath, 'workspace'));
  chmodSync(join(rootPath, 'workspace'), 0o700);
  return {
    root: rootPath,
    cleanup() {
      chmodSync(join(rootPath, 'workspace'), 0o700);
      rmSync(rootPath, { recursive: true, force: true });
    },
  };
}

function argsFor(rootPath: string, group: Group, extras: readonly string[] = []) {
  return ['--desktop', group, '--demo', '--sandbox', rootPath, '--port', String(port), ...extras];
}

function preview(rootPath: string, group: Group, extras: readonly string[] = []) {
  const result = cli(['setup', 'preview', ...argsFor(rootPath, group, extras), '--json']);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout) as {
    digest: string;
    changes: { group: Group; action: string; diff: { field: string; before?: unknown; after?: unknown }[] }[];
    profiles: { group: Group; choices: unknown[] }[];
  };
}

function apply(rootPath: string, group: Group, digest: string, extras: readonly string[] = []) {
  return cli(['setup', 'apply', ...argsFor(rootPath, group, extras), '--digest', digest, '--json']);
}

function rollback(rootPath: string, selector: Group, digest: string) {
  return cli(['setup', 'rollback', '--desktop', selector, '--demo', '--sandbox', rootPath, '--port', String(port), '--digest', digest, '--json']);
}

function target(rootPath: string): string {
  return join(rootPath, 'workspace', 'opencode.json');
}

test('desktop preview selects one private profile without public clearance, redacts paths, and binds client metadata', () => {
  const box = sandbox();
  try {
    const result = preview(box.root, 'free-private');
    assert.match(result.digest, /^[0-9a-f]{64}$/);
    assert.deepEqual(result.profiles.map((profile) => profile.group), ['free-private']);
    assert.deepEqual(result.changes.map((change) => [change.group, change.action]), [['free-private', 'create']]);
    const serialized = JSON.stringify(result);
    assert.equal(serialized.includes(box.root), false);
    assert.equal(serialized.includes(root), false);
    assert.equal(serialized.includes('<path>'), true);
    assert.equal(serialized.includes('opencode-desktop'), true);
    const fields = result.changes[0]?.diff.map((row) => row.field) ?? [];
    assert.ok(fields.some((field) => field.endsWith('options.client')));
    assert.ok(fields.some((field) => field.endsWith('options.group')));

    const text = cli(['setup', 'preview', ...argsFor(box.root, 'free-private')]);
    assert.equal(text.status, 0, text.stderr);
    assert.match(text.stdout, /^Agent Trails synthetic OpenCode Desktop sandbox preview/);
  } finally {
    box.cleanup();
  }
});

test('free-public requires explicit clearance on preview and apply while private and rollback do not', () => {
  const box = sandbox();
  try {
    const blocked = cli(['setup', 'preview', ...argsFor(box.root, 'free-public'), '--json']);
    assert.equal(blocked.status, 1);
    assert.equal(blocked.stderr.trim(), 'error: sandbox profile-blocked');

    const cleared = preview(box.root, 'free-public', ['--public-cleared']);
    const blockedApply = cli(['setup', 'apply', ...argsFor(box.root, 'free-public'), '--digest', cleared.digest, '--json']);
    assert.equal(blockedApply.status, 1);
    assert.equal(blockedApply.stderr.trim(), 'error: sandbox profile-blocked');
    const applied = apply(box.root, 'free-public', cleared.digest, ['--public-cleared']);
    assert.equal(applied.status, 0, applied.stderr);

    const rolledBack = rollback(box.root, 'free-public', cleared.digest);
    assert.equal(rolledBack.status, 0, rolledBack.stderr);
    assert.deepEqual(JSON.parse(rolledBack.stdout), { restored: true });

    const privatePreview = preview(box.root, 'free-private');
    assert.equal(privatePreview.profiles.length, 1);
  } finally {
    box.cleanup();
  }
});

test('desktop CLI validation rejects missing sandbox, duplicates, unknown flags, real inputs, and digest misuse', () => {
  const box = sandbox();
  try {
    const missingSandbox = cli(['setup', 'preview', '--desktop', 'free-private', '--demo', '--port', String(port)]);
    assert.equal(missingSandbox.status, 2);

    const duplicate = cli(['setup', 'preview', ...argsFor(box.root, 'free-private'), '--sandbox', box.root]);
    assert.equal(duplicate.status, 2);

    const unknown = cli(['setup', 'preview', ...argsFor(box.root, 'free-private'), '--unknown', 'x']);
    assert.equal(unknown.status, 2);

    const badGroup = cli(['setup', 'preview', '--desktop', 'not-a-group', '--demo', '--sandbox', box.root, '--port', String(port)]);
    assert.equal(badGroup.status, 2);
    assert.equal(badGroup.stderr.trim(), 'error: desktop-invalid');

    for (const action of ['preview', 'rollback']) {
      const literal = cli([
        'setup', action, '--desktop', 'rollback', '--demo', '--sandbox', box.root,
        '--port', String(port), ...(action === 'rollback' ? ['--digest', '0'.repeat(64)] : []),
      ]);
      assert.equal(literal.status, 2);
      assert.equal(literal.stderr.trim(), 'error: desktop-invalid');
    }

    const realInput = cli([
      'setup', 'preview', '--desktop', 'free-private', '--demo', '--catalog', 'x',
      '--sandbox', box.root, '--port', String(port),
    ]);
    assert.equal(realInput.status, 2);

    const digestOnPreview = cli(['setup', 'preview', ...argsFor(box.root, 'free-private'), '--digest', '0'.repeat(64)]);
    assert.equal(digestOnPreview.status, 2);
    assert.equal(digestOnPreview.stderr.trim(), 'error: digest-forbidden');

    const missingDigest = cli(['setup', 'apply', ...argsFor(box.root, 'free-private')]);
    assert.equal(missingDigest.status, 2);
    assert.equal(missingDigest.stderr.trim(), 'error: digest-required');

    const malformedDigest = cli(['setup', 'apply', ...argsFor(box.root, 'free-private'), '--digest', 'abc']);
    assert.equal(malformedDigest.status, 2);
    assert.equal(malformedDigest.stderr.trim(), 'error: digest-invalid');

    const ranked = preview(box.root, 'free-private');
    const full = preview(box.root, 'free-private', ['--full']);
    assert.notEqual(full.digest, ranked.digest);
    const swapped = apply(box.root, 'free-private', full.digest);
    assert.equal(swapped.status, 1);
    assert.equal(swapped.stderr.trim(), 'error: transaction digest-mismatch');
    const reverseSwapped = apply(box.root, 'free-private', ranked.digest, ['--full']);
    assert.equal(reverseSwapped.status, 1);
    assert.equal(reverseSwapped.stderr.trim(), 'error: transaction digest-mismatch');
    const fullApplied = apply(box.root, 'free-private', full.digest, ['--full']);
    assert.equal(fullApplied.status, 0, fullApplied.stderr);
  } finally {
    box.cleanup();
  }
});

test('desktop apply writes one managed workspace document, preserves peers and sentinels, and rollback removes exactly it', () => {
  const box = sandbox();
  try {
    const favorite = join(box.root, 'workspace', 'favorite.json');
    const session = join(box.root, 'workspace', 'session.json');
    const peer = join(box.root, 'acp-free-public.json');
    writeFileSync(favorite, 'favorite-sentinel');
    writeFileSync(session, 'session-sentinel');
    writeFileSync(peer, 'peer-sentinel');

    const first = preview(box.root, 'free-private');
    const applied = apply(box.root, 'free-private', first.digest);
    assert.equal(applied.status, 0, applied.stderr);
    assert.deepEqual(JSON.parse(applied.stdout), { digest: first.digest, verified: true });
    assert.equal(existsSync(join(box.root, 'opencode.json')), false);
    assert.equal(existsSync(join(box.root, 'acp-free-private.json')), false);
    assert.equal(statSync(target(box.root)).mode & 0o777, 0o600);
    assert.equal(readFileSync(favorite, 'utf8'), 'favorite-sentinel');
    assert.equal(readFileSync(session, 'utf8'), 'session-sentinel');
    assert.equal(readFileSync(peer, 'utf8'), 'peer-sentinel');
    const installed = JSON.parse(readFileSync(target(box.root), 'utf8')) as {
      plugins: { options: { client?: string; group?: string } }[];
    };
    assert.equal(installed.plugins[0]?.options.client, 'opencode-desktop');
    assert.equal(installed.plugins[0]?.options.group, 'free-private');
    const installedSerialized = JSON.stringify(installed);
    assert.equal(installedSerialized.includes('favorite'), false);
    assert.equal(installedSerialized.includes('session'), false);

    const rolledBack = rollback(box.root, 'free-private', first.digest);
    assert.equal(rolledBack.status, 0, rolledBack.stderr);
    assert.equal(existsSync(target(box.root)), false);
    assert.equal(readFileSync(favorite, 'utf8'), 'favorite-sentinel');
    assert.equal(readFileSync(session, 'utf8'), 'session-sentinel');
    assert.equal(readFileSync(peer, 'utf8'), 'peer-sentinel');
  } finally {
    box.cleanup();
  }
});

test('two roots and cross-group digests are isolated and rejected', () => {
  const one = sandbox();
  const two = sandbox();
  try {
    const first = preview(one.root, 'free-private');
    const second = preview(two.root, 'free-private');
    const otherGroup = preview(one.root, 'included-private');
    assert.notEqual(first.digest, second.digest);
    assert.notEqual(first.digest, otherGroup.digest);

    assert.equal(apply(two.root, 'free-private', first.digest).status, 1);
    assert.equal(apply(one.root, 'included-private', first.digest).status, 1);
    assert.equal(existsSync(target(one.root)), false);
    assert.equal(existsSync(target(two.root)), false);

    assert.equal(apply(one.root, 'free-private', first.digest).status, 0);
    assert.equal(rollback(one.root, 'included-private', first.digest).status, 1);
    assert.equal(existsSync(target(one.root)), true);
    assert.equal(rollback(one.root, 'free-private', first.digest).status, 0);
  } finally {
    one.cleanup();
    two.cleanup();
  }
});

test('root overrides, workspace overrides, environment overrides, and links are rejected before mutation', () => {
  for (const relative of ['opencode.json', 'opencode.jsonc', '.opencode']) {
    const box = sandbox();
    try {
      writeFileSync(join(box.root, relative), '{}');
      const result = cli(['setup', 'preview', ...argsFor(box.root, 'free-private'), '--json']);
      assert.equal(result.status, 1);
      assert.equal(result.stderr.trim(), 'error: sandbox override-conflict');
    } finally {
      box.cleanup();
    }
  }

  for (const relative of ['opencode.jsonc', '.opencode']) {
    const box = sandbox();
    try {
      writeFileSync(join(box.root, 'workspace', relative), '{}');
      const result = cli(['setup', 'preview', ...argsFor(box.root, 'free-private'), '--json']);
      assert.equal(result.status, 1);
      assert.equal(result.stderr.trim(), 'error: sandbox override-conflict');
    } finally {
      box.cleanup();
    }
  }

  for (const name of [
    'OPENCODE_CONFIG',
    'OPENCODE_CONFIG_CONTENT',
    'OPENCODE_CONFIG_DIR',
    'OPENCODE_CONFIG_PROJECT_DISABLE',
    'OPENCODE_DISABLE_PROJECT_CONFIG',
    'OPENCODE_CLI_CONFIG',
    'OPENCODE_CLI_CONFIG_CONTENT',
  ]) {
    const box = sandbox();
    try {
      const result = cli(['setup', 'preview', ...argsFor(box.root, 'free-private'), '--json'], { [name]: '1' });
      assert.equal(result.status, 1);
      assert.equal(result.stderr.trim(), 'error: sandbox override-conflict');
    } finally {
      box.cleanup();
    }
  }

  const linked = sandbox();
  const outside = sandbox();
  try {
    writeFileSync(join(outside.root, 'workspace', 'outside'), 'outside');
    symlinkSync(join(outside.root, 'workspace', 'outside'), target(linked.root));
    const result = cli(['setup', 'preview', ...argsFor(linked.root, 'free-private'), '--json']);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /^error: transaction /);
    assert.equal(readFileSync(join(outside.root, 'workspace', 'outside'), 'utf8'), 'outside');
  } finally {
    linked.cleanup();
    outside.cleanup();
  }

  const hardlinked = sandbox();
  try {
    const source = join(hardlinked.root, 'workspace', 'source');
    writeFileSync(source, 'source');
    linkSync(source, target(hardlinked.root));
    const result = cli(['setup', 'preview', ...argsFor(hardlinked.root, 'free-private'), '--json']);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /^error: transaction /);
    assert.equal(readFileSync(source, 'utf8'), 'source');
  } finally {
    hardlinked.cleanup();
  }
});

test('stale edits invalidate apply, no-op reapply preserves receipt, and group switch undo is byte-exact', () => {
  const box = sandbox();
  try {
    const first = preview(box.root, 'free-private');
    assert.equal(apply(box.root, 'free-private', first.digest).status, 0);
    const initialBytes = readFileSync(target(box.root), 'utf8');
    const receiptPath = join(box.root, 'workspace', '.agent-trails.json');
    const receiptBefore = readFileSync(receiptPath);

    const second = preview(box.root, 'free-private');
    assert.deepEqual(second.changes.map((change) => change.action), ['unchanged']);
    assert.equal(apply(box.root, 'free-private', second.digest).status, 0);
    assert.deepEqual(readFileSync(receiptPath), receiptBefore);

    const replacement = preview(box.root, 'included-private');
    writeFileSync(target(box.root), 'third-party-edit');
    const stale = apply(box.root, 'included-private', replacement.digest);
    assert.equal(stale.status, 1);
    assert.equal(stale.stderr.trim(), 'error: transaction concurrent-edit');
    assert.equal(readFileSync(target(box.root), 'utf8'), 'third-party-edit');

    assert.equal(rollback(box.root, 'free-private', first.digest).status, 1);
    writeFileSync(target(box.root), initialBytes);
    chmodSync(target(box.root), 0o600);
    assert.equal(rollback(box.root, 'free-private', first.digest).status, 0);
    assert.equal(existsSync(target(box.root)), false);

    const switched = preview(box.root, 'included-private');
    assert.equal(apply(box.root, 'included-private', switched.digest).status, 0);
    const switchedBytes = readFileSync(target(box.root), 'utf8');
    assert.notEqual(switchedBytes, initialBytes);
    assert.equal(rollback(box.root, 'included-private', switched.digest).status, 0);
    assert.equal(existsSync(target(box.root)), false);
  } finally {
    box.cleanup();
  }
});

test('group switch replace undo restores the prior group byte-exactly and port changes the digest', () => {
  const box = sandbox();
  try {
    const first = preview(box.root, 'free-private');
    assert.equal(apply(box.root, 'free-private', first.digest).status, 0);
    const firstBytes = readFileSync(target(box.root), 'utf8');

    const switched = preview(box.root, 'included-private');
    assert.equal(switched.changes[0]?.action, 'replace');
    assert.equal(apply(box.root, 'included-private', switched.digest).status, 0);
    const switchedBytes = readFileSync(target(box.root), 'utf8');
    assert.notEqual(switchedBytes, firstBytes);

    assert.equal(rollback(box.root, 'included-private', switched.digest).status, 0);
    assert.equal(readFileSync(target(box.root), 'utf8'), firstBytes);
    const restored = JSON.parse(readFileSync(target(box.root), 'utf8')) as {
      plugins: { options: { group?: string } }[];
    };
    assert.equal(restored.plugins[0]?.options.group, 'free-private');

    const otherPort = cli(['setup', 'preview', '--desktop', 'free-private', '--demo', '--sandbox', box.root, '--port', '47822', '--json']);
    assert.equal(otherPort.status, 0, otherPort.stderr);
    const otherDigest = (JSON.parse(otherPort.stdout) as { digest: string }).digest;
    assert.notEqual(otherDigest, preview(box.root, 'free-private').digest);
  } finally {
    box.cleanup();
  }
});

test('rollback bypasses overlays but still enforces receipt and group guard', () => {
  const box = sandbox();
  try {
    const first = preview(box.root, 'free-private');
    assert.equal(apply(box.root, 'free-private', first.digest).status, 0);
    writeFileSync(join(box.root, 'workspace', 'opencode.jsonc'), '{}');
    mkdirSync(join(box.root, 'workspace', '.opencode'));
    writeFileSync(join(box.root, 'opencode.json'), '{}');

    const wrongGroup = rollback(box.root, 'included-private', first.digest);
    assert.equal(wrongGroup.status, 1);
    assert.equal(wrongGroup.stderr.trim(), 'error: transaction group-mismatch');
    assert.equal(existsSync(target(box.root)), true);

    const restored = rollback(box.root, 'free-private', first.digest);
    assert.equal(restored.status, 0, restored.stderr);
    assert.deepEqual(JSON.parse(restored.stdout), { restored: true });
    assert.equal(existsSync(target(box.root)), false);
  } finally {
    box.cleanup();
  }
});

test('insecure workspace mode is rejected before desktop transaction mutation', () => {
  const box = sandbox();
  try {
    chmodSync(join(box.root, 'workspace'), 0o755);
    const result = cli(['setup', 'preview', ...argsFor(box.root, 'free-private'), '--json']);
    assert.equal(result.status, 1);
    assert.equal(result.stderr.trim(), 'error: transaction insecure-root');
    assert.equal(existsSync(target(box.root)), false);
  } finally {
    box.cleanup();
  }
});
