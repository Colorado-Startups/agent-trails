import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { INVENTORY_GROUPS } from '../adapters/public.ts';
import {
  applyTeamWorkspace,
  previewTeamWorkspace,
  rollbackTeamWorkspace,
  validateWorkspaceScope,
  type TeamClient,
  type TeamWorkspaceInput,
} from './sandbox.ts';
import type { Profile, ProjectionInputs } from './setup.ts';
import {
  createTeam,
  createTeamGate,
  type Agent,
  type Intent,
  type TeamGateStats,
  type TeamIO,
  type TurnResult,
  type Worker,
} from './team.ts';
import type { Group } from './types.ts';

export class TeamRunError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(`team-run ${code}`);
    this.name = 'TeamRunError';
    this.code = code;
  }
}

export type TeamRunInput = {
  workspace: string;
  desktop: Group;
  client: TeamClient;
  intent: Intent;
  prompt: string;
  testCmd?: string;
  timeoutMs?: number;
  profiles: Profile[];
  inputs: ProjectionInputs;
  roster: Worker[];
  publicCleared: boolean;
};

export type TeamRunResult = {
  mode: 'aggregate';
  status: 'done' | 'stopped';
  reason: string;
  group: Group;
  client: TeamClient;
  intent: Intent;
  trace: (Agent | 'test')[];
  steps: number;
  costZero: boolean;
  testExecuted: boolean;
  testPassed: boolean | null;
  gate: TeamGateStats;
  rolledBack: boolean;
};

export type TeamRunDeps = {
  binary?: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
};

const INTENTS: readonly Intent[] = ['simple', 'research', 'change'];
const DEFAULT_TIMEOUT_MS = 180_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 600_000;
const MAX_PROMPT_BYTES = 65_536;
const MAX_TEXT_BYTES = 131_072;
const MAX_LINE_BYTES = 1_048_576;
const MAX_TEST_OUTPUT_BYTES = 65_536;
const KILL_GRACE_MS = 1_000;
const MAX_SUMMARY_CHARS = 4_000;
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;
const UNQUOTED_SHELL_META = /[;&|`$<>()]/;
const RATE_LIMIT_PATTERN = /429|rate[\s_-]*limit|throttl|too many requests/i;
const DARWIN_OPENCODE_CLI = '/Applications/OpenCode.app/Contents/Resources/opencode-cli';

const RESULT_PATTERNS: Record<Agent, RegExp> = {
  team: /^decision\s*:\s*(answer|research|change|throttled|failed)$/i,
  research: /^status\s*:\s*(found|throttled|failed)$/i,
  writer: /^status\s*:\s*(written|throttled|failed)$/i,
  reviewer: /^verdict\s*:\s*(approve|block|throttled|failed)$/i,
};

function fail(code: string): never {
  throw new TeamRunError(code);
}

function cleanMarkerLine(line: string): string {
  return line.trim().replace(/^[#*`>\s]+/, '').replace(/[*`.\s]+$/, '').trim();
}

export function parseCommandArgs(command: string): string[] {
  if (typeof command !== 'string' || command.trim().length === 0 || CONTROL_CHARS.test(command)) {
    fail('invalid-test-cmd');
  }
  const args: string[] = [];
  let current = '';
  let hasToken = false;
  let quote: "'" | '"' | null = null;

  for (let index = 0; index < command.length; index += 1) {
    const ch = command[index];
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '\\') {
        index += 1;
        if (index >= command.length) fail('invalid-test-cmd');
        const next = command[index];
        if (next === '"' || next === '\\' || next === '$' || next === '`') {
          current += next;
        } else {
          current += `\\${next}`;
        }
      } else if (ch === '"') {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        args.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    if (UNQUOTED_SHELL_META.test(ch)) fail('invalid-test-cmd');
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === '\\') {
      index += 1;
      if (index >= command.length) fail('invalid-test-cmd');
      current += command[index];
      hasToken = true;
      continue;
    }
    current += ch;
    hasToken = true;
  }

  if (quote !== null) fail('invalid-test-cmd');
  if (hasToken) args.push(current);
  if (args.length === 0 || args[0].length === 0) fail('invalid-test-cmd');
  return args;
}

export function parseTurnResult(agent: Agent, text: string): TurnResult {
  if (typeof text !== 'string' || text.length === 0) return 'failed';
  const pattern = RESULT_PATTERNS[agent];
  const lines = text.split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const cleaned = cleanMarkerLine(lines[index]);
    if (cleaned.length === 0) continue;
    const match = pattern.exec(cleaned);
    return match !== null ? (match[1].toLowerCase() as TurnResult) : 'failed';
  }
  return 'failed';
}

function extractSummary(agent: Agent, text: string, maxChars = MAX_SUMMARY_CHARS): string {
  const pattern = RESULT_PATTERNS[agent];
  const lines = text.split(/\r?\n/);
  let end = lines.length;
  while (end > 0 && lines[end - 1].trim().length === 0) end -= 1;
  if (end > 0 && pattern.test(cleanMarkerLine(lines[end - 1]))) {
    end -= 1;
  }
  return lines.slice(0, end).join('\n').trim().slice(0, maxChars);
}

function buildRolePrompt(
  agent: Agent,
  intent: Intent,
  userPrompt: string,
  context: { leadSummary: string; writerSummary: string; testExecuted: boolean },
): string {
  if (agent === 'team') {
    if (intent === 'simple') {
      return `You are the team lead (no tools, 1 step). User request:\n${userPrompt}\n\nAnswer directly and concisely. End your reply with a final line containing exactly: DECISION: answer`;
    }
    if (intent === 'research') {
      return `You are the team lead (no tools, 1 step). User request:\n${userPrompt}\n\nWrite a concise read-only research instruction for the research worker. End your reply with a final line containing exactly: DECISION: research`;
    }
    return `You are the team lead (no tools, 1 step). User request:\n${userPrompt}\n\nWrite a concrete single-edit implementation instruction for the writer worker (only 1 write/edit tool call is available). End your reply with a final line containing exactly: DECISION: change`;
  }
  if (agent === 'research') {
    const leadBlock = context.leadSummary.length > 0 ? `\n\nLead instruction:\n${context.leadSummary}` : '';
    return `You are the read-only research worker (at most 1 read tool call, then 1 final reply). User request:\n${userPrompt}${leadBlock}\n\nRead the relevant workspace file if needed, summarize findings concisely, and end your reply with a final line containing exactly: STATUS: found`;
  }
  if (agent === 'writer') {
    const leadBlock = context.leadSummary.length > 0 ? `\n\nLead instruction:\n${context.leadSummary}` : '';
    return `You are the writer worker (at most 1 write/edit tool call, then 1 final reply; no shell). User request:\n${userPrompt}${leadBlock}\n\nApply the requested workspace edit in one tool call, then summarize what changed and end your reply with a final line containing exactly: STATUS: written`;
  }
  const writerBlock = context.writerSummary.length > 0 ? `\n\nWriter summary:\n${context.writerSummary}` : '';
  const testLine = context.testExecuted
    ? 'Bounded test outcome: pass'
    : 'Bounded test outcome: workspace integrity check passed (no host test command)';
  return `You are the independent reviewer (at most 1 read tool call, then 1 final reply; read-only, no edits). User request:\n${userPrompt}${writerBlock}\n\n${testLine}\n\nInspect the modified workspace file if needed and verify the change matches the request without defects. End your reply with a final line containing exactly: VERDICT: approve (if acceptable) or VERDICT: block (if defective).`;
}

export function resolveOpenCodeBinary(env: NodeJS.ProcessEnv = process.env): string {
  const pathValue = env.PATH ?? '';
  for (const dir of pathValue.split(delimiter)) {
    if (dir.length === 0) continue;
    const candidate = join(dir, 'opencode');
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // Keep scanning PATH entries.
    }
  }
  if (process.platform === 'darwin') {
    try {
      accessSync(DARWIN_OPENCODE_CLI, constants.X_OK);
      if (statSync(DARWIN_OPENCODE_CLI).isFile()) return DARWIN_OPENCODE_CLI;
    } catch {
      // Fall through to unavailable error.
    }
  }
  fail('opencode-unavailable');
}

function buildOpenCodeEnv(baseEnv: NodeJS.ProcessEnv, client: TeamClient): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (key.startsWith('OPENCODE_') && key.includes('CONFIG')) continue;
    env[key] = value;
  }
  env.AGENT_TRAILS_CLIENT = client;
  env.OPENCODE_DISABLE_AUTOUPDATE = 'true';
  return env;
}

function buildTestEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (key === 'AGENT_TRAILS_CLIENT' || key.startsWith('OPENCODE_')) continue;
    env[key] = value;
  }
  return env;
}

function killChild(child: ChildProcess | null): void {
  if (child === null || child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.kill('SIGTERM');
  } catch {
    return;
  }
  const timer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGKILL');
      } catch {
        // Process already exited.
      }
    }
  }, KILL_GRACE_MS);
  child.once('close', () => clearTimeout(timer));
  child.once('error', () => clearTimeout(timer));
  timer.unref();
}

async function waitForChildClose(closePromise: Promise<void> | null, maxWaitMs: number): Promise<void> {
  if (closePromise === null) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      closePromise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, maxWaitMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function runTeamDriver(input: TeamRunInput, deps: TeamRunDeps = {}): Promise<TeamRunResult> {
  if (!INTENTS.includes(input.intent)) fail('invalid-prompt');
  if (input.client !== 'opencode-desktop' && input.client !== 'devin-acp') fail('invalid-prompt');
  if (!INVENTORY_GROUPS.includes(input.desktop)) fail('invalid-prompt');
  if (
    typeof input.prompt !== 'string' ||
    input.prompt.trim().length === 0 ||
    input.prompt.includes('\0') ||
    Buffer.byteLength(input.prompt, 'utf8') > MAX_PROMPT_BYTES
  ) {
    fail('invalid-prompt');
  }
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < MIN_TIMEOUT_MS || timeoutMs > MAX_TIMEOUT_MS) {
    fail('invalid-timeout');
  }
  let testArgv: string[] | null = null;
  if (input.testCmd !== undefined) {
    if (input.intent !== 'change') fail('invalid-test-cmd');
    testArgv = parseCommandArgs(input.testCmd);
  }

  const canonicalWorkspace = validateWorkspaceScope(input.workspace, true);
  const baseEnv = deps.env ?? process.env;

  const perPoolBudget = input.intent === 'simple' ? 1 : input.intent === 'research' ? 3 : 5;
  const capacity: Record<string, number> = {};
  for (const worker of input.roster) {
    capacity[worker.pool] = perPoolBudget;
  }

  const team = createTeam(
    { inputs: input.inputs, roster: input.roster },
    {
      group: input.desktop,
      publicCleared: input.publicCleared,
      capacity,
      timeoutMs,
      now: deps.now,
    },
  );

  const binary = deps.binary ?? resolveOpenCodeBinary(baseEnv);

  const gate = await createTeamGate(0);
  let applied = false;
  let undoDigest: string | null = null;
  let totalZeroSteps = 0;
  let costAborted = false;
  let interrupted = false;
  let testExecuted = false;
  let testPassed: boolean | null = null;
  let leadSummary = '';
  let writerSummary = '';
  let activeChild: ChildProcess | null = null;
  let activeChildClose: Promise<void> | null = null;
  let rolledBack = false;
  let rollbackFailed = false;
  let outcome: { status: 'done' | 'stopped'; reason: string; trace: (Agent | 'test')[] } = {
    status: 'stopped',
    reason: 'failed',
    trace: [],
  };

  const onSignal = (): void => {
    interrupted = true;
    gate.disarm();
    killChild(activeChild);
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  const opencodeEnv = buildOpenCodeEnv(baseEnv, input.client);
  const testEnv = buildTestEnv(baseEnv);

  try {
    const teamInput: TeamWorkspaceInput = {
      workspace: canonicalWorkspace,
      desktop: input.desktop,
      client: input.client,
      port: gate.port,
      profiles: input.profiles,
      inputs: input.inputs,
      roster: input.roster,
      publicCleared: input.publicCleared,
    };
    const preview = previewTeamWorkspace(teamInput);
    const appliedResult = applyTeamWorkspace({ ...teamInput, digest: preview.digest });
    applied = true;
    undoDigest = appliedResult.digest;

    const io: TeamIO = {
      async turn(worker: Worker, authorize: () => boolean, signal: AbortSignal): Promise<TurnResult> {
        if (costAborted || interrupted || signal.aborted) return 'failed';
        const sessionID = `ses_at_${randomBytes(12).toString('hex')}`;
        const modelArg = worker.effort === 'default' ? worker.id : `${worker.id}#${worker.effort}`;
        const rolePrompt = buildRolePrompt(worker.agent, input.intent, input.prompt, {
          leadSummary,
          writerSummary,
          testExecuted,
        });

        gate.arm({
          sessionID,
          agent: worker.agent,
          id: worker.id,
          effort: worker.effort,
          authorize: () => !costAborted && !interrupted && authorize(),
        });

        let collectedText = '';
        let collectedBytes = 0;
        let lineBuffer = '';
        let stderrSample = '';
        let turnZeroSteps = 0;
        let turnError = false;
        let turnThrottled = false;
        let spawnError = false;

        const child = spawn(
          binary,
          [
            'run',
            '--standalone',
            '--archived',
            '--session',
            sessionID,
            '--agent',
            worker.agent,
            '--model',
            modelArg,
            '--format',
            'json',
            rolePrompt,
          ],
          {
            cwd: canonicalWorkspace,
            shell: false,
            env: opencodeEnv,
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        );
        activeChild = child;

        const handleEventLine = (rawLine: string): void => {
          if (costAborted) return;
          const trimmed = rawLine.trim();
          if (!trimmed.startsWith('{')) return;
          let evt: unknown;
          try {
            evt = JSON.parse(trimmed) as unknown;
          } catch {
            return;
          }
          if (typeof evt !== 'object' || evt === null || Array.isArray(evt)) return;
          const record = evt as Record<string, unknown>;
          const type = record.type;
          if (type === 'text') {
            const part = record.part;
            if (typeof part === 'object' && part !== null && !Array.isArray(part)) {
              const text = (part as Record<string, unknown>).text;
              if (typeof text === 'string' && collectedBytes < MAX_TEXT_BYTES) {
                const remainingBytes = MAX_TEXT_BYTES - collectedBytes;
                const chunkBytes = Buffer.byteLength(text, 'utf8');
                if (chunkBytes <= remainingBytes) {
                  collectedText += text;
                  collectedBytes += chunkBytes;
                } else {
                  collectedText += Buffer.from(text, 'utf8').subarray(0, remainingBytes).toString('utf8');
                  collectedBytes = MAX_TEXT_BYTES;
                }
              }
            }
          } else if (type === 'step_finish') {
            const part = record.part;
            const stepCost = typeof part === 'object' && part !== null && !Array.isArray(part)
              ? (part as Record<string, unknown>).cost
              : undefined;
            if (typeof stepCost !== 'number' || !Number.isFinite(stepCost) || stepCost !== 0) {
              costAborted = true;
              gate.disarm();
              killChild(child);
              return;
            }
            turnZeroSteps += 1;
            totalZeroSteps += 1;
          } else if (type === 'error') {
            turnError = true;
            try {
              const blob = JSON.stringify(record.error ?? record);
              if (RATE_LIMIT_PATTERN.test(blob)) turnThrottled = true;
            } catch {
              // Keep turnError true without inspecting non-serializable values.
            }
          }
        };

        const onAbort = (): void => {
          gate.disarm();
          killChild(child);
        };
        signal.addEventListener('abort', onAbort, { once: true });

        let lineOverflow = false;
        const exitPromise = new Promise<number | null>((resolve) => {
          child.stdout?.setEncoding('utf8');
          child.stdout?.on('data', (chunk: string) => {
            if (costAborted || lineOverflow) return;
            lineBuffer += chunk;
            let newlineIndex = lineBuffer.indexOf('\n');
            while (newlineIndex !== -1) {
              const line = lineBuffer.slice(0, newlineIndex);
              lineBuffer = lineBuffer.slice(newlineIndex + 1);
              handleEventLine(line);
              if (costAborted) {
                lineBuffer = '';
                return;
              }
              newlineIndex = lineBuffer.indexOf('\n');
            }
            if (Buffer.byteLength(lineBuffer, 'utf8') > MAX_LINE_BYTES) {
              lineOverflow = true;
              lineBuffer = '';
              gate.disarm();
              killChild(child);
            }
          });
          child.stderr?.setEncoding('utf8');
          child.stderr?.on('data', (chunk: string) => {
            if (stderrSample.length < 2048) {
              stderrSample += chunk.slice(0, 2048 - stderrSample.length);
            }
          });
          child.once('error', () => {
            spawnError = true;
            resolve(null);
          });
          child.once('close', (code) => {
            if (!costAborted && !lineOverflow && lineBuffer.length > 0) {
              handleEventLine(lineBuffer);
            }
            lineBuffer = '';
            resolve(code);
          });
        });
        activeChildClose = exitPromise.then(() => {});

        try {
          const exitCode = await exitPromise;

          if (costAborted || signal.aborted || interrupted) return 'failed';
          if (lineOverflow) return 'failed';
          if (turnThrottled) return 'throttled';
          if (exitCode !== 0 && RATE_LIMIT_PATTERN.test(stderrSample)) return 'throttled';
          if (spawnError || exitCode !== 0 || turnError || turnZeroSteps === 0) return 'failed';

          const parsed = parseTurnResult(worker.agent, collectedText);
          if (worker.agent === 'team') leadSummary = extractSummary(worker.agent, collectedText);
          if (worker.agent === 'writer') writerSummary = extractSummary(worker.agent, collectedText);
          return parsed;
        } finally {
          signal.removeEventListener('abort', onAbort);
          if (activeChild === child) {
            activeChild = null;
            activeChildClose = null;
          }
          gate.disarm();
        }
      },

      async test(signal: AbortSignal): Promise<boolean> {
        if (costAborted || interrupted || signal.aborted) {
          testPassed = false;
          return false;
        }
        if (testArgv === null) {
          try {
            validateWorkspaceScope(canonicalWorkspace, true);
            const ok = statSync(join(canonicalWorkspace, 'opencode.json')).isFile();
            testPassed = ok;
            return ok;
          } catch {
            testPassed = false;
            return false;
          }
        }

        testExecuted = true;
        let spawnError = false;
        let outputBytes = 0;
        const child = spawn(testArgv[0], testArgv.slice(1), {
          cwd: canonicalWorkspace,
          shell: false,
          env: testEnv,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        activeChild = child;

        const drain = (chunk: Buffer): void => {
          outputBytes += chunk.length;
          if (outputBytes > MAX_TEST_OUTPUT_BYTES) {
            killChild(child);
          }
        };
        const onAbort = (): void => {
          killChild(child);
        };
        signal.addEventListener('abort', onAbort, { once: true });

        const exitPromise = new Promise<number | null>((resolve) => {
          child.stdout?.on('data', drain);
          child.stderr?.on('data', drain);
          child.once('error', () => {
            spawnError = true;
            resolve(null);
          });
          child.once('close', (code) => {
            resolve(code);
          });
        });
        activeChildClose = exitPromise.then(() => {});

        try {
          const exitCode = await exitPromise;
          testPassed = !spawnError && !signal.aborted && !interrupted && outputBytes <= MAX_TEST_OUTPUT_BYTES && exitCode === 0;
          return testPassed;
        } finally {
          signal.removeEventListener('abort', onAbort);
          if (activeChild === child) {
            activeChild = null;
            activeChildClose = null;
          }
        }
      },
    };

    outcome = await team.run(input.intent, io);
  } finally {
    gate.disarm();
    const pendingChild = activeChild;
    const pendingClose = activeChildClose;
    if (pendingChild !== null) {
      killChild(pendingChild);
      await waitForChildClose(pendingClose, KILL_GRACE_MS + 2_000);
    }
    await gate.close().catch(() => {});
    try {
      if (applied) {
        if (undoDigest !== null) {
          try {
            rollbackTeamWorkspace(canonicalWorkspace, input.desktop, input.client, undoDigest);
            rolledBack = true;
          } catch {
            rolledBack = false;
            rollbackFailed = true;
          }
        } else {
          rolledBack = true;
        }
      }
    } finally {
      process.removeListener('SIGINT', onSignal);
      process.removeListener('SIGTERM', onSignal);
    }
  }

  const gateStats = gate.stats();
  if (costAborted) {
    return {
      mode: 'aggregate',
      status: 'stopped',
      reason: 'nonzero-cost',
      group: input.desktop,
      client: input.client,
      intent: input.intent,
      trace: outcome.trace,
      steps: totalZeroSteps,
      costZero: false,
      testExecuted,
      testPassed,
      gate: gateStats,
      rolledBack,
    };
  }
  if (rollbackFailed) {
    return {
      mode: 'aggregate',
      status: 'stopped',
      reason: 'rollback-failed',
      group: input.desktop,
      client: input.client,
      intent: input.intent,
      trace: outcome.trace,
      steps: totalZeroSteps,
      costZero: true,
      testExecuted,
      testPassed,
      gate: gateStats,
      rolledBack: false,
    };
  }
  if (interrupted) {
    return {
      mode: 'aggregate',
      status: 'stopped',
      reason: 'interrupted',
      group: input.desktop,
      client: input.client,
      intent: input.intent,
      trace: outcome.trace,
      steps: totalZeroSteps,
      costZero: true,
      testExecuted,
      testPassed,
      gate: gateStats,
      rolledBack,
    };
  }

  return {
    mode: 'aggregate',
    status: outcome.status,
    reason: outcome.reason,
    group: input.desktop,
    client: input.client,
    intent: input.intent,
    trace: outcome.trace,
    steps: totalZeroSteps,
    costZero: totalZeroSteps > 0 || outcome.trace.length === 0,
    testExecuted,
    testPassed,
    gate: gateStats,
    rolledBack,
  };
}
