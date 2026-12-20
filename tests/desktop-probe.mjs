// Opt-in macOS integration check. This measures the Desktop-bundled ACP binary, not the Devin UI.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { probeTeam } from './team-probe.mjs';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const plugin = realpathSync(fileURLToPath(new URL('../adapters/', import.meta.url))) + '/devin-acp';
const binary = '/Applications/OpenCode.app/Contents/Resources/opencode-cli';
const VERIFIED_VERSIONS = ['2.6.3', '2.6.6'];
const installedVersion = readFileSync(`${binary}.version`, 'utf8').trim();
const fixtures = [
  ['free-private', 'example-model', 'Example Model', 'medium'],
  ['free-public', 'public/model:2.0', 'Public Model', 'high'],
  ['included-private', 'included-model:3.0', 'Included Model', 'medium'],
];
const root = realpathSync(mkdtempSync(join(tmpdir(), 'agent-trails-')));
const workspace = join(root, 'workspace');
const events = [];
let expected;
let tool;

function completion(call) {
  const chunks = [{ choices: [{ delta: { role: 'assistant' }, finish_reason: null }] }];
  if (call) {
    const fn = { name: call.name, arguments: JSON.stringify(call.input) };
    const tool_calls = [{ index: 0, id: `call_${events.length}`, type: 'function', function: fn }];
    chunks.push({ choices: [{ delta: { tool_calls }, finish_reason: null }] });
  } else {
    chunks.push({ choices: [{ delta: { content: 'Synthetic response' }, finish_reason: null }] });
  }
  chunks.push({ choices: [{ delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }] });
  chunks.push({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } });
  return chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n';
}

const recorder = createServer(async (req, res) => {
  const kind = req.headers['x-agent-trails-kind'];
  const agent = req.headers['x-agent-trails-agent'];
  let body = '';
  for await (const chunk of req) body += chunk;
  let model;
  try { model = JSON.parse(body).model; } catch { /* Count malformed traffic as prohibited. */ }
  const allowed = req.method === 'POST' && req.url === '/v1/chat/completions' &&
    model === expected && kind === 'primary' && (agent === 'build' || agent === 'plan');
  events.push({ allowed, kind, agent });
  if (!allowed) return res.writeHead(403).end();
  const next = tool;
  tool = undefined;
  res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(completion(next));
});

async function command(action, ...extra) {
  const child = spawn(process.execPath, [cli, 'setup', action, '--demo', '--public-cleared',
    '--sandbox', root, '--port', String(recorder.address().port), '--json', ...extra],
  { stdio: ['ignore', 'pipe', 'inherit'] });
  let text = '';
  child.stdout.on('data', chunk => { text += chunk; });
  assert.equal((await once(child, 'close'))[0], 0, action);
  return JSON.parse(text);
}

function client(group, team = false, port = recorder.address().port) {
  const home = join(root, group);
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'models.json'), '{}');
  const env = {
    PATH: '/usr/bin:/bin', HOME: home, USERPROFILE: home, TMPDIR: home,
    XDG_CONFIG_HOME: join(home, 'config'), XDG_DATA_HOME: join(home, 'data'),
    XDG_CACHE_HOME: join(home, 'cache'), XDG_STATE_HOME: join(home, 'state'),
    OPENCODE_TEST_HOME: home,
    OPENCODE_CONFIG_DIR: join(home, 'settings'), OPENCODE_DB: join(home, 'opencode.db'),
    OPENCODE_DISABLE_AUTOUPDATE: 'true', OPENCODE_DISABLE_MODELS_FETCH: 'true',
    OPENCODE_MODELS_PATH: join(home, 'models.json'), OPENCODE_FLAGS: '-full_codemode',
    AGENT_TRAILS_CLIENT: 'devin-acp',
  };
  // A lower-priority provider must not escape the merged allowlist.
  mkdirSync(join(home, 'config', 'opencode'), { recursive: true });
  writeFileSync(join(home, 'config', 'opencode', 'opencode.json'), JSON.stringify({
    providers: {
      excluded: {
        name: 'Excluded',
        package: '@opencode/ai/providers/openai-compatible',
        settings: { baseURL: `http://127.0.0.1:${port}/v1` },
        models: { forbidden: { name: 'Forbidden' } },
      },
    },
  }));
  if (!team) env.OPENCODE_CONFIG = join(root, `acp-${group}.json`);
  // ACP also connects to a private server on a dynamically assigned loopback port.
  const writes = team ? `(deny file-write*)
    (allow file-write* (literal "/dev/null") (subpath ${JSON.stringify(root)}))` : '';
  const policy = `(version 1)(allow default)(deny network-outbound)
    (allow network-outbound (remote ip "localhost:*") (remote unix-socket))
    (deny file-read* file-write* (subpath "/Users"))
    (allow file-read-metadata (subpath ${JSON.stringify(realpathSync(join(plugin, '..')))}))
    (allow file-read* (subpath ${JSON.stringify(plugin)}))
    ${writes}`;
  const child = spawn('/usr/bin/sandbox-exec', ['-p', policy, binary, 'acp'],
    { env, cwd: workspace, stdio: ['pipe', 'pipe', 'inherit'] });
  const pending = new Map();
  const compactions = [];
  const chunks = new Map();
  let serial = 0;
  const closed = once(child, 'exit');
  closed.then(() => {
    for (const { reject } of pending.values()) reject(new Error('ACP exited early'));
  });
  createInterface({ input: child.stdout }).on('line', line => {
    const message = JSON.parse(line);
    const marker = message.params?.update?._meta?.['opencode/compaction'];
    if (marker) compactions.push(marker.status);
    if (message.method === 'session/update' && message.params?.update?.sessionUpdate === 'agent_message_chunk') {
      const text = message.params.update.content?.text;
      if (typeof text === 'string') chunks.set(message.params.sessionId, (chunks.get(message.params.sessionId) ?? '') + text);
    }
    if (message.method && message.id !== undefined) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: message.id,
        error: { code: -32601, message: 'No client tools or permissions' } }) + '\n');
    } else if (pending.has(message.id)) {
      const waiter = pending.get(message.id);
      pending.delete(message.id);
      waiter.resolve(message);
    }
  });
  return {
    compactions,
    chunks,
    async rpc(method, params, denied = false) {
      const id = ++serial;
      const reply = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timeout: ${method}`)), 45000);
        pending.set(id, { resolve: msg => { clearTimeout(timer); resolve(msg); },
          reject: err => { clearTimeout(timer); reject(err); } });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
      if (denied) assert.ok(reply.error, `Expected rejection: ${method}`);
      else assert.ok(reply.result, `Failed: ${method} (${reply.error?.code})`);
      return reply.result;
    },
    async stop() {
      child.stdin.end();
      const timeout = setTimeout(() => child.kill(), 5000);
      await closed;
      clearTimeout(timeout);
    },
  };
}

function selection(result, model, label, effort, mode) {
  const option = id => result.configOptions.find(o => o.id === id);
  assert.equal(option('model').currentValue, model);
  assert.deepEqual(option('model').options.map(o => o.value), [model]);
  assert.equal(option('model').options[0].name, `Example Vendor / 01 Lead: ${label}`);
  assert.equal(option('effort').currentValue, effort);
  assert.equal(option('mode').currentValue, mode);
}

async function exercise([group, id, label, effort]) {
  expected = id;
  const model = `example-vendor/${id}`;
  let acp = client(group);
  const base = { cwd: workspace, mcpServers: [] };
  try {
    const init = await acp.rpc('initialize', { protocolVersion: 1, clientCapabilities: {} });
    assert.equal(init.agentInfo.version, installedVersion);
    const session = await acp.rpc('session/new', base);
    const { sessionId } = session;
    const set = (configId, value, denied) =>
      acp.rpc('session/set_config_option', { sessionId, configId, value }, denied);
    selection(session, model, label, 'default', 'build');
    await set('model', 'example-vendor/forbidden', true);
    await set('model', 'excluded/forbidden', true);
    await set('effort', 'unsupported', true);
    const initial = events.length;
    await acp.rpc('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'Wrong effort' }] }, true);
    assert.equal(events.length, initial, 'Unqualified effort reached the recorder');
    selection(await set('effort', effort), model, label, effort, 'build');
    const ask = async (name, input, agent) => {
      const start = events.length;
      tool = { name, input };
      await acp.rpc('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'Synthetic fixture' }] });
      assert.equal(tool, undefined);
      assert.ok(events.slice(start).some(e => e.allowed && e.agent === agent));
    };
    const path = `${group}.txt`;
    await ask('write', { path, content: 'build-ok' }, 'build');
    assert.equal(readFileSync(join(workspace, path), 'utf8').trim(), 'build-ok');
    selection(await set('mode', 'plan'), model, label, effort, 'plan');
    await ask('write', { path: `blocked-${path}`, content: 'must not write' }, 'plan');
    assert.ok(!existsSync(join(workspace, `blocked-${path}`)));
    await ask('subagent', { agent: 'general', description: 'Synthetic child', prompt: 'No-op' }, 'plan');
    const listing = await acp.rpc('session/list', { cwd: workspace });
    assert.ok(!listing.sessions.some(s => s._meta?.['opencode/child-session']));
    const before = events.length;
    await acp.rpc('session/prompt', { sessionId, prompt: [{ type: 'text', text: '/compact' }] }, true);
    assert.ok(acp.compactions.includes('failed'));
    assert.equal(events.length, before, 'Compaction reached the recorder');
    await acp.rpc('session/close', { sessionId });
    await acp.stop();
    acp = client(group);
    await acp.rpc('initialize', { protocolVersion: 1, clientCapabilities: {} });
    selection(await acp.rpc('session/resume', { ...base, sessionId }), model, label, effort, 'plan');
    selection(await acp.rpc('session/new', base), model, label, 'default', 'build');
    assert.equal(events.filter(e => !e.allowed).length, 0);
    console.log(`${group}: selections, Build, Plan, child and summary denial, restart and resume passed`);
  } finally {
    await acp.stop();
  }
}

// --team: synthetic Team probe over the same bundled ACP binary.
async function acpTeamConnect(port) {
  const acp = client('team', true, port);
  try {
    const init = await acp.rpc('initialize', { protocolVersion: 1, clientCapabilities: {} });
    assert.equal(init.agentInfo.version, installedVersion);
  } catch (error) {
    await acp.stop().catch(() => {});
    throw error;
  }
  const base = { cwd: workspace, mcpServers: [] };
  return {
    async fresh(worker, mode = worker.agent) {
      const session = await acp.rpc('session/new', base);
      const { sessionId } = session;
      const option = id => session.configOptions.find(o => o.id === id);
      assert.ok(!option('model').options.some(o => o.value === 'excluded/forbidden'));
      const modes = option('mode').options.map(o => o.value);
      assert.ok(modes.includes('team') && modes.includes('build') && modes.includes('plan'));
      await acp.rpc('session/set_config_option', { sessionId, configId: 'model', value: 'excluded/forbidden' }, true);
      const model = await acp.rpc('session/set_config_option', {
        sessionId, configId: 'model', value: worker.id });
      assert.equal(configOption(model, 'model').currentValue, worker.id);
      const effort = await acp.rpc('session/set_config_option', {
        sessionId, configId: 'effort', value: worker.effort });
      assert.equal(configOption(effort, 'effort').currentValue, worker.effort);
      if (mode === 'team') {
        assert.equal(option('mode').currentValue, 'team');
      } else {
        const selected = await acp.rpc('session/set_config_option', {
          sessionId, configId: 'mode', value: mode });
        assert.equal(configOption(selected, 'mode').currentValue, mode);
      }
      return sessionId;
    },
    async prompt(sessionId, text, expectFail = false) {
      acp.chunks.delete(sessionId);
      const result = await acp.rpc('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }, expectFail);
      if (expectFail) return null;
      assert.equal(result.stopReason, 'end_turn');
      return acp.chunks.get(sessionId) ?? '';
    },
    async assertNoChildren() {
      const listing = await acp.rpc('session/list', { cwd: workspace });
      assert.ok(!listing.sessions.some(s => s._meta?.['opencode/child-session']));
    },
    stop: () => acp.stop(),
  };
}

function configOption(result, id) {
  return result.configOptions.find(o => o.id === id);
}

if (process.argv.includes('--team')) {
  try {
    assert.ok(VERIFIED_VERSIONS.includes(installedVersion), `unsupported OpenCode version: ${installedVersion}`);
    await probeTeam({ root, client: 'devin-acp', connect: acpTeamConnect });
  } catch (error) {
    console.error(`Team ACP probe failed (${error.code ?? error.name})`);
    console.error('Probe lines:', error.stack?.split('\n').filter(line => line.includes('.mjs:'))
      .map(line => line.match(/mjs:(\d+)/)?.[1]).join(','));
    process.exitCode = 1;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
} else try {
  assert.ok(VERIFIED_VERSIONS.includes(installedVersion), `unsupported OpenCode version: ${installedVersion}`);
  recorder.listen(0, '127.0.0.1');
  await once(recorder, 'listening');
  mkdirSync(workspace);
  const { digest } = await command('preview');
  assert.match(digest, /^[a-f0-9]{64}$/);
  await command('apply', '--digest', digest);
  for (const fixture of fixtures) await exercise(fixture);
  await command('rollback', '--digest', digest);
  for (const [group] of fixtures) assert.ok(!existsSync(join(root, `acp-${group}.json`)));
  assert.equal(events.filter(e => !e.allowed).length, 0);
  console.log(JSON.stringify({ profiles: fixtures.length, recorded: events.length, prohibited: 0 }));
} finally {
  recorder.close();
  rmSync(root, { recursive: true, force: true });
}
