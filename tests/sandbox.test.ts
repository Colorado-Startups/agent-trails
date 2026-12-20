import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import test from 'node:test';
import type { Group } from '../src/types.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const cliPath = join(root, 'src', 'cli.ts');
const port = 47821;

function cli(args: readonly string[]) {
  return spawnSync(process.execPath, [cliPath, ...args], { encoding: 'utf8' });
}

function sandbox() {
  const rootPath = mkdtempSync(join(tmpdir(), 'agent-trails-test-'));
  mkdirSync(join(rootPath, 'workspace'));
  return {
    root: rootPath,
    cleanup() {
      rmSync(rootPath, { recursive: true, force: true });
    },
  };
}

function baseArgs(rootPath: string) {
  return ['--demo', '--public-cleared', '--sandbox', rootPath, '--port', String(port)];
}

function previewJson(rootPath: string) {
  const result = cli(['setup', 'preview', ...baseArgs(rootPath), '--json']);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout) as {
    digest: string;
    changes: { group: Group; action: string; diff: unknown[] }[];
    profiles: unknown[];
  };
}

function forbiddenKeys(value: unknown, keys = new Set(['favorite', 'favorites', 'session', 'sessions'])): string[] {
  if (Array.isArray(value)) return value.flatMap((entry) => forbiddenKeys(entry, keys));
  if (value === null || typeof value !== 'object') return [];
  return Object.entries(value as Record<string, unknown>).flatMap(([key, entry]) => [
    ...(keys.has(key) ? [key] : []),
    ...forbiddenKeys(entry, keys),
  ]);
}

test('sandbox preview requires public clearance and returns digest, changes, and profiles without paths', () => {
  const box = sandbox();
  try {
    const blocked = cli(['setup', 'preview', '--demo', '--sandbox', box.root, '--port', String(port), '--json']);
    assert.equal(blocked.status, 1);
    assert.equal(blocked.stderr.trim(), 'error: sandbox profile-blocked');

    const preview = previewJson(box.root);
    assert.match(preview.digest, /^[0-9a-f]{64}$/);
    assert.deepEqual(preview.changes.map((change) => [change.group, change.action]), [
      ['free-private', 'create'],
      ['free-public', 'create'],
      ['included-private', 'create'],
    ]);
    assert.equal(preview.profiles.length, 3);
    const serialized = JSON.stringify(preview);
    assert.equal(serialized.includes(box.root), false);
    assert.equal(serialized.includes(root), false);
    assert.equal(serialized.includes('<path>'), true);
    assert.deepEqual(Object.keys(preview).sort(), ['changes', 'digest', 'profiles']);
  } finally {
    box.cleanup();
  }
});

test('sandbox apply writes verified synthetic files without favorite or session changes and rollback restores absence', () => {
  const box = sandbox();
  try {
    const sentinelFavorite = join(box.root, 'workspace', 'favorite.json');
    const sentinelSession = join(box.root, 'workspace', 'session.json');
    writeFileSync(sentinelFavorite, 'favorite-sentinel');
    writeFileSync(sentinelSession, 'session-sentinel');

    const preview = previewJson(box.root);
    const applied = cli(['setup', 'apply', ...baseArgs(box.root), '--digest', preview.digest, '--json']);
    assert.equal(applied.status, 0, applied.stderr);
    assert.deepEqual(JSON.parse(applied.stdout), { digest: preview.digest, verified: true });

    for (const group of ['free-private', 'free-public', 'included-private'] as const) {
      const target = join(box.root, `acp-${group}.json`);
      assert.equal(statSync(target).mode & 0o777, 0o600);
      const parsed = JSON.parse(readFileSync(target, 'utf8')) as Record<string, unknown>;
      assert.equal(parsed.update, 'disable');
      assert.equal(parsed.default_agent, 'build');
      assert.equal(typeof parsed.model, 'string');
      assert.equal((parsed.model as string).startsWith('example-vendor/'), true);
      assert.deepEqual(forbiddenKeys(parsed), []);
      const providers = parsed.providers as Record<string, { models: Record<string, { variants: unknown[] }> }>;
      assert.deepEqual(Object.keys(providers), ['example-vendor']);
      for (const model of Object.values(providers['example-vendor'].models)) assert.ok(model.variants.length > 0);
    }
    assert.equal(readFileSync(sentinelFavorite, 'utf8'), 'favorite-sentinel');
    assert.equal(readFileSync(sentinelSession, 'utf8'), 'session-sentinel');

    const rolledBack = cli(['setup', 'rollback', ...baseArgs(box.root), '--digest', preview.digest, '--json']);
    assert.equal(rolledBack.status, 0, rolledBack.stderr);
    assert.deepEqual(JSON.parse(rolledBack.stdout), { restored: true });
    for (const group of ['free-private', 'free-public', 'included-private'] as const) {
      assert.equal(existsSync(join(box.root, `acp-${group}.json`)), false);
    }
    assert.equal(readFileSync(sentinelFavorite, 'utf8'), 'favorite-sentinel');
    assert.equal(readFileSync(sentinelSession, 'utf8'), 'session-sentinel');
  } finally {
    box.cleanup();
  }
});

test('override files at root or workspace are rejected before mutation and rollback does not need evidence', () => {
  for (const relative of ['opencode.json', join('workspace', 'opencode.jsonc')]) {
    const box = sandbox();
    try {
      writeFileSync(join(box.root, relative), '{}');
      const result = cli(['setup', 'preview', ...baseArgs(box.root), '--json']);
      assert.equal(result.status, 1);
      assert.equal(result.stderr.trim(), 'error: sandbox override-conflict');
      assert.equal(existsSync(join(box.root, 'acp-free-private.json')), false);
    } finally {
      box.cleanup();
    }
  }

  const box = sandbox();
  try {
    const preview = previewJson(box.root);
    const applied = cli(['setup', 'apply', ...baseArgs(box.root), '--digest', preview.digest]);
    assert.equal(applied.status, 0, applied.stderr);
    writeFileSync(join(box.root, 'workspace', 'opencode.json'), '{}');
    const rolledBack = cli(['setup', 'rollback', '--demo', '--sandbox', box.root, '--port', String(port), '--digest', preview.digest, '--json']);
    assert.equal(rolledBack.status, 0, rolledBack.stderr);
    assert.deepEqual(JSON.parse(rolledBack.stdout), { restored: true });
  } finally {
    box.cleanup();
  }
});

test('sandbox validation rejects malformed roots, ports, digests, and non-demo apply', () => {
  const box = sandbox();
  try {
    const wrongName = join(tmpdir(), 'not-agent-trails');
    const badRoot = cli(['setup', 'preview', '--demo', '--sandbox', wrongName, '--port', String(port)]);
    assert.equal(badRoot.status, 1);
    assert.equal(badRoot.stderr.trim(), 'error: sandbox invalid-sandbox');

    const badPort = cli(['setup', 'preview', '--demo', '--sandbox', box.root, '--port', '80']);
    assert.equal(badPort.status, 2);
    assert.equal(badPort.stderr.trim(), 'error: port-invalid');

    const missingDigest = cli(['setup', 'apply', ...baseArgs(box.root)]);
    assert.equal(missingDigest.status, 2);
    assert.equal(missingDigest.stderr.trim(), 'error: digest-required');

    const forbiddenDigest = cli(['setup', 'preview', ...baseArgs(box.root), '--digest', '0'.repeat(64)]);
    assert.equal(forbiddenDigest.status, 2);
    assert.equal(forbiddenDigest.stderr.trim(), 'error: digest-forbidden');

    const nonDemo = cli([
      'setup', 'apply', '--catalog', 'x', '--inventory', 'x', '--prices', 'x',
      '--sandbox', box.root, '--port', String(port), '--digest', '0'.repeat(64),
    ]);
    assert.equal(nonDemo.status, 2);
    assert.equal(nonDemo.stderr.trim(), 'error: invalid arguments; run setup preview with --help for usage');

    const preview = previewJson(box.root);
    const wrongDigest = `${preview.digest[0] === '0' ? '1' : '0'}${preview.digest.slice(1)}`;
    const mismatched = cli(['setup', 'apply', ...baseArgs(box.root), '--digest', wrongDigest]);
    assert.equal(mismatched.status, 1);
    assert.equal(mismatched.stderr.trim(), 'error: transaction digest-mismatch');
  } finally {
    box.cleanup();
  }
});

type PluginEvent = {
  kind: string;
  agent: string;
  model: { providerID: string; id: string; variant?: string };
  headers: Record<string, string>;
};

type PluginContext = {
  app: { version: string };
  location: { directory: string };
  options: { workspace: string; choices: { id: string; effort: string }[]; client?: string };
  model: { transform: (edit: (editor: unknown) => void) => Promise<void> | void };
  session: { hook: (name: string, handler: (event: PluginEvent) => void) => Promise<void> | void };
};

type Plugin = { setup: (ctx: PluginContext) => Promise<void> };

const plugin = (await import(pathToFileURL(join(root, 'adapters', 'devin-acp', 'index.js')).href)).default as Plugin;

async function pluginHarness(options: { workspace?: string; location?: string; client?: string; optionClient?: string; version?: string } = {}) {
  const workspace = options.workspace ?? join(root, 'sandbox-workspace');
  const location = options.location ?? workspace;
  const choices = [
    { id: 'example-vendor/model-a', effort: 'medium' },
    { id: 'example-vendor/model-b', effort: 'default' },
  ];
  const removed: string[] = [];
  const hooks = new Map<string, (event: PluginEvent) => void>();
  const editor = {
    list() {
      return [
        { providerID: 'example-vendor', id: 'model-a' },
        { providerID: 'other-vendor', id: 'model-x' },
      ];
    },
    remove(providerID: string, id: string) {
      removed.push(`${providerID}/${id}`);
    },
  };
  const priorClient = process.env.AGENT_TRAILS_CLIENT;
  if (options.client === undefined) process.env.AGENT_TRAILS_CLIENT = 'devin-acp';
  else process.env.AGENT_TRAILS_CLIENT = options.client;
  try {
    await plugin.setup({
      app: { version: options.version ?? '2.6.3' },
      location: { directory: location },
      options: { workspace, choices, ...(options.optionClient === undefined ? {} : { client: options.optionClient }) },
      model: {
        transform(edit) {
          edit(editor);
        },
      },
      session: {
        hook(name, handler) {
          hooks.set(name, handler);
        },
      },
    });
  } finally {
    if (priorClient === undefined) delete process.env.AGENT_TRAILS_CLIENT;
    else process.env.AGENT_TRAILS_CLIENT = priorClient;
  }
  const handler = hooks.get('model.request');
  assert.ok(handler);
  return { removed, handler };
}

function request(overrides: Partial<Omit<PluginEvent, 'model'>> & { model?: Partial<PluginEvent['model']> } = {}): PluginEvent {
  const { model: modelOverrides, ...eventOverrides } = overrides;
  return {
    kind: 'primary',
    agent: 'build',
    model: {
      providerID: modelOverrides?.providerID ?? 'example-vendor',
      id: modelOverrides?.id ?? 'model-a',
      variant: modelOverrides?.variant ?? 'medium',
    },
    headers: {},
    ...eventOverrides,
  };
}

test('plugin accepts scoped build and plan requests and marks their headers', async () => {
  const { handler, removed } = await pluginHarness();
  assert.deepEqual(removed, ['other-vendor/model-x']);
  for (const agent of ['build', 'plan']) {
    const event = request({ agent });
    handler(event);
    assert.equal(event.headers['x-agent-trails-kind'], 'primary');
    assert.equal(event.headers['x-agent-trails-agent'], agent);
  }
  assert.throws(() => handler(request({ agent: 'general' })), /Blocked by ACP profile/);
});

test('plugin rejects title, compaction, generate, and subagent request kinds with payload-free reasons', async () => {
  const { handler } = await pluginHarness();
  assert.throws(() => handler(request({ kind: 'title' })), /^Error: Blocked by ACP profile: title$/);
  for (const kind of ['compaction', 'generate', 'subagent']) {
    assert.throws(() => handler(request({ kind })), /^Error: Blocked by ACP profile$/);
  }
});

test('plugin rejects mismatched effort, model, project, client, and unexpected models', async () => {
  const scoped = await pluginHarness();
  assert.throws(() => scoped.handler(request({ model: { variant: 'high' } })), /Blocked by ACP profile/);
  assert.throws(() => scoped.handler(request({ model: { id: 'unknown-model' } })), /Blocked by ACP profile/);
  assert.throws(() => scoped.handler(request({ model: { id: 'model-b', variant: 'medium' } })), /Blocked by ACP profile/);

  const mismatchedProject = await pluginHarness({ location: join(root, 'other-project') });
  assert.throws(() => mismatchedProject.handler(request()), /Blocked by ACP profile/);

  const mismatchedClient = await pluginHarness({ client: 'other-client' });
  assert.throws(() => mismatchedClient.handler(request()), /Blocked by ACP profile/);
  assert.deepEqual(mismatchedClient.removed, ['example-vendor/model-a', 'other-vendor/model-x']);
});

test('plugin accepts the desktop client only when both scoped config and environment select it', async () => {
  const desktop = await pluginHarness({ client: 'opencode-desktop', optionClient: 'opencode-desktop' });
  const event = request();
  desktop.handler(event);
  assert.equal(event.headers['x-agent-trails-kind'], 'primary');
  assert.deepEqual(desktop.removed, ['other-vendor/model-x']);

  const missingOption = await pluginHarness({ client: 'opencode-desktop' });
  assert.throws(() => missingOption.handler(request()), /Blocked by ACP profile/);
  const mismatchedEnvironment = await pluginHarness({ client: 'devin-acp', optionClient: 'opencode-desktop' });
  assert.throws(() => mismatchedEnvironment.handler(request()), /Blocked by ACP profile/);

  const verified266 = await pluginHarness({ version: '2.6.6' });
  const event266 = request();
  verified266.handler(event266);
  assert.equal(event266.headers['x-agent-trails-kind'], 'primary');
  assert.deepEqual(verified266.removed, ['other-vendor/model-x']);

  const unverified267 = await pluginHarness({ version: '2.6.7' });
  assert.throws(() => unverified267.handler(request()), /Blocked by ACP profile/);
  assert.deepEqual(unverified267.removed, ['example-vendor/model-a', 'other-vendor/model-x']);
});
