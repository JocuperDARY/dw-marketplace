import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import crossSpawn from 'cross-spawn';

function pathEnvKey(env) {
  return Object.keys(env).find((key) => key.toLowerCase() === 'path') || 'PATH';
}

/**
 * Find an existing Codex CLI binary or wrapper script without falling back to bare `"codex"`.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string | null}
 */
export function findCodexExecutable(env = process.env) {
  const explicit = env.CODEX_PATH || env.CODEX_BIN;
  if (explicit) {
    return explicit;
  }

  const rawPath = env[pathEnvKey(env)] || '';
  const pathDirs = rawPath.split(path.delimiter).filter(Boolean);
  const candidates = process.platform === 'win32'
    ? ['codex.exe', 'codex.cmd', 'codex.ps1', 'codex']
    : ['codex'];

  for (const dir of pathDirs) {
    for (const name of candidates) {
      const candidate = path.join(dir, name);
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return candidate;
        }
      } catch {
        // Ignore unreadable PATH entries.
      }
    }
  }

  return null;
}

/**
 * Resolve Codex CLI binary path, falling back to `"codex"` when not explicitly discovered.
 * Keeps legacy `gpt-bridge` spawn behavior intact while allowing tests to inject `CODEX_PATH`.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function resolveCodexCliPath(env = process.env) {
  return findCodexExecutable(env) || 'codex';
}

/**
 * Unwrap Windows npm shims (`codex.cmd` / `codex.ps1`) to `@openai/codex/bin/codex.js` when present
 * so `app-server` stdio is never proxied through `cmd.exe` or PowerShell.
 * @param {string} resolvedPath
 * @returns {{ command: string, argsPrefix: string[], useCrossSpawn: boolean, kind: string }}
 */
export function unwrapCodexLauncher(resolvedPath) {
  const lower = resolvedPath.toLowerCase();
  if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) {
    return {
      command: process.execPath,
      argsPrefix: [resolvedPath],
      useCrossSpawn: false,
      kind: 'node-script',
    };
  }

  if (process.platform === 'win32' && (lower.endsWith('.cmd') || lower.endsWith('.bat') || lower.endsWith('.ps1'))) {
    const dir = path.dirname(resolvedPath);
    const siblingJs = path.join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
    if (fs.existsSync(siblingJs)) {
      return {
        command: process.execPath,
        argsPrefix: [siblingJs],
        useCrossSpawn: false,
        kind: 'unwrapped-npm-js',
      };
    }

    const siblingExe = path.join(dir, 'codex.exe');
    if (fs.existsSync(siblingExe)) {
      return {
        command: siblingExe,
        argsPrefix: [],
        useCrossSpawn: false,
        kind: 'sibling-exe',
      };
    }

    return {
      command: resolvedPath,
      argsPrefix: [],
      useCrossSpawn: true,
      kind: 'win-wrapper',
    };
  }

  return {
    command: resolvedPath,
    argsPrefix: [],
    useCrossSpawn: false,
    kind: lower.endsWith('.exe') ? 'native-exe' : 'binary',
  };
}

/**
 * Resolve the exact process invocation for `codex app-server --listen stdio://`.
 * @param {NodeJS.ProcessEnv} [env]
 */
export function resolveAppServerInvocation(env = process.env) {
  const discovered = findCodexExecutable(env);
  const resolvedPath = discovered || 'codex';
  const launcher = unwrapCodexLauncher(resolvedPath);
  return {
    discovered: Boolean(discovered),
    resolvedPath,
    command: launcher.command,
    args: [...launcher.argsPrefix, 'app-server', '--listen', 'stdio://'],
    useCrossSpawn: launcher.useCrossSpawn,
    kind: launcher.kind,
  };
}

/**
 * Spawn a Codex CLI process using native `spawn` where possible, or `cross-spawn` for `.cmd` fixtures.
 * @param {{ command: string, args: string[], useCrossSpawn: boolean }} invocation
 * @param {import('node:child_process').SpawnOptions} options
 */
export function spawnCodexProcess(invocation, options = {}) {
  const spawnOptions = {
    windowsHide: true,
    ...options,
    shell: false,
  };
  if (invocation.useCrossSpawn) {
    return crossSpawn(invocation.command, invocation.args, spawnOptions);
  }
  return spawn(invocation.command, invocation.args, spawnOptions);
}

/**
 * Safely terminate only the spawned child process tree (`child.pid`), never matching image names.
 * @param {import('node:child_process').ChildProcess | null | undefined} child
 * @param {{ graceMs?: number }} [options]
 * @returns {Promise<{ exited: boolean, method: string }>}
 */
export async function terminateChildTree(child, { graceMs = 2000 } = {}) {
  if (!child) {
    return { exited: true, method: 'none' };
  }

  try {
    if (child.stdin && !child.stdin.destroyed && child.stdin.writable) {
      child.stdin.end();
    }
  } catch {
    // Best-effort stdin closure.
  }

  if (child.exitCode !== null || child.signalCode !== null) {
    return { exited: true, method: 'already-exited' };
  }

  const waitForExit = (timeoutMs) => new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve(true);
      return;
    }
    let settled = false;
    const onDone = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off('exit', onDone);
      child.off('close', onDone);
      resolve(true);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.off('exit', onDone);
      child.off('close', onDone);
      resolve(false);
    }, timeoutMs);
    timer.unref?.();
    child.once('exit', onDone);
    child.once('close', onDone);
  });

  if (process.platform === 'win32') {
    const gracefullyClosed = await waitForExit(Math.min(graceMs, 400));
    if (gracefullyClosed) {
      return { exited: true, method: 'stdin-eof' };
    }
    if (child.pid) {
      try {
        execFileSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
        });
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {
          // Process may have exited concurrently.
        }
      }
    }
    const killed = await waitForExit(1000);
    return { exited: killed, method: 'win32-taskkill-pid' };
  }

  try {
    child.kill('SIGTERM');
  } catch {
    // Process may have exited concurrently.
  }
  if (await waitForExit(graceMs)) {
    return { exited: true, method: 'SIGTERM' };
  }
  try {
    child.kill('SIGKILL');
  } catch {
    // Ignore errors on already-exited child.
  }
  return { exited: await waitForExit(1000), method: 'SIGKILL' };
}
