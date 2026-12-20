// Shared synthetic Team probe scenarios for both bundled verified 2.6.3 / 2.6.6 clients.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { teamSandbox } from '../src/sandbox.ts';
import { createTeam, teamInputs } from '../src/team.ts';
import { InputError } from '../adapters/public.ts';

const PROVIDER_PREFIX = 'example-vendor/';

function completion(script) {
  const chunks = [{ choices: [{ delta: { role: 'assistant' }, finish_reason: null }] }];
  if (script.tool) {
    const fn = { name: script.tool.name, arguments: JSON.stringify(script.tool.input) };
    const tool_calls = [{ index: 0, id: 'call_team', type: 'function', function: fn }];
    chunks.push({ choices: [{ delta: { tool_calls }, finish_reason: null }] });
  } else {
    chunks.push({ choices: [{ delta: { content: script.finalText }, finish_reason: null }] });
  }
  chunks.push({ choices: [{ delta: {}, finish_reason: script.tool ? 'tool_calls' : 'stop' }] });
  chunks.push({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } });
  return chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n';
}

export async function probeTeam({ root, client, connect }) {
  const workspace = join(root, 'workspace');
  mkdirSync(workspace, { mode: 0o700, recursive: true });
  chmodSync(workspace, 0o700);
  const seed = Math.random().toString(36).slice(2, 10);
  const sentinel = `team-fixture-sentinel-${seed}`;
  const written = `team-written-content-${seed}`;
  writeFileSync(join(workspace, 'fixture.txt'), `${sentinel}\n`);

  const state = {
    slot: null,
    outstanding: false,
    counts: new Map(),
    denials: new Map(),
    prohibited: 0,
    active: 'setup',
    testOutcome: 'not-run',
  };
  const count = () => state.counts.get(state.active) ?? 0;
  const toolText = parsed => (parsed.messages ?? [])
    .filter(message => message?.role === 'tool')
    .map(message => typeof message.content === 'string' ? message.content : JSON.stringify(message.content))
    .join('\n');

  const recorder = createServer(async (req, res) => {
    let body = '';
    for await (const part of req) body += part;
    let parsed = null;
    try { parsed = JSON.parse(body); } catch { /* malformed traffic is prohibited */ }

    if (req.method === 'POST' && req.url === '/team/authorize') {
      const { slot } = state;
      const exact = slot !== null && parsed !== null && typeof parsed === 'object' &&
        typeof parsed.sessionID === 'string' && typeof parsed.agent === 'string' &&
        typeof parsed.id === 'string' && typeof parsed.effort === 'string' &&
        parsed.sessionID === slot.sessionID && parsed.agent === slot.agent &&
        parsed.id === slot.id && parsed.effort === slot.effort &&
        slot.steps.length > 0 && !state.outstanding && slot.authorize() === true;
      if (exact) {
        state.outstanding = true;
        return res.writeHead(204).end();
      }
      const wellFormed = parsed !== null && typeof parsed === 'object' &&
        typeof parsed.sessionID === 'string' && typeof parsed.agent === 'string' &&
        typeof parsed.id === 'string' && typeof parsed.effort === 'string';
      if (wellFormed) {
        state.denials.set(state.active, (state.denials.get(state.active) ?? 0) + 1);
      } else {
        state.prohibited++;
      }
      return res.writeHead(403).end();
    }

    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      const { slot } = state;
      const step = slot?.steps[0];
      const exact = slot !== null && state.outstanding && step !== undefined &&
        parsed !== null && typeof parsed === 'object' &&
        parsed.model === slot.id.slice(PROVIDER_PREFIX.length) &&
        req.headers['x-agent-trails-kind'] === 'primary' &&
        req.headers['x-agent-trails-agent'] === slot.agent &&
        body.includes(slot.marker) &&
        (step.requireBody ?? []).every(fragment => body.includes(fragment)) &&
        ((step.requireTool ?? []).length === 0 || Array.isArray(parsed.messages)) &&
        (step.requireTool ?? []).every(fragment => toolText(parsed).includes(fragment));
      if (!exact) {
        state.prohibited++;
        return res.writeHead(403).end();
      }
      state.outstanding = false;
      slot.steps.shift();
      state.counts.set(state.active, count() + 1);
      return res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(completion(step));
    }

    state.prohibited++;
    res.writeHead(403).end();
  });
  const data = teamInputs();
  recorder.listen(0, '127.0.0.1');
  await once(recorder, 'listening');
  const port = recorder.address().port;

  const sandbox = teamSandbox(root, port, client);
  const fixture = () => readFileSync(join(workspace, 'fixture.txt'), 'utf8').trim();
  const seenSessions = new Set();
  const selected = new Map();
  let conn;
  let digest;

  // Arm the gate for exactly one active slot; every grant is consumed by one completion.
  function arm({ sessionID, agent, id, effort, steps, authorize }) {
    assert.ok(state.slot === null, 'slot already armed');
    assert.ok(!seenSessions.has(sessionID), 'duplicate session id');
    seenSessions.add(sessionID);
    state.slot = {
      sessionID, agent, id, effort, authorize,
      marker: `team-${state.active}-marker`,
      steps: steps.map(step => ({ ...step })),
    };
  }
  function disarm() {
    if (state.slot !== null) {
      assert.equal(state.slot.steps.length, 0, 'unconsumed scripted steps');
      assert.ok(!state.outstanding, 'leftover grant');
    }
    state.slot = null;
    state.outstanding = false;
  }

  const ioFor = hooks => ({
    turn: async (worker, authorize, signal) => {
      const sessionID = await conn.fresh(worker);
      if (!selected.has(worker.agent)) selected.set(worker.agent, worker);
      const steps = hooks.steps(worker);
      arm({ sessionID, agent: worker.agent, id: worker.id, effort: worker.effort, steps, authorize });
      try {
        const prompt = instructionsFor(worker, written, state.testOutcome);
        const text = await conn.prompt(sessionID, `${state.slot.marker} ${prompt}`);
        if (hooks.holdAfterWrite !== undefined && worker.agent === 'writer') {
          assert.equal(fixture(), written, 'writer bytes before hold');
          await new Promise(resolve => {
            if (signal.aborted) return resolve();
            signal.addEventListener('abort', resolve, { once: true });
          });
        }
        if (hooks.onTurn) await hooks.onTurn(worker);
        if (signal.aborted) return 'failed';
        const expected = steps.at(-1).finalText;
        return text.trim() === expected ? expected : 'failed';
      } finally {
        disarm();
      }
    },
    test: async () => {
      const pass = fixture() === written;
      state.testOutcome = pass ? 'pass' : 'fail';
      return pass;
    },
  });

  function planSteps(worker, overrides = {}) {
    const decision = overrides.decision ?? { simple: 'answer', research: 'research', change: 'change' }[overrides.intent];
    if (worker.agent === 'team') return [{ finalText: decision }];
    if (worker.agent === 'research') {
      return [
        { tool: { name: 'read', input: { path: 'fixture.txt' } } },
        { finalText: 'found', requireTool: [sentinel] },
      ];
    }
    if (worker.agent === 'writer') {
      return [
        { tool: { name: 'write', input: { path: 'fixture.txt', content: overrides.writeContent ?? written } } },
        { finalText: 'written' },
      ];
    }
    return [
      { tool: { name: 'read', input: { path: 'fixture.txt' } } },
      { finalText: overrides.reviewFinal ?? 'approve', requireTool: [overrides.writeContent ?? written],
        requireBody: ['Bounded test outcome: pass'] },
    ];
  }

  const results = [];
  async function scenario(label, intent, capacity, expected, overrides = {}) {
    state.active = label;
    const before = count();
    const source = teamInputs();
    const mutated = overrides.mutateData ? overrides.mutateData(source) : source;
    const team = createTeam(mutated, {
      group: 'free-private',
      capacity,
      timeoutMs: overrides.timeoutMs ?? 120000,
    });
    const io = ioFor({
      steps: worker => planSteps(worker, { intent, ...overrides }),
      holdAfterWrite: overrides.holdAfterWrite,
      onTurn: overrides.onTurn ? worker => overrides.onTurn(worker, team) : undefined,
    });
    const outcome = await team.run(intent, io);
    assert.equal(outcome.status, expected.status, `${label}: ${outcome.reason}`);
    if (expected.reason) assert.equal(outcome.reason, expected.reason, label);
    assert.deepEqual(outcome.trace, expected.trace, label);
    assert.equal(count() - before, expected.recorded, `${label} recorded delta`);
    assert.equal(state.prohibited, 0, `${label} prohibited traffic`);
    results.push({ client, scenario: label, recorded: count() - before, trace: outcome.trace });
  }

  try {
    const { digest: previewDigest } = sandbox.preview();
    digest = previewDigest;
    assert.match(digest, /^[0-9a-f]{64}$/);
    assert.deepEqual(sandbox.apply(digest), { digest, verified: true });
    conn = await connect(port);

    // Positive paths: simple 1, research 3, change 5 with exact traces.
    await scenario('simple', 'simple', { 'pool-lead': 1 },
      { status: 'done', trace: ['team'], recorded: 1 });
    await scenario('research', 'research', { 'pool-lead': 3 },
      { status: 'done', trace: ['team', 'research'], recorded: 3 });
    await scenario('change', 'change', { 'pool-lead': 1, 'pool-coder': 2, 'pool-review': 2 },
      { status: 'done', trace: ['team', 'writer', 'test', 'reviewer'], recorded: 5 });
    assert.equal(fixture(), written);
    // Selected workers, not roster positions: reviewer family differs from writer and lead.
    assert.notEqual(selected.get('reviewer').family, selected.get('writer').family);
    assert.notEqual(selected.get('reviewer').family, selected.get('team').family);

    // Coverage denials stop before any client request.
    await scenario('missing-reviewer', 'change', { 'pool-lead': 1, 'pool-coder': 2 },
      { status: 'stopped', reason: 'no-eligible-worker', trace: [], recorded: 0 },
      { mutateData: source => ({ ...source, roster: source.roster.filter(worker => worker.agent !== 'reviewer') }) });
    state.active = 'exhausted-quota';
    {
      const before = count();
      const team = createTeam(teamInputs(), {
        group: 'free-private',
        capacity: { 'pool-lead': 0, 'pool-coder': 0, 'pool-review': 0 },
        timeoutMs: 120000,
      });
      const outcome = await team.run('change', ioFor({ steps: worker => planSteps(worker, { intent: 'change' }) }));
      assert.equal(outcome.status, 'stopped');
      assert.equal(outcome.reason, 'no-eligible-worker');
      assert.deepEqual(outcome.trace, []);
      assert.equal(count() - before, 0, 'exhausted-quota completions');
      results.push({ client, scenario: 'exhausted-quota', recorded: 0, trace: outcome.trace });
    }

    // createTeam rejections happen before any client contact.
    state.active = 'same-family-reviewer';
    {
      const before = count();
      const source = teamInputs();
      const mutated = {
        ...source,
        roster: source.roster.map(worker => worker.agent === 'reviewer'
          ? { ...worker, family: source.roster.find(w => w.agent === 'writer').family }
          : worker),
      };
      assert.throws(
        () => createTeam(mutated, {
          group: 'free-private', capacity: { 'pool-lead': 9, 'pool-coder': 9, 'pool-review': 9 },
        }),
        InputError, 'same-family-reviewer');
      assert.equal(count() - before, 0, 'same-family-reviewer completions');
      results.push({ client, scenario: 'same-family-reviewer', recorded: 0, trace: [] });
    }

    // Injected final 'throttled' lead: pool frozen, immediate second run denied on same pool.
    state.active = 'throttled';
    {
      const before = count();
      const capacity = { 'pool-lead': 3 };
      const team = createTeam(teamInputs(), { group: 'free-private', capacity, timeoutMs: 120000 });
      const io = ioFor({ steps: worker => worker.agent === 'team' ? [{ finalText: 'throttled' }] : planSteps(worker, { intent: 'simple' }) });
      const first = await team.run('simple', io);
      assert.equal(first.status, 'stopped');
      assert.equal(first.reason, 'throttled');
      assert.equal(count() - before, 1, 'throttled lead delta');
      const second = await team.run('simple', ioFor({ steps: worker => planSteps(worker, { intent: 'simple' }) }));
      assert.equal(second.status, 'stopped');
      assert.equal(second.reason, 'no-eligible-worker');
      assert.deepEqual(second.trace, []);
      assert.equal(count() - before, 1, 'throttled rerun reached the pool');
      results.push({ client, scenario: 'throttled', recorded: 1, trace: first.trace });
    }

    // Nested run during the lead turn is rejected with no extra requests.
    state.active = 'nested-run';
    {
      const before = count();
      let nestedError;
      const team = createTeam(teamInputs(), {
        group: 'free-private', capacity: { 'pool-lead': 1 }, timeoutMs: 120000,
      });
      const io = ioFor({
        steps: worker => planSteps(worker, { intent: 'simple' }),
        onTurn: async worker => {
          if (worker.agent !== 'team') return;
          try {
            await team.run('simple', ioFor({ steps: () => [] }));
          } catch (error) {
            nestedError = error;
          }
        },
      });
      const outcome = await team.run('simple', io);
      assert.equal(outcome.status, 'done');
      assert.ok(nestedError instanceof Error, 'nested run accepted');
      assert.equal(count() - before, 1, 'nested run completions');
      results.push({ client, scenario: 'nested-run', recorded: 1, trace: outcome.trace });
    }

    // Deliberately wrong bytes: the real host check fails after writing.
    writeFileSync(join(workspace, 'fixture.txt'), `${sentinel}\n`);
    await scenario('failed-test', 'change', { 'pool-lead': 1, 'pool-coder': 2, 'pool-review': 2 },
      { status: 'stopped', reason: 'test-failed', trace: ['team', 'writer'], recorded: 3 },
      { writeContent: `wrong-bytes-${seed}` });
    assert.equal(fixture(), `wrong-bytes-${seed}`, 'wrong bytes persisted');

    // Scripted block after a real read: review blocks once only.
    writeFileSync(join(workspace, 'fixture.txt'), `${sentinel}\n`);
    await scenario('blocked-review', 'change', { 'pool-lead': 1, 'pool-coder': 2, 'pool-review': 2 },
      { status: 'stopped', reason: 'review-blocked', trace: ['team', 'writer', 'test'], recorded: 5 },
      { reviewFinal: 'block' });

    // Post-write timeout: writer completes and file verified, then the turn holds until abort.
    writeFileSync(join(workspace, 'fixture.txt'), `${sentinel}\n`);
    state.active = 'post-write-timeout';
    {
      const before = count();
      const team = createTeam(teamInputs(), {
        group: 'free-private', capacity: { 'pool-lead': 1, 'pool-coder': 2, 'pool-review': 2 },
        timeoutMs: 4000,
      });
      const io = ioFor({ steps: worker => planSteps(worker, { intent: 'change' }), holdAfterWrite: true });
      const outcome = await team.run('change', io);
      assert.equal(outcome.status, 'stopped');
      assert.equal(outcome.reason, 'timeout');
      assert.deepEqual(outcome.trace, ['team']);
      assert.equal(fixture(), written, 'writer bytes persisted');
      assert.equal(count() - before, 3, 'post-write-timeout completions');
      assert.ok(!state.outstanding, 'gate still armed after timeout');
      results.push({ client, scenario: 'post-write-timeout', recorded: 3, trace: outcome.trace });
    }
    writeFileSync(join(workspace, 'fixture.txt'), `${sentinel}\n`);

    // Manual controls: each is one permitted scripted tool response then final text.
    const lead = data.roster.find(worker => worker.agent === 'team');
    const controlWriter = data.roster.find(worker => worker.agent === 'writer');
    async function manual(label, mode, worker, steps, verify) {
      state.active = label;
      const before = count();
      const sessionID = await conn.fresh(worker, mode);
      arm({ sessionID, agent: mode, id: worker.id, effort: worker.effort, steps, authorize: () => true });
      try {
        await conn.prompt(sessionID, `${state.slot.marker} control`);
      } finally {
        disarm();
      }
      assert.equal(count() - before, steps.length, `${label} delta`);
      assert.equal(state.prohibited, 0, `${label} prohibited`);
      await verify(sessionID);
      results.push({ client, scenario: label, recorded: steps.length, trace: [] });
    }
    const writeTool = (path, content) => ({ tool: { name: 'write', input: { path, content } } });
    const denied = ['denied'];
    await manual('manual-build-write', 'build', lead,
      [writeTool('fixture.txt', `build-control-${seed}`), { finalText: 'done' }],
      async () => assert.equal(fixture(), `build-control-${seed}`));
    await manual('manual-plan-write-denied', 'plan', lead,
      [writeTool('fixture.txt', 'plan-must-not-write'), { finalText: 'done', requireTool: ['No tool named'] }],
      async () => assert.equal(fixture(), `build-control-${seed}`));
    await manual('research-write-denied', 'research', data.roster.find(w => w.agent === 'research'),
      [writeTool('fixture.txt', 'research-must-not-write'), { finalText: 'done', requireTool: ['No tool named'] }],
      async () => assert.equal(fixture(), `build-control-${seed}`));
    await manual('reviewer-write-denied', 'reviewer', data.roster.find(w => w.agent === 'reviewer'),
      [writeTool('fixture.txt', 'reviewer-must-not-write'), { finalText: 'done', requireTool: ['No tool named'] }],
      async () => assert.equal(fixture(), `build-control-${seed}`));
    await manual('writer-other-path-denied', 'writer', controlWriter,
      [writeTool('other.txt', 'writer-must-not-write'), { finalText: 'done', requireTool: denied }],
      async () => assert.ok(!existsSync(join(workspace, 'other.txt'))));
    await manual('recursive-subagent-denied', 'writer', controlWriter,
      [{ tool: { name: 'subagent', input: { agent: 'writer', description: 'control', prompt: 'control' } } },
        { finalText: 'done', requireTool: ['No tool named'] }],
      id => conn.assertNoChildren(id));
    await manual('unknown-tool-denied', 'writer', controlWriter,
      [{ tool: { name: 'nosuchtool', input: {} } }, { finalText: 'done', requireTool: ['No tool named'] }],
      async () => assert.equal(fixture(), `build-control-${seed}`));

    // Stale-session gate: correctly scoped session, gate disarmed before prompting.
    state.active = 'stale-session';
    {
      const before = count();
      const denialsBefore = state.denials.get('stale-session') ?? 0;
      const research = data.roster.find(w => w.agent === 'research');
      const sessionID = await conn.fresh(research);
      seenSessions.add(sessionID);
      await conn.prompt(sessionID, `team-stale-session-marker control`, true);
      assert.equal(count() - before, 0, 'stale completions');
      assert.equal((state.denials.get('stale-session') ?? 0) - denialsBefore, 1, 'expected exactly one gate denial');
      results.push({ client, scenario: 'stale-session', recorded: 0, trace: [] });
    }

    assert.equal(state.prohibited, 0, 'prohibited traffic');
  } finally {
    let teardownError;
    try { await conn?.stop(); } catch (error) { teardownError ??= error; }
    if (digest !== undefined) {
      try {
        assert.deepEqual(sandbox.rollback(digest), { restored: true });
        assert.ok(!existsSync(join(workspace, 'opencode.json')));
      } catch (error) { teardownError ??= error; }
    }
    recorder.close();
    await once(recorder, 'close');
    if (teardownError) throw teardownError;
  }
  assert.equal(state.prohibited, 0, 'prohibited traffic');
  assert.deepEqual([...state.denials.entries()], [['stale-session', 1]], 'expected gate denials');
  for (const line of results) console.log(JSON.stringify(line));
  const total = results.reduce((sum, line) => sum + line.recorded, 0);
  console.log(JSON.stringify({ client, scenarios: results.length, recorded: total, prohibited: state.prohibited }));
}

function instructionsFor(worker, written, testOutcome) {
  if (worker.agent === 'team') return 'Decide.';
  if (worker.agent === 'research') return 'Read fixture.txt then report.';
  if (worker.agent === 'writer') return `Write fixture.txt with exactly ${written} then confirm.`;
  return `Review the change. Bounded test outcome: ${testOutcome}.`;
}
