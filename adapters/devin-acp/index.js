const TEAM_AGENTS = ['team', 'research', 'writer', 'reviewer'];
const MANUAL_AGENTS = ['build', 'plan'];
const VERIFIED_VERSIONS = ['2.6.3', '2.6.6'];
const INVENTORY_GROUPS = ['free-private', 'free-public', 'included-private'];
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;

function validInventoryId(value) {
  if (typeof value !== 'string') return false;
  const [provider, ...parts] = value.split('/');
  return (
    /^[a-zA-Z0-9._-]+$/.test(provider) &&
    parts.length > 0 &&
    parts.every((part) => part.length > 0 && !/\s/.test(part) && !CONTROL_CHARS.test(part))
  );
}

function blocked(kind) {
  throw new Error(kind === 'title' ? 'Blocked by ACP profile: title' : 'Blocked by ACP profile');
}

function validTeamOptions(options) {
  if (!Number.isInteger(options.teamPort) || options.teamPort < 1024 || options.teamPort > 65535) return null;
  if (typeof options.group !== 'string' || !INVENTORY_GROUPS.includes(options.group)) return null;
  if (!Array.isArray(options.workers) || options.workers.length === 0) return null;
  const byAgent = new Map();
  const seenIds = new Set();
  for (const worker of options.workers) {
    if (
      worker === null ||
      typeof worker !== 'object' ||
      !TEAM_AGENTS.includes(worker.agent) ||
      !validInventoryId(worker.id) ||
      seenIds.has(worker.id) ||
      typeof worker.effort !== 'string' ||
      worker.effort.trim().length === 0 ||
      CONTROL_CHARS.test(worker.effort)
    ) {
      return null;
    }
    seenIds.add(worker.id);
    const list = byAgent.get(worker.agent) ?? [];
    list.push({ id: worker.id, effort: worker.effort });
    byAgent.set(worker.agent, list);
  }
  if ((byAgent.get('team') ?? []).length !== 1) return null;
  return byAgent;
}

export default {
  id: 'agent-trails.devin-acp',
  async setup(ctx) {
    const client = ctx.options.client === undefined ? 'devin-acp' : ctx.options.client;
    const base = (client === 'devin-acp' || client === 'opencode-desktop') &&
      process.env.AGENT_TRAILS_CLIENT === client &&
      VERIFIED_VERSIONS.includes(ctx.app.version) &&
      ctx.location.directory === ctx.options.workspace;
    const teamRequested = ctx.options.teamPort !== undefined;
    const team = teamRequested ? validTeamOptions(ctx.options) : null;
    // An explicit but invalid team option fails closed: nothing is scoped.
    const scoped = base && (!teamRequested || team !== null);

    const choices = new Map((ctx.options.choices ?? []).map((choice) => [choice.id, choice.effort]));
    const allowedIds = team === null
      ? new Set(choices.keys())
      : new Set([...team.values()].flat().map((worker) => worker.id));
    await ctx.model.transform((editor) => {
      for (const model of editor.list()) {
        if (!scoped || !allowedIds.has(`${model.providerID}/${model.id}`)) {
          editor.remove(model.providerID, model.id);
        }
      }
    });

    if (team !== null && scoped) {
      const port = ctx.options.teamPort;
      const lead = team.get('team')[0];
      await ctx.session.hook('model.request', async (event) => {
        const { providerID, id, variant } = event.model;
        const key = `${providerID}/${id}`;
        const effort = variant ?? 'default';
        let exact = false;
        if (MANUAL_AGENTS.includes(event.agent)) {
          exact = key === lead.id && effort === lead.effort;
        } else if (TEAM_AGENTS.includes(event.agent)) {
          exact = (team.get(event.agent) ?? []).some((worker) => worker.id === key && worker.effort === effort);
        }
        if (
          event.kind !== 'primary' ||
          !exact ||
          typeof event.sessionID !== 'string' ||
          event.sessionID.length === 0
        ) {
          blocked(event.kind);
        }
        const response = await fetch(`http://127.0.0.1:${port}/team/authorize`, {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.timeout(2000),
          body: JSON.stringify({ sessionID: event.sessionID, agent: event.agent, id: key, effort }),
        });
        if (response.status !== 204) blocked(event.kind);
        event.headers['x-agent-trails-kind'] = event.kind;
        event.headers['x-agent-trails-agent'] = event.agent;
      });
      return;
    }

    await ctx.session.hook('model.request', (event) => {
      const { providerID, id, variant } = event.model;
      const key = `${providerID}/${id}`;
      if (
        !scoped ||
        event.kind !== 'primary' ||
        !MANUAL_AGENTS.includes(event.agent) ||
        !choices.has(key) ||
        choices.get(key) !== (variant ?? 'default')
      ) {
        blocked(event.kind);
      }
      event.headers['x-agent-trails-kind'] = event.kind;
      event.headers['x-agent-trails-agent'] = event.agent;
    });
  },
};
