import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { CHECKS, type Group } from '../src/types.ts';
import { parseCommandArgs, parseTurnResult, resolveOpenCodeBinary, TeamRunError } from '../src/team-run.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const cliPath = join(root, 'src', 'cli.ts');

type FixtureEntry = readonly [group: Group, id: string, effort: string];

function makeTempDir(prefix: string): { path: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  return {
    path: dir,
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function writeFixtures(dir: string, entries: readonly FixtureEntry[]) {
  const inventoryGroups: Record<Group, string[]> = {
    'free-private': [],
    'free-public': [],
    'included-private': [],
  };
  const acpGroups: Record<Group, { id: string; name: string; efforts: string[] }[]> = {
    'free-private': [],
    'free-public': [],
    'included-private': [],
  };
  const listings = entries.map(([group, id]) => ({ group, id, access: 'unverified' as const }));
  for (const [group, id, effort] of entries) {
    inventoryGroups[group].push(id);
    acpGroups[group].push({
      id,
      name: id.split('/').at(-1) ?? id,
      efforts: [effort],
    });
  }
  const prices = {
    checkedAt: '2026-01-01T00:00:00Z',
    scope: 'synthetic team run fixture rates',
    rows: entries.map(([group, id]) => ({
      group,
      id,
      source: 'https://example.com/pricing',
      classification: 'zero listed text rates',
      input: '0',
      output: '0',
      request: '0',
    })),
  };
  const allChecks = Object.fromEntries(CHECKS.map((check) => [check, true]));
  const evidence = {
    version: 1,
    rows: entries.map(([group, id, effort], idx) => ({
      group,
      id,
      version: `v-${idx + 1}`,
      effort,
      source: 'https://example.com/evidence',
      checkedAt: '2026-01-03T00:00:00Z',
      expiresAt: '2099-01-01T00:00:00Z',
      checks: allChecks,
      roles: {
        lead: { kind: 'role', passed: 3, total: 3, source: 'https://example.com/r/lead', checkedAt: '2026-01-02T00:00:00Z' },
        coder: { kind: 'role', passed: 3, total: 3, source: 'https://example.com/r/coder', checkedAt: '2026-01-02T00:00:00Z' },
        reviewer: { kind: 'role', passed: 3, total: 3, source: 'https://example.com/r/reviewer', checkedAt: '2026-01-02T00:00:00Z' },
      },
    })),
  };
  const catalogPath = join(dir, 'catalog.json');
  const inventoryPath = join(dir, 'inventory.json');
  const pricesPath = join(dir, 'prices.json');
  const evidencePath = join(dir, 'evidence.json');
  const acpPath = join(dir, 'acp.json');
  writeFileSync(catalogPath, JSON.stringify({ items: [], selectedPlanIds: [], listings }));
  writeFileSync(inventoryPath, JSON.stringify({ version: 1, groups: inventoryGroups }));
  writeFileSync(pricesPath, JSON.stringify(prices));
  writeFileSync(evidencePath, JSON.stringify(evidence));
  writeFileSync(acpPath, JSON.stringify({ version: 1, groups: acpGroups }));
  return {
    flags: [
      '--catalog', catalogPath,
      '--inventory', inventoryPath,
      '--prices', pricesPath,
      '--evidence', evidencePath,
      '--acp', acpPath,
    ],
  };
}

function writeDefaultRoster(path: string, group: Group = 'included-private') {
  const roster = {
    version: 1,
    workers: [
      { agent: 'team', group, id: 'alpha-vendor/lead-one', version: 'v-1', effort: 'default', family: 'fam-secret-alpha', pool: 'pool-secret-1' },
      { agent: 'research', group, id: 'alpha-vendor/research-one', version: 'v-2', effort: 'default', family: 'fam-secret-alpha', pool: 'pool-secret-1' },
      { agent: 'writer', group, id: 'beta-vendor/writer-one', version: 'v-3', effort: 'medium', family: 'fam-secret-beta', pool: 'pool-secret-2' },
      { agent: 'reviewer', group, id: 'gamma-vendor/reviewer-one', version: 'v-4', effort: 'default', family: 'fam-secret-gamma', pool: 'pool-secret-3' },
    ],
  };
  writeFileSync(path, JSON.stringify(roster));
  return roster;
}

const DEFAULT_ENTRIES: readonly FixtureEntry[] = [
  ['included-private', 'alpha-vendor/lead-one', 'default'],
  ['included-private', 'alpha-vendor/research-one', 'default'],
  ['included-private', 'beta-vendor/writer-one', 'medium'],
  ['included-private', 'gamma-vendor/reviewer-one', 'default'],
  ['included-private', 'delta-vendor/unused-one', 'default'],
];

function writeShimOpenCode(binDir: string, scriptPath: string): void {
  const shim = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');

const args = process.argv.slice(2);
function getFlag(name) {
  const idx = args.indexOf(name);
  return idx === -1 ? undefined : args[idx + 1];
}

const agent = getFlag('--agent');
const sessionID = getFlag('--session');
const modelArg = getFlag('--model');
const format = getFlag('--format');
const prompt = args.at(-1) || '';

if (!args.includes('--standalone') || !args.includes('--archived') || format !== 'json') {
  process.stderr.write('missing required flags\\n');
  process.exit(2);
}

const cfg = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'opencode.json'), 'utf8'));
const opts = cfg.plugins[0].options;
const expectedClient = process.env.SHIM_EXPECTED_CLIENT || opts.client;
if (process.env.AGENT_TRAILS_CLIENT !== expectedClient) {
  process.stderr.write('client mismatch\\n');
  process.exit(1);
}

const [id, variant] = (modelArg || '').split('#');
const effort = variant || 'default';
const scenario = process.env.SHIM_SCENARIO || 'ok';
const logPath = process.env.SHIM_LOG;
if (logPath) {
  fs.appendFileSync(logPath, JSON.stringify({ agent, sessionID, id, effort, hasPrompt: prompt.length > 0 }) + '\\n');
}

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

async function authorize() {
  const res = await fetch('http://127.0.0.1:' + opts.teamPort + '/team/authorize', {
    method: 'POST',
    body: JSON.stringify({ sessionID, agent, id, effort }),
  });
  return res.status;
}

(async () => {
  const first = await authorize();
  if (first !== 204) {
    process.stderr.write('gate denied: ' + first + '\\n');
    process.exit(1);
  }
  if (scenario === 'nonzero-cost' && agent === 'team') {
    emit({ type: 'step_start', sessionID });
    emit({ type: 'text', sessionID, part: { text: 'DECISION: change' } });
    emit({ type: 'step_finish', sessionID, part: { cost: 0.001 } });
    process.exit(0);
  }
  if (scenario === 'null-cost' && agent === 'team') {
    emit({ type: 'step_start', sessionID });
    emit({ type: 'text', sessionID, part: { text: 'DECISION: answer' } });
    emit({ type: 'step_finish', sessionID, part: { cost: null } });
    process.exit(0);
  }
  if (scenario === 'missing-cost' && agent === 'team') {
    emit({ type: 'step_start', sessionID });
    emit({ type: 'text', sessionID, part: { text: 'DECISION: answer' } });
    emit({ type: 'step_finish', sessionID, part: {} });
    process.exit(0);
  }
  if (scenario === 'throttled' && agent === 'team') {
    emit({ type: 'error', sessionID, error: { message: 'HTTP 429 rate limit exceeded' } });
    process.exit(1);
  }
  if (agent === 'team') {
    emit({ type: 'step_start', sessionID });
    const decision = process.env.SHIM_INTENT === 'simple'
      ? 'Direct reply.\\nDECISION: answer'
      : process.env.SHIM_INTENT === 'research'
        ? 'Read fixture.\\nDECISION: research'
        : 'Update note.txt.\\nDECISION: change';
    emit({ type: 'text', sessionID, part: { text: decision } });
    emit({ type: 'step_finish', sessionID, part: { cost: 0 } });
    return;
  }
  if (agent === 'research') {
    emit({ type: 'step_start', sessionID });
    const second = await authorize();
    if (second !== 204) process.exit(1);
    const content = fs.readFileSync(path.join(process.cwd(), 'note.txt'), 'utf8').trim();
    emit({ type: 'step_finish', sessionID, part: { cost: 0 } });
    emit({ type: 'step_start', sessionID });
    emit({ type: 'text', sessionID, part: { text: 'Read ' + content + '\\nSTATUS: found' } });
    emit({ type: 'step_finish', sessionID, part: { cost: 0 } });
    return;
  }
  if (agent === 'writer') {
    emit({ type: 'step_start', sessionID });
    const second = await authorize();
    if (second !== 204) process.exit(1);
    fs.writeFileSync(path.join(process.cwd(), 'note.txt'), 'updated-by-writer\\n');
    emit({ type: 'step_finish', sessionID, part: { cost: 0 } });
    emit({ type: 'step_start', sessionID });
    emit({ type: 'text', sessionID, part: { text: 'Edited note.txt.\\nSTATUS: written' } });
    emit({ type: 'step_finish', sessionID, part: { cost: 0 } });
    return;
  }
  if (agent === 'reviewer') {
    emit({ type: 'step_start', sessionID });
    const second = await authorize();
    if (second !== 204) process.exit(1);
    fs.readFileSync(path.join(process.cwd(), 'note.txt'), 'utf8');
    emit({ type: 'step_finish', sessionID, part: { cost: 0 } });
    emit({ type: 'step_start', sessionID });
    const verdict = scenario === 'block-review' ? 'Defect found.\\nVERDICT: block' : '**VERDICT: approve**';
    emit({ type: 'text', sessionID, part: { text: verdict } });
    emit({ type: 'step_finish', sessionID, part: { cost: 0 } });
    return;
  }
  process.exit(1);
})();
`;
  mkdirSync(binDir, { recursive: true });
  writeFileSync(scriptPath, shim);
  chmodSync(scriptPath, 0o700);
}

function runCli(args: readonly string[], extraEnv: Record<string, string | undefined> = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('OPENCODE_') || key === 'AGENT_TRAILS_CLIENT') delete env[key];
  }
  for (const [key, value] of Object.entries(extraEnv)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd: root,
    encoding: 'utf8',
    env,
    timeout: 30_000,
  });
}

function assertRedacted(output: string, canaries: readonly string[]) {
  for (const canary of canaries) {
    assert.equal(output.includes(canary), false, `unexpected canary leak: ${canary}`);
  }
}

const CANARIES = [
  'alpha-vendor',
  'beta-vendor',
  'gamma-vendor',
  'delta-vendor',
  'lead-one',
  'research-one',
  'writer-one',
  'reviewer-one',
  'unused-one',
  'fam-secret-alpha',
  'fam-secret-beta',
  'fam-secret-gamma',
  'pool-secret-1',
  'pool-secret-2',
  'pool-secret-3',
  'secret-prompt-canary',
  'secret-cmd-canary',
];

test('parseCommandArgs tokenizes safely and rejects shell syntax and malformed quotes', () => {
  assert.deepEqual(parseCommandArgs('node -e "console.log(1)"'), ['node', '-e', 'console.log(1)']);
  assert.deepEqual(parseCommandArgs("python3 -c 'print(\"ok\")'"), ['python3', '-c', 'print("ok")']);
  assert.deepEqual(parseCommandArgs('echo hello\\ world'), ['echo', 'hello world']);
  assert.deepEqual(parseCommandArgs('node -e "a\\"b"'), ['node', '-e', 'a"b']);
  for (const bad of [
    '',
    '   ',
    'node -e 1; whoami',
    'cat a | wc -l',
    'true && false',
    'echo `id`',
    'echo $(id)',
    'echo hi > out.txt',
    'echo "unterminated',
    "echo 'unterminated",
    'echo trailing\\',
    'echo bad\nline',
    'echo bad\0null',
  ]) {
    assert.throws(() => parseCommandArgs(bad), (error: unknown) => {
      return error instanceof TeamRunError && error.code === 'invalid-test-cmd';
    }, `expected reject for: ${JSON.stringify(bad)}`);
  }
});

test('parseTurnResult matches strict final markers and fails closed on prose', () => {
  assert.equal(parseTurnResult('team', 'Done.\nDECISION: answer'), 'answer');
  assert.equal(parseTurnResult('team', 'Plan.\n**DECISION: change**'), 'change');
  assert.equal(parseTurnResult('team', 'Look.\n`decision: research`.'), 'research');
  assert.equal(parseTurnResult('research', 'Found it.\nSTATUS: found'), 'found');
  assert.equal(parseTurnResult('writer', 'Saved.\nSTATUS: written'), 'written');
  assert.equal(parseTurnResult('reviewer', 'Looks good.\nVERDICT: approve'), 'approve');
  assert.equal(parseTurnResult('reviewer', 'Bug.\nVERDICT: block'), 'block');
  assert.equal(parseTurnResult('reviewer', 'I cannot approve this change because it fails tests.'), 'failed');
  assert.equal(parseTurnResult('reviewer', 'VERDICT: approve\nActually wait, this fails checks.'), 'failed');
  assert.equal(parseTurnResult('team', 'answer'), 'failed');
  assert.equal(parseTurnResult('reviewer', 'approve'), 'failed');
  assert.equal(parseTurnResult('team', ''), 'failed');
  assert.equal(parseTurnResult('writer', 'STATUS: approve'), 'failed');
});

test('resolveOpenCodeBinary fails closed when no executable is on PATH', () => {
  if (process.platform === 'darwin' && existsSync('/Applications/OpenCode.app/Contents/Resources/opencode-cli')) {
    assert.equal(resolveOpenCodeBinary({ PATH: '' }), '/Applications/OpenCode.app/Contents/Resources/opencode-cli');
    return;
  }
  assert.throws(() => resolveOpenCodeBinary({ PATH: '' }), (error: unknown) => {
    return error instanceof TeamRunError && error.code === 'opencode-unavailable';
  });
});

test('team run drives simple, research, and change intents end to end with redaction and rollback', () => {
  const inputsDir = makeTempDir('agent-trails-trun-in-');
  const ws = makeTempDir('agent-trails-trun-ws-');
  const binDir = makeTempDir('agent-trails-trun-bin-');
  const shimPath = join(binDir.path, 'opencode');
  const rosterPath = join(inputsDir.path, 'roster.json');
  const logPath = join(inputsDir.path, 'calls.ndjson');
  try {
    const { flags } = writeFixtures(inputsDir.path, DEFAULT_ENTRIES);
    writeDefaultRoster(rosterPath);
    writeShimOpenCode(binDir.path, shimPath);
    const pathEnv = `${binDir.path}:${dirname(process.execPath)}:/usr/bin:/bin`;

    for (const [intent, expectedTrace, expectedSteps, expectedGranted] of [
      ['simple', ['team'], 1, 1],
      ['research', ['team', 'research'], 3, 3],
    ] as const) {
      writeFileSync(join(ws.path, 'note.txt'), 'initial\n');
      writeFileSync(logPath, '');
      const res = runCli([
        'team', 'run',
        '--desktop', 'included-private',
        '--workspace', ws.path,
        '--roster', rosterPath,
        '--intent', intent,
        '--prompt', 'secret-prompt-canary task',
        ...flags,
        '--json',
      ], { PATH: pathEnv, SHIM_INTENT: intent, SHIM_LOG: logPath });
      assert.equal(res.status, 0, res.stderr);
      assertRedacted(res.stdout + res.stderr, [...CANARIES, ws.path, rosterPath]);
      const parsed = JSON.parse(res.stdout);
      assert.deepEqual(parsed, {
        mode: 'aggregate',
        status: 'done',
        reason: 'complete',
        group: 'included-private',
        client: 'opencode-desktop',
        intent,
        trace: [...expectedTrace],
        steps: expectedSteps,
        costZero: true,
        testExecuted: false,
        testPassed: null,
        gate: { granted: expectedGranted, denied: 0, malformed: 0 },
        rolledBack: true,
      });
      assert.equal(existsSync(join(ws.path, 'opencode.json')), false);
    }

    // change with passing bounded --test-cmd
    writeFileSync(join(ws.path, 'note.txt'), 'initial\n');
    writeFileSync(logPath, '');
    const testCmd = `${process.execPath} -e "const fs=require('node:fs'); if(fs.readFileSync('note.txt','utf8').trim()!=='updated-by-writer') process.exit(1); /* secret-cmd-canary */"`;
    const changeRes = runCli([
      'team', 'run',
      '--desktop', 'included-private',
      '--workspace', ws.path,
      '--roster', rosterPath,
      '--intent', 'change',
      '--prompt', 'secret-prompt-canary edit',
      '--test-cmd', testCmd,
      ...flags,
      '--json',
    ], { PATH: pathEnv, SHIM_INTENT: 'change', SHIM_LOG: logPath });
    assert.equal(changeRes.status, 0, changeRes.stderr);
    assertRedacted(changeRes.stdout + changeRes.stderr, [...CANARIES, ws.path, rosterPath]);
    assert.deepEqual(JSON.parse(changeRes.stdout), {
      mode: 'aggregate',
      status: 'done',
      reason: 'complete',
      group: 'included-private',
      client: 'opencode-desktop',
      intent: 'change',
      trace: ['team', 'writer', 'test', 'reviewer'],
      steps: 5,
      costZero: true,
      testExecuted: true,
      testPassed: true,
      gate: { granted: 5, denied: 0, malformed: 0 },
      rolledBack: true,
    });
    assert.equal(readFileSync(join(ws.path, 'note.txt'), 'utf8').trim(), 'updated-by-writer');
    assert.equal(existsSync(join(ws.path, 'opencode.json')), false);

    // Verify exact non-default effort passed as #medium and unique session IDs.
    const calls = readFileSync(logPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(calls.length, 3);
    assert.equal(new Set(calls.map((c) => c.sessionID)).size, 3);
    assert.equal(calls.find((c) => c.agent === 'writer').effort, 'medium');
    assert.equal(calls.find((c) => c.agent === 'team').effort, 'default');

    // change without --test-cmd runs built-in workspace integrity check and text output is redacted
    const textRes = runCli([
      'team', 'run',
      '--desktop', 'included-private',
      '--workspace', ws.path,
      '--roster', rosterPath,
      '--intent', 'change',
      '--client', 'devin-acp',
      '--prompt', 'secret-prompt-canary edit',
      ...flags,
    ], { PATH: pathEnv, SHIM_INTENT: 'change', SHIM_EXPECTED_CLIENT: 'devin-acp' });
    assert.equal(textRes.status, 0, textRes.stderr);
    assert.match(textRes.stdout, /^Agent Trails Team run summary/);
    assert.match(textRes.stdout, /team -> writer -> test -> reviewer/);
    assert.match(textRes.stdout, /testExecuted\s+\|\s+no/);
    assert.match(textRes.stdout, /testPassed\s+\|\s+yes/);
    assertRedacted(textRes.stdout + textRes.stderr, [...CANARIES, ws.path, rosterPath]);
  } finally {
    inputsDir.cleanup();
    ws.cleanup();
    binDir.cleanup();
  }
});

test('team run stops on failed test, blocked review, nonzero/null/missing cost, and throttling with rollback', () => {
  const inputsDir = makeTempDir('agent-trails-trun-fail-in-');
  const ws = makeTempDir('agent-trails-trun-fail-ws-');
  const binDir = makeTempDir('agent-trails-trun-fail-bin-');
  const shimPath = join(binDir.path, 'opencode');
  const rosterPath = join(inputsDir.path, 'roster.json');
  const logPath = join(inputsDir.path, 'calls.ndjson');
  try {
    const { flags } = writeFixtures(inputsDir.path, DEFAULT_ENTRIES);
    writeDefaultRoster(rosterPath);
    writeShimOpenCode(binDir.path, shimPath);
    const pathEnv = `${binDir.path}:${dirname(process.execPath)}:/usr/bin:/bin`;

    // Failed test stops before reviewer
    writeFileSync(join(ws.path, 'note.txt'), 'initial\n');
    writeFileSync(logPath, '');
    const failTest = runCli([
      'team', 'run',
      '--desktop', 'included-private',
      '--workspace', ws.path,
      '--roster', rosterPath,
      '--intent', 'change',
      '--prompt', 'secret-prompt-canary',
      '--test-cmd', `${process.execPath} -e "process.exit(1)"`,
      ...flags,
      '--json',
    ], { PATH: pathEnv, SHIM_INTENT: 'change', SHIM_LOG: logPath });
    assert.equal(failTest.status, 1);
    const failTestJson = JSON.parse(failTest.stdout);
    assert.equal(failTestJson.status, 'stopped');
    assert.equal(failTestJson.reason, 'test-failed');
    assert.deepEqual(failTestJson.trace, ['team', 'writer']);
    assert.equal(failTestJson.testExecuted, true);
    assert.equal(failTestJson.testPassed, false);
    assert.equal(failTestJson.costZero, true);
    assert.equal(failTestJson.rolledBack, true);
    const failTestCalls = readFileSync(logPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.deepEqual(failTestCalls.map((c) => c.agent), ['team', 'writer']);

    // Blocked review
    writeFileSync(join(ws.path, 'note.txt'), 'initial\n');
    const blockRev = runCli([
      'team', 'run',
      '--desktop', 'included-private',
      '--workspace', ws.path,
      '--roster', rosterPath,
      '--intent', 'change',
      '--prompt', 'secret-prompt-canary',
      ...flags,
      '--json',
    ], { PATH: pathEnv, SHIM_INTENT: 'change', SHIM_SCENARIO: 'block-review' });
    assert.equal(blockRev.status, 1);
    const blockRevJson = JSON.parse(blockRev.stdout);
    assert.equal(blockRevJson.status, 'stopped');
    assert.equal(blockRevJson.reason, 'review-blocked');
    assert.deepEqual(blockRevJson.trace, ['team', 'writer', 'test']);
    assert.equal(blockRevJson.rolledBack, true);

    // Nonzero, null, and missing step_finish cost all abort immediately
    for (const scenario of ['nonzero-cost', 'null-cost', 'missing-cost'] as const) {
      writeFileSync(logPath, '');
      const costRes = runCli([
        'team', 'run',
        '--desktop', 'included-private',
        '--workspace', ws.path,
        '--roster', rosterPath,
        '--intent', 'change',
        '--prompt', 'secret-prompt-canary',
        ...flags,
        '--json',
      ], { PATH: pathEnv, SHIM_INTENT: 'change', SHIM_SCENARIO: scenario, SHIM_LOG: logPath });
      assert.equal(costRes.status, 1, scenario);
      const costJson = JSON.parse(costRes.stdout);
      assert.equal(costJson.status, 'stopped', scenario);
      assert.equal(costJson.reason, 'nonzero-cost', scenario);
      assert.equal(costJson.costZero, false, scenario);
      assert.equal(costJson.rolledBack, true, scenario);
      assert.equal(existsSync(join(ws.path, 'opencode.json')), false, scenario);
      const calls = readFileSync(logPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
      assert.deepEqual(calls.map((c) => c.agent), ['team'], scenario);
    }

    // Throttled error stops cleanly
    const thrRes = runCli([
      'team', 'run',
      '--desktop', 'included-private',
      '--workspace', ws.path,
      '--roster', rosterPath,
      '--intent', 'simple',
      '--prompt', 'secret-prompt-canary',
      ...flags,
      '--json',
    ], { PATH: pathEnv, SHIM_INTENT: 'simple', SHIM_SCENARIO: 'throttled' });
    assert.equal(thrRes.status, 1);
    const thrJson = JSON.parse(thrRes.stdout);
    assert.equal(thrJson.status, 'stopped');
    assert.equal(thrJson.reason, 'throttled');
    assert.equal(thrJson.rolledBack, true);
  } finally {
    inputsDir.cleanup();
    ws.cleanup();
    binDir.cleanup();
  }
});

test('team run restores pre-existing managed ordinary opencode.json verbatim on rollback', () => {
  const inputsDir = makeTempDir('agent-trails-trun-restore-in-');
  const ws = makeTempDir('agent-trails-trun-restore-ws-');
  const binDir = makeTempDir('agent-trails-trun-restore-bin-');
  const shimPath = join(binDir.path, 'opencode');
  const rosterPath = join(inputsDir.path, 'roster.json');
  try {
    const { flags } = writeFixtures(inputsDir.path, DEFAULT_ENTRIES);
    writeDefaultRoster(rosterPath);
    writeShimOpenCode(binDir.path, shimPath);
    const pathEnv = `${binDir.path}:${dirname(process.execPath)}:/usr/bin:/bin`;

    const prev = JSON.parse(runCli(['setup', 'preview', '--desktop', 'included-private', '--workspace', ws.path, ...flags, '--json']).stdout) as { digest: string };
    assert.equal(runCli(['setup', 'apply', '--desktop', 'included-private', '--workspace', ws.path, '--digest', prev.digest, ...flags, '--json']).status, 0);
    const before = readFileSync(join(ws.path, 'opencode.json'));

    const res = runCli([
      'team', 'run',
      '--desktop', 'included-private',
      '--workspace', ws.path,
      '--roster', rosterPath,
      '--intent', 'simple',
      '--prompt', 'hello',
      ...flags,
      '--json',
    ], { PATH: pathEnv, SHIM_INTENT: 'simple' });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(JSON.parse(res.stdout).rolledBack, true);
    assert.deepEqual(readFileSync(join(ws.path, 'opencode.json')), before);
  } finally {
    inputsDir.cleanup();
    ws.cleanup();
    binDir.cleanup();
  }
});

test('team run validates flags, global settings guard, overrides, policy checks, and public clearance', () => {
  const inputsDir = makeTempDir('agent-trails-trun-pol-in-');
  const ws = makeTempDir('agent-trails-trun-pol-ws-');
  const xdg = makeTempDir('agent-trails-trun-pol-xdg-');
  const xdgGlobal = join(xdg.path, 'opencode');
  mkdirSync(xdgGlobal, { mode: 0o700 });
  const rosterPath = join(inputsDir.path, 'roster.json');
  try {
    const { flags } = writeFixtures(inputsDir.path, [
      ...DEFAULT_ENTRIES,
      ['free-public', 'zeta-vendor/pub-one', 'default'],
    ]);
    writeDefaultRoster(rosterPath);

    const help = runCli(['team', 'run', '--help']);
    assert.equal(help.status, 0);
    assert.match(help.stdout, /Agent Trails real-input Team run driver/);

    const helpTop = runCli(['team', '--help']);
    assert.equal(helpTop.status, 0);
    assert.match(helpTop.stdout, /Agent Trails real-input Team run driver/);

    for (const bad of [
      ['team', 'bad'],
      ['team', 'run', '--help', '--json'],
      ['team', 'run', '--desktop', 'included-private', '--workspace', ws.path, '--roster', rosterPath, '--intent', 'simple', '--prompt', 'hi', '--test-cmd', 'true', ...flags],
      ['team', 'run', '--desktop', 'included-private', '--workspace', ws.path, '--roster', rosterPath, '--intent', 'bad', '--prompt', 'hi', ...flags],
      ['team', 'run', '--desktop', 'included-private', '--workspace', ws.path, '--roster', rosterPath, '--intent', 'simple', '--prompt', 'hi', '--timeout-ms', '10', ...flags],
      ['team', 'run', '--desktop', 'included-private', '--workspace', ws.path, '--roster', rosterPath, '--intent', 'simple', '--prompt', 'hi', '--client', 'invalid', ...flags],
    ]) {
      const res = runCli(bad);
      assert.equal(res.status, 2, bad.join(' '));
      assert.equal(res.stdout, '');
      assertRedacted(res.stderr, [...CANARIES, ws.path, rosterPath]);
    }

    const globalRes = runCli([
      'team', 'run',
      '--desktop', 'included-private',
      '--workspace', xdgGlobal,
      '--roster', rosterPath,
      '--intent', 'simple',
      '--prompt', 'hi',
      ...flags,
    ], { XDG_CONFIG_HOME: xdg.path });
    assert.equal(globalRes.status, 1);
    assert.equal(globalRes.stderr.trim(), 'error: sandbox global-settings-forbidden');

    const envOverrideRes = runCli([
      'team', 'run',
      '--desktop', 'included-private',
      '--workspace', ws.path,
      '--roster', rosterPath,
      '--intent', 'simple',
      '--prompt', 'hi',
      ...flags,
    ], { OPENCODE_CONFIG: '/tmp/override.json' });
    assert.equal(envOverrideRes.status, 1);
    assert.equal(envOverrideRes.stderr.trim(), 'error: sandbox override-conflict');

    writeFileSync(join(ws.path, 'opencode.jsonc'), '{}');
    const fileOverrideRes = runCli([
      'team', 'run',
      '--desktop', 'included-private',
      '--workspace', ws.path,
      '--roster', rosterPath,
      '--intent', 'simple',
      '--prompt', 'hi',
      ...flags,
    ]);
    assert.equal(fileOverrideRes.status, 1);
    assert.equal(fileOverrideRes.stderr.trim(), 'error: sandbox override-conflict');
    rmSync(join(ws.path, 'opencode.jsonc'));

    const sameFamily = join(inputsDir.path, 'same-family.json');
    writeFileSync(sameFamily, JSON.stringify({
      version: 1,
      workers: [
        { agent: 'team', group: 'included-private', id: 'alpha-vendor/lead-one', version: 'v-1', effort: 'default', family: 'shared', pool: 'p1' },
        { agent: 'writer', group: 'included-private', id: 'beta-vendor/writer-one', version: 'v-3', effort: 'medium', family: 'other', pool: 'p2' },
        { agent: 'reviewer', group: 'included-private', id: 'gamma-vendor/reviewer-one', version: 'v-4', effort: 'default', family: 'shared', pool: 'p3' },
      ],
    }));
    const sameRes = runCli([
      'team', 'run',
      '--desktop', 'included-private',
      '--workspace', ws.path,
      '--roster', sameFamily,
      '--intent', 'change',
      '--prompt', 'hi',
      ...flags,
    ]);
    assert.equal(sameRes.status, 1);
    assert.match(sameRes.stderr, /^error: invalid input;/);

    const pubRoster = join(inputsDir.path, 'pub-roster.json');
    writeFileSync(pubRoster, JSON.stringify({
      version: 1,
      workers: [
        { agent: 'team', group: 'free-public', id: 'zeta-vendor/pub-one', version: 'v-6', effort: 'default', family: 'f1', pool: 'p1' },
      ],
    }));
    const pubBlocked = runCli([
      'team', 'run',
      '--desktop', 'free-public',
      '--workspace', ws.path,
      '--roster', pubRoster,
      '--intent', 'simple',
      '--prompt', 'hi',
      ...flags,
    ]);
    assert.equal(pubBlocked.status, 1);
    assert.match(pubBlocked.stderr, /^error: invalid input;/);
    // Missing-binary check runs AFTER policy checks (empty PATH returns invalid input, not opencode-unavailable)
    const noOpencodeSame = runCli([
      'team', 'run',
      '--desktop', 'included-private',
      '--workspace', ws.path,
      '--roster', sameFamily,
      '--intent', 'change',
      '--prompt', 'hi',
      ...flags,
    ], { PATH: '' });
    assert.equal(noOpencodeSame.status, 1);
    assert.match(noOpencodeSame.stderr, /^error: invalid input;/);
  } finally {
    inputsDir.cleanup();
    ws.cleanup();
    xdg.cleanup();
  }
});

test('team run strips OpenCode env from --test-cmd, fails past 64 KiB output, and kills SIGTERM-ignoring child before rollback', () => {
  const inputsDir = makeTempDir('agent-trails-trun-hard-in-');
  const ws = makeTempDir('agent-trails-trun-hard-ws-');
  const binDir = makeTempDir('agent-trails-trun-hard-bin-');
  const shimPath = join(binDir.path, 'opencode');
  const rosterPath = join(inputsDir.path, 'roster.json');
  const pidPath = join(inputsDir.path, 'child.pid');
  try {
    const { flags } = writeFixtures(inputsDir.path, DEFAULT_ENTRIES);
    writeDefaultRoster(rosterPath);
    writeShimOpenCode(binDir.path, shimPath);
    const pathEnv = `${binDir.path}:${dirname(process.execPath)}:/usr/bin:/bin`;

    // --test-cmd sees neither AGENT_TRAILS_CLIENT nor OPENCODE_* vars
    writeFileSync(join(ws.path, 'note.txt'), 'initial\n');
    const envCheckCmd = `${process.execPath} -e "const bad=Object.keys(process.env).filter(k=>k==='AGENT_TRAILS_CLIENT'||k.startsWith('OPENCODE_')); process.exit(bad.length===0?0:1);"`;
    const envRes = runCli([
      'team', 'run',
      '--desktop', 'included-private',
      '--workspace', ws.path,
      '--roster', rosterPath,
      '--intent', 'change',
      '--prompt', 'check env',
      '--test-cmd', envCheckCmd,
      ...flags,
      '--json',
    ], { PATH: pathEnv, SHIM_INTENT: 'change' });
    assert.equal(envRes.status, 0, envRes.stderr);
    assert.equal(JSON.parse(envRes.stdout).testPassed, true);

    // --test-cmd emitting > 64 KiB fails closed before reviewer
    writeFileSync(join(ws.path, 'note.txt'), 'initial\n');
    const bigCmd = `${process.execPath} -e "process.stdout.write('x'.repeat(70000));"`;
    const bigRes = runCli([
      'team', 'run',
      '--desktop', 'included-private',
      '--workspace', ws.path,
      '--roster', rosterPath,
      '--intent', 'change',
      '--prompt', 'big output',
      '--test-cmd', bigCmd,
      ...flags,
      '--json',
    ], { PATH: pathEnv, SHIM_INTENT: 'change' });
    assert.equal(bigRes.status, 1);
    const bigJson = JSON.parse(bigRes.stdout);
    assert.equal(bigJson.status, 'stopped');
    assert.equal(bigJson.reason, 'test-failed');
    assert.equal(bigJson.testPassed, false);
    assert.equal(bigJson.rolledBack, true);

    // SIGTERM-ignoring child is SIGKILL'd and exited before rollback completes on timeoutMs
    const hangShim = `#!/usr/bin/env node
const fs = require('node:fs');
process.on('SIGTERM', () => {});
if (process.env.SHIM_PID_FILE) fs.writeFileSync(process.env.SHIM_PID_FILE, String(process.pid));
setTimeout(() => {}, 30000);
`;
    const hangBin = makeTempDir('agent-trails-trun-hang-bin-');
    try {
      const hangPath = join(hangBin.path, 'opencode');
      writeFileSync(hangPath, hangShim);
      chmodSync(hangPath, 0o700);
      const hangRes = runCli([
        'team', 'run',
        '--desktop', 'included-private',
        '--workspace', ws.path,
        '--roster', rosterPath,
        '--intent', 'simple',
        '--prompt', 'hang test',
        '--timeout-ms', '1000',
        ...flags,
        '--json',
      ], {
        PATH: `${hangBin.path}:${dirname(process.execPath)}:/usr/bin:/bin`,
        SHIM_PID_FILE: pidPath,
      });
      assert.equal(hangRes.status, 1);
      const hangJson = JSON.parse(hangRes.stdout);
      assert.equal(hangJson.status, 'stopped');
      assert.equal(hangJson.reason, 'timeout');
      assert.equal(hangJson.rolledBack, true);
      assert.equal(existsSync(join(ws.path, 'opencode.json')), false);
      const childPid = Number(readFileSync(pidPath, 'utf8').trim());
      assert.ok(Number.isInteger(childPid) && childPid > 0);
      let alive = true;
      try {
        process.kill(childPid, 0);
      } catch {
        alive = false;
      }
      assert.equal(alive, false, 'SIGTERM-ignoring child should be dead before rollback returns');
    } finally {
      hangBin.cleanup();
    }
  } finally {
    inputsDir.cleanup();
    ws.cleanup();
    binDir.cleanup();
  }
});
