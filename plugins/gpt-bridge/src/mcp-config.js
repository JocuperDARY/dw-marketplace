import { fileURLToPath } from 'node:url';
import { RootsListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { validateWorkspaceCwd } from './path-policy.js';

const clients = new Set(['generic', 'claude', 'codex', 'cursor', 'vscode', 'windsurf', 'gemini', 'antigravity']);

export function parseOptions(argv) {
  const options = { client: 'generic', printConfig: false, doctor: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--doctor') {
      options.doctor = true;
    } else if (arg === '--mcp-config' || arg === '--print-mcp-config') {
      options.printConfig = true;
    } else {
      const match = /^(--cwd|--default-cwd|--client)(?:=(.*))?$/.exec(arg);
      if (!match) throw new Error('Unknown option: ' + arg);
      const value = match[2] ?? argv[++i];
      if (!value?.trim() || value.startsWith('--')) throw new Error('Missing value for ' + match[1]);
      if (match[1] === '--client') {
        if (!clients.has(value)) throw new Error('Unknown MCP client: ' + value);
        options.client = value;
      } else {
        options.defaultCwd = value;
      }
    }
  }
  return options;
}

export function renderConfig({ client, defaultCwd }) {
  const args = [fileURLToPath(new URL('../index.js', import.meta.url))];
  if (defaultCwd !== undefined) args.push('--default-cwd', defaultCwd);
  const command = process.execPath;
  if (client === 'codex') {
    return ['[mcp_servers.gpt-bridge]', 'command = ' + JSON.stringify(command),
      'args = ' + JSON.stringify(args)].join('\n');
  }
  const vscode = client === 'vscode';
  return JSON.stringify({
    [vscode ? 'servers' : 'mcpServers']: {
      'gpt-bridge': { ...(vscode ? { type: 'stdio' } : {}), command, args },
    },
  }, null, 2);
}

async function firstRoot(server, env) {
  const result = await server.listRoots(undefined, { timeout: 3000 });
  for (const root of result.roots) {
    if (typeof root?.uri !== 'string' || !root.uri.startsWith('file://')) continue;
    try {
      const check = validateWorkspaceCwd(fileURLToPath(root.uri), env);
      if (check.ok) return check.cwd;
    } catch {
      // A malformed file URL does not invalidate later usable directories.
    }
  }
  return null;
}

// Every client shares an active request. Only notifying clients can safely
// reuse a completed selection, and even then the directory may disappear.
export function createDefaultCwdResolver(server, { defaultCwd, env = process.env } = {}) {
  let generation = 0;
  let cachedCwd;
  let pending;
  server.setNotificationHandler(RootsListChangedNotificationSchema, () => {
    generation++;
    cachedCwd = undefined;
    pending = undefined;
  });
  return async () => {
    if (defaultCwd !== undefined) return defaultCwd;
    if (env.GPT_BRIDGE_DEFAULT_CWD !== undefined) return env.GPT_BRIDGE_DEFAULT_CWD;
    while (true) {
      const roots = server.getClientCapabilities()?.roots;
      if (!roots) return process.cwd();
      if (cachedCwd) {
        const checked = validateWorkspaceCwd(cachedCwd, env);
        if (roots.listChanged === true && checked.ok) return checked.cwd;
        cachedCwd = undefined;
      }

      const current = generation;
      pending ??= firstRoot(server, env).catch(() => null);
      const flight = pending;
      const cwd = await flight;
      if (current !== generation) continue;
      if (pending === flight) {
        pending = undefined;
        if (roots.listChanged === true) cachedCwd = cwd;
      }
      return cwd ?? process.cwd();
    }
  };
}
