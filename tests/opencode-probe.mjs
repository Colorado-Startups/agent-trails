// Opt-in macOS check of the Desktop backend, not a native picker test.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { probeTeam } from './team-probe.mjs';

const binary = '/Applications/OpenCode.app/Contents/Resources/opencode-cli';
const VERIFIED_VERSIONS = ['2.6.3', '2.6.6'];
const installedVersion = readFileSync(`${binary}.version`, 'utf8').trim();
const plugin = realpathSync(fileURLToPath(new URL('../adapters/devin-acp', import.meta.url)));
const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const profiles = {
  'free-private': ['example-model', 'Example Model', 'medium'],
  'included-private': ['included-model:3.0', 'Included Model', 'medium'],
  'free-public': ['public/model:2.0', 'Public Model', 'high'],
};
const roots = [];
const projects = [];
let stop;
let phase = 'version';

function temporary() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agent-trails-')));
  roots.push(root);
  return root;
}

function reply(tool, serial) {
  const delta = tool ? { tool_calls: [{ index: 0, id: `call_${serial}`, type: 'function',
    function: { name: tool.name, arguments: JSON.stringify(tool.input) } }] } : { content: 'Synthetic reply' };
  const chunks = [
    { choices: [{ delta: { role: 'assistant' }, finish_reason: null }] },
    { choices: [{ delta, finish_reason: null }] },
    { choices: [{ delta: {}, finish_reason: tool ? 'tool_calls' : 'stop' }] },
    { choices: [], usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } },
  ];
  return chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n';
}

async function project(marker, group) {
  const root = temporary();
  const directory = join(root, 'workspace');
  mkdirSync(directory, { mode: 0o700 });
  const p = { root, directory, marker, group, count: 0, prohibited: 0 };
  projects.push(p);
  p.recorder = createServer(async (req, res) => {
    let body = '';
    for await (const part of req) body += part;
    let model;
    try { model = JSON.parse(body).model; } catch { /* Malformed traffic is prohibited. */ }
    const allowed = p.agent && req.method === 'POST' && req.url === '/v1/chat/completions' &&
      req.headers['x-agent-trails-kind'] === 'primary' && req.headers['x-agent-trails-agent'] === p.agent &&
      model === profiles[p.group][0] && body.includes(marker) &&
      !projects.some(other => other !== p && body.includes(other.marker));
    if (!allowed) {
      p.prohibited++;
      return res.writeHead(403).end();
    }
    p.count++;
    const next = p.tool;
    p.tool = undefined;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(reply(next, p.count));
  });
  p.recorder.listen(0, '127.0.0.1');
  await once(p.recorder, 'listening');
  return p;
}

function setup(p, action, group, digest) {
  const args = [cli, 'setup', action, '--demo', '--desktop', group, '--json', '--sandbox', p.root,
    '--port', String(p.recorder.address().port)];
  if (group === 'free-public' && action !== 'rollback') args.push('--public-cleared');
  if (digest) args.push('--digest', digest);
  const result = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 10000 });
  assert.equal(result.status, 0, `setup ${action} failed`);
  return JSON.parse(result.stdout);
}

function select(p, group) {
  const { digest } = setup(p, 'preview', group);
  assert.match(digest, /^[0-9a-f]{64}$/);
  assert.deepEqual(setup(p, 'apply', group, digest), { digest, verified: true });
  p.group = group;
  p.digest = digest;
}

async function start(home) {
  // The test lease authenticates only this disposable server. Never inherit user settings.
  const lease = randomBytes(32).toString('hex');
  const env = {
    PATH: '/usr/bin:/bin', HOME: home, USERPROFILE: home, TMPDIR: home,
    XDG_CONFIG_HOME: join(home, 'config'), XDG_DATA_HOME: join(home, 'data'),
    XDG_CACHE_HOME: join(home, 'cache'), XDG_STATE_HOME: join(home, 'state'),
    OPENCODE_DB: join(home, 'opencode.db'), OPENCODE_TEST_HOME: home,
    OPENCODE_PASSWORD: lease, OPENCODE_DISABLE_AUTOUPDATE: 'true', OPENCODE_DISABLE_MODELS_FETCH: 'true',
    OPENCODE_MODELS_PATH: join(home, 'models.json'), OPENCODE_FLAGS: '-full_codemode',
    AGENT_TRAILS_CLIENT: 'opencode-desktop',
  };
  const policy = `(version 1)(allow default)(deny network-outbound)
    (allow network-outbound (remote ip "localhost:*") (remote unix-socket))
    (deny file-read* (subpath "/Users"))
    (allow file-read-metadata (subpath ${JSON.stringify(join(plugin, '..'))}))
    (allow file-read* (subpath ${JSON.stringify(plugin)}))
    (deny file-write*)
    (allow file-write* (literal "/dev/null") ${roots.map(root => `(subpath ${JSON.stringify(root)})`).join(' ')})`;
  const child = spawn('/usr/bin/sandbox-exec',
    ['-p', policy, binary, '--print-logs', 'serve', '--stdio', '--hostname', '127.0.0.1', '--port', '0'],
    { cwd: home, env, stdio: ['pipe', 'pipe', 'pipe'] });
  let deniedTitles = 0;
  createInterface({ input: child.stderr }).on('line', line => {
    if (line.includes('Blocked by ACP profile: title')) deniedTitles++;
  });
  const closed = once(child, 'close');
  stop = async () => {
    child.stdin.end();
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
    try { await closed; } finally { clearTimeout(timer); }
  };
  const lines = createInterface({ input: child.stdout });
  const [line] = await Promise.race([
    once(lines, 'line', { signal: AbortSignal.timeout(20000) }),
    closed.then(() => { throw new Error('Server exited before readiness'); }),
  ]);
  const { url } = JSON.parse(line);
  assert.ok(/^http:\/\/127\.0\.0\.1:\d+\/?$/.test(url));
  return async (path, body, directory, method = body === undefined ? 'GET' : 'POST') => {
    const endpoint = new URL(`/api/${path}`, url);
    if (directory) endpoint.searchParams.set('location[directory]', directory);
    const previous = deniedTitles;
    const response = await fetch(endpoint, {
      method, redirect: 'error', signal: AbortSignal.timeout(30000),
      headers: { authorization: `Basic ${Buffer.from(`opencode:${lease}`).toString('base64')}`,
        'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    // 2.6.3 masks plugin exceptions as UnknownError. A generic 500 alone proves nothing.
    if (method === 'PATCH' && body.title === '') {
      assert.equal(response.status, 500);
      assert.equal((await response.json())._tag, 'UnknownError');
      for (let i = 0; i < 20 && deniedTitles === previous; i++) await delay(50);
      assert.ok(deniedTitles > previous);
      return;
    }
    if (!response.ok) {
      console.error('Unexpected HTTP status', response.status, path.replace(/session\/[^/]+/g, 'session/:id'));
      throw new Error('API request failed');
    }
    if (response.status === 204) return;
    const result = await response.json();
    return result.data ?? result;
  };
}

function ref(group) {
  const [id, , variant] = profiles[group];
  return { providerID: 'example-vendor', id, variant };
}

async function pluginReady(api, directory) {
  // The first model snapshot can precede settlement of the location's plugins.
  const deadline = Date.now() + 10000;
  for (;;) {
    const plugins = await api('plugin', undefined, directory);
    const scoped = plugins.find(item => item.id === 'agent-trails.devin-acp');
    if (scoped?.state.status === 'active') {
      assert.ok(scoped.source.type === 'local' && scoped.source.path === plugin);
      return;
    }
    assert.ok(Date.now() < deadline, 'Profile plugin did not activate');
    await delay(100);
  }
}

async function inspect(api, p) {
  const [id, label, effort] = profiles[p.group];
  await pluginReady(api, p.directory);
  const sources = await api('config', undefined, p.directory);
  const docs = sources.filter(source => source.type === 'document');
  assert.ok(docs.length === 1 && docs[0].path === join(p.directory, 'opencode.json'));
  assert.equal(docs[0].info.default_agent, 'build');
  assert.equal(docs[0].info.update, 'disable');
  const models = await api('model', undefined, p.directory);
  const current = await api('model/default', undefined, p.directory);
  assert.deepEqual(models.map(m => [m.providerID, m.id, m.name, m.variants.map(v => v.id)]),
    [['example-vendor', id, `01 Lead: ${label}`, [effort]]]);
  assert.equal(current.providerID, 'example-vendor');
  assert.equal(current.id, id);
}

async function fresh(api, p) {
  await inspect(api, p);
  const session = await api('session', { location: { directory: p.directory } });
  assert.ok(session.location.directory === p.directory);
  assert.ok(session.projectID);
  p.projectID ??= session.projectID;
  assert.equal(session.projectID, p.projectID);
  if (session.model) assert.equal(session.model.id, profiles[p.group][0]);
  if (session.agent) assert.equal(session.agent, 'build');
  return session.id;
}

async function request(api, p, id, agent, tool) {
  const before = p.count;
  p.agent = agent;
  p.tool = tool;
  try {
    await api(`session/${id}/prompt`, { text: p.marker });
    await api(`experimental/session/${id}/wait`, {});
    const session = await api(`session/${id}`);
    assert.equal(session.outcome, agent ? 'succeeded' : 'failed');
    assert.equal(p.tool, undefined);
    assert.equal(p.count - before, agent ? (tool ? 2 : 1) : 0);
    assert.equal(p.prohibited, 0);
  } finally {
    p.agent = undefined;
  }
}

async function exercise(api, p) {
  const id = await fresh(api, p);
  p.session = id;
  await request(api, p, id); // Default effort is not qualified.
  const peer = projects.find(other => other !== p);
  await api(`session/${id}/model`, { model: ref(peer.group) });
  await request(api, p, id);
  await api(`session/${id}/model`, { model: ref(p.group) });
  const write = path => ({ name: 'write', input: { path, content: p.marker } });
  await request(api, p, id, 'build', write('build.txt'));
  assert.equal(readFileSync(join(p.directory, 'build.txt'), 'utf8').trim(), p.marker);
  await api(`session/${id}/agent`, { agent: 'plan' });
  await request(api, p, id, 'plan', write('blocked.txt'));
  assert.ok(!existsSync(join(p.directory, 'blocked.txt')));
  await request(api, p, id, 'plan',
    { name: 'subagent', input: { agent: 'general', description: 'Fixture', prompt: 'Nothing' } });
  assert.ok(!(await api(`session?parentID=${id}`)).length);
  await api(`session/${id}/compact`, {});
  await api(`experimental/session/${id}/wait`, {});
  assert.equal((await api(`session/${id}`)).outcome, 'failed');
  assert.equal(p.prohibited, 0);
}

async function resumed(api, p, group) {
  const session = await api(`session/${p.session}`);
  assert.ok(session.location.directory === p.directory);
  assert.equal(session.agent, 'plan');
  assert.deepEqual(session.model, ref(group));
}

// --team: synthetic Team probe over the Desktop backend.
async function desktopTeamConnect(root) {
  const workspace = join(root, 'workspace');
  const home = join(root, 'home');
  mkdirSync(home, { mode: 0o700, recursive: true });
  writeFileSync(join(home, 'models.json'), '{}');
  let api;
  try {
    api = await start(home);
    await pluginReady(api, workspace);
  } catch (error) {
    await stop?.().catch(() => {});
    throw error;
  }
  return {
    async fresh(worker, mode = worker.agent) {
      const sources = await api('config', undefined, workspace);
      const doc = sources.find(source => source.type === 'document' && source.path === join(workspace, 'opencode.json'));
      assert.ok(doc, 'team workspace opencode.json');
      assert.equal(doc.info.default_agent, 'team');
      const names = Object.keys(doc.info.agents ?? {});
      assert.ok(names.includes('team') && names.includes('build') && names.includes('plan'));
      const session = await api('session', { location: { directory: workspace } });
      assert.ok(session.location.directory === workspace);
      await api(`session/${session.id}/model`, {
        model: { providerID: 'example-vendor', id: worker.id.slice('example-vendor/'.length), variant: worker.effort },
      });
      if (mode === 'team') {
        if (session.agent) assert.equal(session.agent, 'team');
      } else {
        await api(`session/${session.id}/agent`, { agent: mode });
      }
      return session.id;
    },
    async prompt(id, text, expectFail = false) {
      await api(`session/${id}/prompt`, { text });
      await api(`experimental/session/${id}/wait`, {});
      const session = await api(`session/${id}`);
      if (expectFail) {
        assert.notEqual(session.outcome, 'succeeded');
        return null;
      }
      assert.equal(session.outcome, 'succeeded');
      const messages = await api(`session/${id}/message?type=assistant&order=desc`);
      const list = Array.isArray(messages) ? messages : messages.messages ?? [];
      const latest = list[0];
      const parts = latest?.content ?? latest?.parts ?? [];
      return (Array.isArray(parts) ? parts : [])
        .filter(part => part.type === 'text' || typeof part.text === 'string')
        .map(part => part.text ?? '')
        .join('');
    },
    async assertNoChildren(id) {
      assert.deepEqual(await api(`session?parentID=${id}`), [], 'child session exists');
    },
    async stop() {
      await stop?.();
    },
  };
}

if (process.argv.includes('--team')) {
  const teamRoot = temporary();
  try {
    assert.ok(VERIFIED_VERSIONS.includes(installedVersion), `unsupported OpenCode version: ${installedVersion}`);
    await probeTeam({ root: teamRoot, client: 'opencode-desktop', connect: () => desktopTeamConnect(teamRoot) });
  } catch (error) {
    console.error(`Team Desktop probe failed (${error.code ?? error.name})`);
    console.error('Probe lines:', error.stack?.split('\n').filter(line => line.includes('.mjs:'))
      .map(line => line.match(/mjs:(\d+)/)?.[1]).join(','));
    process.exitCode = 1;
  } finally {
    rmSync(teamRoot, { recursive: true, force: true });
  }
} else try {
  assert.ok(VERIFIED_VERSIONS.includes(installedVersion), `unsupported OpenCode version: ${installedVersion}`);
  const home = temporary();
  writeFileSync(join(home, 'models.json'), '{}');
  const a = await project('synthetic-cedar', 'free-private');
  const b = await project('synthetic-aspen', 'included-private');
  phase = 'initial selection';
  for (const p of projects) select(p, p.group);
  const config = p => readFileSync(join(p.directory, 'opencode.json'));
  const original = projects.map(config);
  phase = 'shared server startup';
  let api = await start(home);
  phase = 'concurrent sessions and policy controls';
  await Promise.all(projects.map(p => exercise(api, p)));
  assert.notEqual(a.projectID, b.projectID);
  phase = 'explicit title denials';
  for (const p of projects) await api(`session/${p.session}`, { title: '' }, undefined, 'PATCH');
  phase = 'switch and reload';
  select(a, 'free-public');
  await api('location/reload', {});
  for (const p of projects) await fresh(api, p);
  await resumed(api, a, 'free-private');
  await resumed(api, b, b.group);
  await request(api, a, a.session); // A stale private session must not dispatch to the public profile.
  await request(api, b, b.session, 'plan');
  phase = 'restart and resume';
  await stop();
  api = await start(home);
  await resumed(api, a, 'free-private');
  await resumed(api, b, b.group);
  await inspect(api, a);
  await request(api, a, a.session);
  await Promise.all(projects.map(async p => {
    const id = await fresh(api, p);
    await api(`session/${id}/model`, { model: ref(p.group) });
    await request(api, p, id, 'build');
  }));
  phase = 'rollback';
  assert.deepEqual(setup(a, 'rollback', a.group, a.digest), { restored: true });
  a.group = 'free-private';
  await api('location/reload', {});
  for (const [i, p] of projects.entries()) {
    assert.deepEqual(config(p), original[i]);
    await inspect(api, p);
    await resumed(api, p, p.group);
  }
  await stop();
  stop = undefined;
  assert.deepEqual(setup(b, 'rollback', b.group, b.digest), { restored: true });
  assert.ok(!existsSync(join(b.directory, 'opencode.json')));
  const prohibited = a.prohibited + b.prohibited;
  assert.equal(prohibited, 0);
  console.log(JSON.stringify({ projects: 2, recorded: a.count + b.count, prohibited, restart: true, rollback: true }));
} catch (error) {
  console.error(`Desktop probe failed: ${phase} (${error.code ?? error.name})`);
  console.error('Probe lines:', error.stack?.split('\n').filter(line => line.includes('opencode-probe.mjs:'))
    .map(line => line.match(/mjs:(\d+)/)?.[1]).join(','));
  process.exitCode = 1;
} finally {
  await stop?.();
  for (const p of projects) p.recorder.close();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
}
