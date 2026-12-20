import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import test from 'node:test';
import { applySandbox, previewSandbox, rollbackSandbox, teamSandbox, SandboxError, type TeamClient } from '../src/sandbox.ts';
import { projectProfiles } from '../src/setup.ts';
import { teamInputs } from '../src/team.ts';
import { TransactionError } from '../src/transaction.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const port = 47821;

function sandbox() {
  const rootPath = mkdtempSync(join(tmpdir(), 'agent-trails-team-'));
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

function target(rootPath: string): string {
  return join(rootPath, 'workspace', 'opencode.json');
}

for (const client of ['devin-acp', 'opencode-desktop'] as TeamClient[]) {
  test(`team sandbox preview, apply, and rollback bind the ${client} client explicitly`, () => {
    const box = sandbox();
    try {
      const team = teamSandbox(box.root, port, client);
      const preview = team.preview();
      assert.match(preview.digest, /^[0-9a-f]{64}$/);

      const applied = team.apply(preview.digest);
      assert.equal(applied.verified, true);
      assert.equal(statSync(target(box.root)).mode & 0o777, 0o600);
      const installed = JSON.parse(readFileSync(target(box.root), 'utf8')) as {
        default_agent: string;
        model: string;
        agents: Record<string, { steps: number; permissions: { action: string; resource: string; effect: string }[] }>;
        plugins: { options: { client: string; group: string; teamPort: number; workers: unknown[] } }[];
      };
      assert.equal(installed.default_agent, 'team');
      assert.equal(installed.model, 'example-vendor/team/lead-a');
      assert.equal(installed.plugins[0]?.options.client, client);
      assert.equal(installed.plugins[0]?.options.group, 'free-private');
      assert.equal(installed.plugins[0]?.options.teamPort, port);
      assert.equal((installed.plugins[0]?.options.workers ?? []).length, 8);
      assert.deepEqual(installed.agents.team?.permissions, [{ action: '*', resource: '*', effect: 'deny' }]);
      assert.equal(installed.agents.team?.steps, 1);
      for (const agent of ['research', 'writer', 'reviewer', 'build', 'plan']) {
        assert.equal(installed.agents[agent]?.steps, 2);
        assert.equal(installed.agents[agent]?.permissions[0]?.effect, 'deny');
      }
      assert.equal(installed.agents.writer?.permissions[1]?.action, 'edit');
      assert.equal(installed.agents.research?.permissions[1]?.action, 'read');
      assert.equal(installed.agents.reviewer?.permissions[1]?.action, 'read');
      assert.equal(installed.agents.plan?.permissions[1]?.action, 'read');

      const rolledBack = team.rollback(preview.digest);
      assert.deepEqual(rolledBack, { restored: true });
      assert.equal(existsSync(target(box.root)), false);
    } finally {
      box.cleanup();
    }
  });
}

test('team digests differ by client, port, and root and reject foreign application', () => {
  const one = sandbox();
  const two = sandbox();
  try {
    const first = teamSandbox(one.root, port, 'devin-acp').preview();
    const second = teamSandbox(two.root, port, 'devin-acp').preview();
    const otherClient = teamSandbox(one.root, port, 'opencode-desktop').preview();
    const otherPort = teamSandbox(one.root, port + 1, 'devin-acp').preview();
    assert.notEqual(first.digest, second.digest);
    assert.notEqual(first.digest, otherClient.digest);
    assert.notEqual(first.digest, otherPort.digest);

    assert.throws(() => teamSandbox(two.root, port, 'devin-acp').apply(first.digest), TransactionError);
    assert.throws(() => teamSandbox(one.root, port, 'opencode-desktop').apply(first.digest), TransactionError);
    assert.equal(existsSync(target(one.root)), false);
  } finally {
    one.cleanup();
    two.cleanup();
  }
});

test('team sandbox rejects overrides and invalid scopes before mutation', () => {
  for (const relative of ['opencode.jsonc', join('workspace', 'opencode.jsonc'), join('workspace', '.opencode')]) {
    const box = sandbox();
    try {
      writeFileSync(join(box.root, relative), '{}');
      assert.throws(() => teamSandbox(box.root, port, 'devin-acp').preview(), SandboxError);
      assert.equal(existsSync(target(box.root)), false);
    } finally {
      box.cleanup();
    }
  }

  assert.throws(() => teamSandbox('/not-used', 80, 'devin-acp').preview(), SandboxError);
  assert.throws(() => teamSandbox('/not-used', port, 'other-client' as TeamClient), SandboxError);
});

test('team rollback cannot undo an ordinary desktop document, then ordinary rollback restores it', () => {
  const box = sandbox();
  try {
    const { inputs } = teamInputs();
    const profiles = projectProfiles(inputs, {});
    const input = { root: box.root, port, profiles, inputs, full: false, desktop: 'free-private' as const };
    const ordinary = previewSandbox(input);
    applySandbox({ ...input, digest: ordinary.digest });
    assert.equal(existsSync(target(box.root)), true);

    assert.throws(
      () => teamSandbox(box.root, port, 'opencode-desktop').rollback(ordinary.digest),
      (error: unknown) => error instanceof TransactionError && error.code === 'group-mismatch',
    );
    assert.equal(existsSync(target(box.root)), true);

    const restored = rollbackSandbox(box.root, port, ordinary.digest, 'free-private');
    assert.deepEqual(restored, { restored: true });
    assert.equal(existsSync(target(box.root)), false);
  } finally {
    box.cleanup();
  }
});

test('ordinary desktop rollback cannot undo team documents and team rollback cannot undo ordinary ones', () => {
  const box = sandbox();
  try {
    const team = teamSandbox(box.root, port, 'opencode-desktop');
    const preview = team.preview();
    team.apply(preview.digest);
    assert.throws(
      () => rollbackSandbox(box.root, port, preview.digest, 'free-private'),
      (error: unknown) => error instanceof TransactionError && error.code === 'group-mismatch',
    );
    assert.equal(existsSync(target(box.root)), true);
    assert.throws(
      () => teamSandbox(box.root, port, 'devin-acp').rollback(preview.digest),
      (error: unknown) => error instanceof TransactionError && error.code === 'group-mismatch',
    );
    assert.equal(existsSync(target(box.root)), true);
    team.rollback(preview.digest);
    assert.equal(existsSync(target(box.root)), false);
  } finally {
    box.cleanup();
  }
});

type PluginEvent = {
  kind: string;
  agent: string;
  sessionID?: string;
  model: { providerID: string; id: string; variant?: string };
  headers: Record<string, string>;
};

type PluginContext = {
  app: { version: string };
  location: { directory: string };
  options: Record<string, unknown>;
  model: { transform: (edit: (editor: unknown) => void) => Promise<void> | void };
  session: { hook: (name: string, handler: (event: PluginEvent) => unknown) => Promise<void> | void };
};

type Plugin = { setup: (ctx: PluginContext) => Promise<void> };

const plugin = (await import(pathToFileURL(join(root, 'adapters', 'devin-acp', 'index.js')).href)).default as Plugin;

const WORKERS = [
  { agent: 'team', id: 'example-vendor/team/lead-a', effort: 'medium' },
  { agent: 'research', id: 'example-vendor/team/research-a', effort: 'medium' },
  { agent: 'writer', id: 'example-vendor/team/writer-a', effort: 'medium' },
  { agent: 'reviewer', id: 'example-vendor/team/reviewer-a', effort: 'medium' },
];

async function teamHarness(options: Record<string, unknown> = {}, env = 'devin-acp') {
  const workspace = join(root, 'sandbox-workspace');
  const hooks = new Map<string, (event: PluginEvent) => unknown>();
  const editor = {
    list() {
      return [
        { providerID: 'example-vendor', id: 'team/lead-a' },
        { providerID: 'other-vendor', id: 'model-x' },
      ];
    },
    remove() {},
  };
  const priorClient = process.env.AGENT_TRAILS_CLIENT;
  if (env === undefined) delete process.env.AGENT_TRAILS_CLIENT;
  else process.env.AGENT_TRAILS_CLIENT = env;
  try {
    await plugin.setup({
      app: { version: '2.6.6' },
      location: { directory: workspace },
      options: {
        workspace,
        client: 'devin-acp',
        group: 'free-private',
        teamPort: port,
        workers: WORKERS,
        ...options,
      },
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
  return { handler };
}

function teamRequest(overrides: Partial<Omit<PluginEvent, 'model'>> & { model?: Partial<PluginEvent['model']> } = {}): PluginEvent {
  const { model: modelOverrides, ...rest } = overrides;
  return {
    kind: 'primary',
    agent: 'writer',
    sessionID: 'session-1',
    model: {
      providerID: modelOverrides?.providerID ?? 'example-vendor',
      id: modelOverrides?.id ?? 'team/writer-a',
      variant: modelOverrides !== undefined && 'variant' in modelOverrides ? modelOverrides.variant : 'medium',
    },
    headers: {},
    ...rest,
  };
}

function stubFetch(status = 204) {
  const calls: unknown[] = [];
  const prior = globalThis.fetch;
  globalThis.fetch = (async (...args: unknown[]) => {
    calls.push(args);
    return { status } as Response;
  }) as typeof fetch;
  return {
    calls,
    restore() {
      globalThis.fetch = prior;
    },
  };
}

test('team plugin gates valid exact worker requests through the authorize endpoint', async () => {
  const { handler } = await teamHarness();
  const fetchStub = stubFetch(204);
  try {
    const event = teamRequest();
    await handler(event);
    assert.equal(fetchStub.calls.length, 1);
    const [url, init] = fetchStub.calls[0] as [string, { method: string; body: string }];
    assert.equal(url, `http://127.0.0.1:${port}/team/authorize`);
    assert.equal(init.method, 'POST');
    const body = JSON.parse(init.body) as Record<string, unknown>;
    assert.deepEqual(body, {
      sessionID: 'session-1',
      agent: 'writer',
      id: 'example-vendor/team/writer-a',
      effort: 'medium',
    });
    assert.equal(event.headers['x-agent-trails-kind'], 'primary');
    assert.equal(event.headers['x-agent-trails-agent'], 'writer');
  } finally {
    fetchStub.restore();
  }
});

test('team plugin denies non-204 gate responses', async () => {
  const { handler } = await teamHarness();
  for (const status of [200, 403, 500]) {
    const fetchStub = stubFetch(status);
    try {
      await assert.rejects(async () => { await handler(teamRequest()); }, /Blocked by ACP profile/);
    } finally {
      fetchStub.restore();
    }
  }
});

test('missing or wrong worker, title, child, and malformed session fail before the gate', async () => {
  const { handler } = await teamHarness();
  const fetchStub = stubFetch(204);
  try {
    await assert.rejects(async () => { await handler(teamRequest({ agent: 'general' })); }, /Blocked by ACP profile/);
    await assert.rejects(async () => { await handler(teamRequest({ model: { id: 'team/research-a' } })); }, /Blocked by ACP profile/);
    await assert.rejects(async () => { await handler(teamRequest({ model: { variant: 'high' } })); }, /Blocked by ACP profile/);
    await assert.rejects(async () => { await handler(teamRequest({ kind: 'title' })); }, /Blocked by ACP profile: title/);
    await assert.rejects(async () => { await handler(teamRequest({ kind: 'subagent' })); }, /Blocked by ACP profile/);
    await assert.rejects(async () => { await handler(teamRequest({ sessionID: undefined })); }, /Blocked by ACP profile/);
    await assert.rejects(async () => { await handler(teamRequest({ sessionID: '' })); }, /Blocked by ACP profile/);
    assert.equal(fetchStub.calls.length, 0);
  } finally {
    fetchStub.restore();
  }
});

test('manual build and plan modes use only the lead model in team scope', async () => {
  const { handler } = await teamHarness();
  const fetchStub = stubFetch(204);
  try {
    for (const agent of ['build', 'plan']) {
      const event = teamRequest({ agent, model: { id: 'team/lead-a' } });
      await handler(event);
    }
    assert.equal(fetchStub.calls.length, 2);
    await assert.rejects(async () => { await handler(teamRequest({ agent: 'build', model: { id: 'team/writer-a' } })); }, /Blocked by ACP profile/);
    assert.equal(fetchStub.calls.length, 2);
  } finally {
    fetchStub.restore();
  }
});

test('invalid team options fail closed while ordinary harness stays synchronous', async () => {
  for (const broken of [
    { teamPort: 80 },
    { teamPort: '47821' },
    { group: 'not-a-group' },
    { workers: [] },
    { workers: [{ agent: 'writer', id: 'no-slash', effort: 'medium' }] },
    { workers: [{ agent: 'writer', id: 'bad vendor/model', effort: 'medium' }] },
    { workers: [{ agent: 'writer', id: 'vendor/', effort: 'medium' }] },
    { workers: [
      { agent: 'team', id: 'alpha-vendor/lead', effort: 'default' },
      { agent: 'writer', id: 'alpha-vendor/lead', effort: 'default' },
    ] },
    { workers: [
      { agent: 'team', id: 'alpha-vendor/lead', effort: '   ' },
    ] },
    { workers: [
      { agent: 'team', id: 'alpha-vendor/lead', effort: 'medium\n' },
    ] },
    { workers: [
      { agent: 'team', id: 'alpha-vendor/lead-1', effort: 'default' },
      { agent: 'team', id: 'alpha-vendor/lead-2', effort: 'default' },
    ] },
    { workers: WORKERS.filter((worker) => worker.agent !== 'team') },
  ]) {
    const { handler } = await teamHarness(broken);
    const fetchStub = stubFetch(204);
    try {
      assert.throws(() => handler(teamRequest()), /Blocked by ACP profile/);
      assert.equal(fetchStub.calls.length, 0);
    } finally {
      fetchStub.restore();
    }
  }

  const ordinary = await teamHarness({ teamPort: undefined, workers: undefined, choices: [
    { id: 'example-vendor/team/lead-a', effort: 'medium' },
  ] });
  const syncEvent = teamRequest({ agent: 'build', model: { id: 'team/lead-a' } });
  const outcome = ordinary.handler(syncEvent);
  assert.equal(outcome instanceof Promise, false);
  assert.equal(syncEvent.headers['x-agent-trails-kind'], 'primary');
});

test('team plugin accepts non-example-vendor workers across groups and enforces exact effort', async () => {
  const realWorkers = [
    { agent: 'team', id: 'alpha-vendor/lead-a', effort: 'default' },
    { agent: 'writer', id: 'beta-vendor/writer-a', effort: 'medium' },
    { agent: 'reviewer', id: 'gamma-vendor/reviewer-a', effort: 'default' },
  ];
  for (const group of ['included-private', 'free-public'] as const) {
    const { handler } = await teamHarness({
      client: 'opencode-desktop',
      group,
      workers: realWorkers,
    }, 'opencode-desktop');
    const fetchStub = stubFetch(204);
    try {
      const leadEvent = teamRequest({
        agent: 'team',
        model: { providerID: 'alpha-vendor', id: 'lead-a', variant: undefined },
      });
      await handler(leadEvent);
      const writerEvent = teamRequest({
        agent: 'writer',
        model: { providerID: 'beta-vendor', id: 'writer-a', variant: 'medium' },
      });
      await handler(writerEvent);
      assert.equal(fetchStub.calls.length, 2);

      await assert.rejects(
        async () => {
          await handler(teamRequest({
            agent: 'writer',
            model: { providerID: 'beta-vendor', id: 'writer-a', variant: undefined },
          }));
        },
        /Blocked by ACP profile/,
      );
      assert.equal(fetchStub.calls.length, 2);
    } finally {
      fetchStub.restore();
    }
  }
});
