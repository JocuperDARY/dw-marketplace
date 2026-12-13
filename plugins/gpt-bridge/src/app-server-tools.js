import { PROFILES } from './model-policy.js';

export const APP_SERVER_TOOL_DEFS = [
  {
    name: 'gpt_doctor',
    description:
      'Run a zero-model-call readiness check on local Codex CLI / codex app-server, auth method (without exposing tokens), and live available GPT models & resolved fast/balanced/max presets.',
    inputSchema: {
      type: 'object',
      properties: {
        includeHidden: {
          type: 'boolean',
          default: false,
          description: 'Include hidden models from codex app-server model/list (retired models remain filtered unless GPT_BRIDGE_ALLOW_RETIRED=1).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'gpt_spawn_agent',
    description:
      'Spawn a persistent GPT subagent backed by codex app-server (runs asynchronously in its own thread) or resume a persisted threadId across restarts. Defaults to ephemeral=false and mode=rw, uses dynamic model discovery, enforces WORKSPACE_BUSY on overlapping writable directories, and supports Swarm share/branch isolation.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: 'Clear task prompt and acceptance criteria for the GPT subagent (required for new threads; optional when attaching an existing threadId).',
        },
        role: {
          type: 'string',
          default: 'gpt-worker',
          description: 'Short role label shown in wait/list telemetry (e.g., "reviewer", "backend-author").',
        },
        cwd: {
          type: 'string',
          description: 'Working directory for the subagent thread (defaults to server cwd, or persisted thread cwd on resume). Protected credential dirs (.codex, .ssh, .gemini/config, .cc-switch) and "/" are rejected.',
        },
        profile: {
          type: 'string',
          enum: ['fast', 'balanced', 'max'],
          default: 'balanced',
          description: `Preset profile: fast (${PROFILES.fast.model}), balanced (${PROFILES.balanced.model}), or max (${PROFILES.max.model}).`,
        },
        model: {
          type: 'string',
          description: 'Optional explicit GPT model ID from gpt_doctor live catalog (overrides profile model; retired IDs blocked unless GPT_BRIDGE_ALLOW_RETIRED=1).',
        },
        mode: {
          type: 'string',
          enum: ['ro', 'rw', 'full'],
          default: 'rw',
          description: 'Sandbox mode: rw (workspace-write, default for coding/long tasks, exclusive per directory tree), ro (read-only, concurrent-safe for reviewers), or full (danger-full-access, exclusive).',
        },
        reasoningEffort: {
          type: 'string',
          description: 'Optional reasoning effort override (e.g., "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent") validated against the chosen model metadata from gpt_doctor.',
        },
        ephemeral: {
          type: 'boolean',
          default: false,
          description: 'When false (default), persist thread history on disk so threadId can be resumed across MCP/app-server restarts. Set true for disposable in-memory threads.',
        },
        threadId: {
          type: 'string',
          description: 'Optional persisted Codex threadId to resume across MCP/app-server restarts via thread/resume while preserving full prior context.',
        },
        resumeThreadId: {
          type: 'string',
          description: 'Alias for threadId.',
        },
        files: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional cwd-relative file paths injected into the initial prompt context.',
        },
        images: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional cwd-relative image paths attached as localImage inputs.',
        },
        developerInstructions: {
          type: 'string',
          description: 'Optional persistent developer instructions bound to the thread.',
        },
        outputSchema: {
          type: 'object',
          description: 'Optional JSON Schema constraining the assistant output for this turn.',
        },
        requestId: {
          type: 'string',
          description: 'Optional idempotency key so retries return the existing agent handle instead of spawning a duplicate.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'gpt_steer',
    description:
      'Inject mid-turn guidance into an actively running GPT subagent (or answer pending user input if paused in waiting_input state).',
    inputSchema: {
      type: 'object',
      required: ['agentId'],
      properties: {
        agentId: { type: 'string', description: 'Target agentId returned by gpt_spawn_agent.' },
        message: { type: 'string', description: 'Steer instruction for the currently running turn.' },
        answers: {
          type: 'object',
          description: 'Optional map of questionId -> answer(s) when agent is in waiting_input state.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'gpt_followup',
    description:
      'Start the next turn on an existing completed/interrupted GPT subagent thread, resolve pending questions when in waiting_input state, or resume a persisted threadId directly across MCP restarts.',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: 'Target agentId returned by gpt_spawn_agent (optional when threadId is provided).' },
        threadId: { type: 'string', description: 'Persisted Codex threadId to continue (allows resuming directly after an MCP server restart when agentId is no longer in memory).' },
        prompt: { type: 'string', description: 'Follow-up task prompt (or plain text answer when answering waiting_input).' },
        cwd: { type: 'string', description: 'Optional workspace cwd when resuming by threadId across an MCP restart.' },
        model: { type: 'string', description: 'Optional model override for this turn and subsequent turns.' },
        mode: {
          type: 'string',
          enum: ['ro', 'rw', 'full'],
          description: 'Optional sandbox mode override for this turn and subsequent turns.',
        },
        files: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional cwd-relative files injected into this turn.',
        },
        images: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional cwd-relative images attached to this turn.',
        },
        effort: {
          type: 'string',
          description: 'Optional reasoning effort override for this turn (e.g., "low", "medium", "high", "xhigh", "max", "ultra", "persistent").',
        },
        reasoningEffort: {
          type: 'string',
          description: 'Alias for effort.',
        },
        answers: {
          type: 'object',
          description: 'Structured answers keyed by questionId when resuming from waiting_input.',
        },
        outputSchema: {
          type: 'object',
          description: 'Optional JSON Schema constraining this turn output.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'gpt_interrupt',
    description: 'Interrupt an actively running GPT subagent turn cleanly while keeping its thread alive for inspection or gpt_followup.',
    inputSchema: {
      type: 'object',
      required: ['agentId'],
      properties: {
        agentId: { type: 'string', description: 'Target agentId to interrupt.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'gpt_wait_agents',
    description:
      'Event-driven wait for one or more GPT subagents without polling loops. Returns on completion, failure, interruption, waiting_input, optional event delta (waitFor="any_event"), or timeout.',
    inputSchema: {
      type: 'object',
      properties: {
        agentIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Agent IDs to watch (omit or pass [] to watch all non-closed agents).',
        },
        sinceCursor: {
          type: 'number',
          default: 0,
          description: 'Only include events with seq > sinceCursor.',
        },
        timeoutMs: {
          type: 'number',
          default: 30000,
          description: 'Maximum wait time in milliseconds.',
        },
        waitFor: {
          type: 'string',
          enum: ['terminal', 'any_event'],
          default: 'terminal',
          description: 'terminal waits for completion/interruption/failure/waiting_input; any_event wakes on the first new event > sinceCursor.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'gpt_result',
    description:
      'Read full UTF-16-safe paginated response text and structured execution telemetry (commands, fileChanges, plan, tokenUsage, pendingQuestions, errors) for a GPT subagent turn.',
    inputSchema: {
      type: 'object',
      required: ['agentId'],
      properties: {
        agentId: { type: 'string', description: 'Target agentId.' },
        turnId: { type: 'string', description: 'Optional specific turnId (defaults to latest turn).' },
        offset: { type: 'number', default: 0, description: 'Character offset (UTF-16 safe) for pagination.' },
        limit: { type: 'number', default: 16000, description: 'Maximum characters per page (up to 64000).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'gpt_list_agents',
    description: 'List active (and optionally closed) persistent GPT subagents managed by this bridge session.',
    inputSchema: {
      type: 'object',
      properties: {
        includeClosed: { type: 'boolean', default: false },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'gpt_close_agent',
    description: 'Close a GPT subagent, release its workspace write lock, and clean up active turn/input state.',
    inputSchema: {
      type: 'object',
      required: ['agentId'],
      properties: {
        agentId: { type: 'string', description: 'Agent ID to close.' },
      },
      additionalProperties: false,
    },
  },
];

function formatMcpJson(payload) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    isError: payload?.ok === false,
  };
}

/**
 * Dispatch one of the `app-server` MCP tools onto `GptAgentManager`.
 * @param {string} name
 * @param {Record<string, any>} args
 * @param {import('./agent-manager.js').GptAgentManager} manager
 */
export async function handleAppServerToolCall(name, args = {}, manager) {
  switch (name) {
    case 'gpt_doctor':
      return formatMcpJson(await manager.doctor(args));
    case 'gpt_spawn_agent':
      return formatMcpJson(await manager.spawnAgent(args));
    case 'gpt_steer':
      return formatMcpJson(await manager.steerAgent(args));
    case 'gpt_followup':
      return formatMcpJson(await manager.followupAgent(args));
    case 'gpt_interrupt':
      return formatMcpJson(await manager.interruptAgent(args));
    case 'gpt_wait_agents':
      return formatMcpJson(await manager.waitAgents(args));
    case 'gpt_result':
      return formatMcpJson(manager.getResult(args));
    case 'gpt_list_agents':
      return formatMcpJson(manager.listAgents(args));
    case 'gpt_close_agent':
      return formatMcpJson(await manager.closeAgent(args));
    default:
      return null;
  }
}
