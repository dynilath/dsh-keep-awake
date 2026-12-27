/**
 * Keep-awake Host plugin.
 *
 * While at least one live DSH agent reports status "running", this plugin holds
 * an operating-system idle-sleep inhibitor. The inhibitor is a separate helper
 * process owned by this plugin, so no native module is required:
 *
 *   Windows  PowerShell -> SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED)
 *   macOS    caffeinate -i -w <host pid>
 *   Linux    systemd-inhibit --what=sleep:idle ... cat
 *
 * The lock is released when the last running agent stops, when the plugin is
 * disabled or unloaded, and when the helper or the Host process exits.
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HELPER_SCRIPT = fileURLToPath(new URL('./keep-awake.ps1', import.meta.url));
const RETRY_MIN_MS = 5_000;
const RETRY_MAX_MS = 60_000;
const PLATFORM = process.platform;

/** Cordis plugin name. */
export const name = 'dsh-keep-awake';

/** Required Host service: live-agent registry and status events. */
export const inject = ['agents'];

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 */
export function apply(ctx) {
  /** Session ids of live agents currently in status "running". */
  const running = new Set();
  /** @type {{ child: import('node:child_process').ChildProcess, ready: boolean, stderr: string } | null} */
  let lock = null;
  let disposed = false;
  let unsupported = false;
  let retryTimer = null;
  let retryDelay = RETRY_MIN_MS;

  const warn = (message) => {
    try {
      ctx.logger.warn(`[keep-awake] ${message}`);
    } catch {
      // Logging must never break sleep inhibition or its cleanup.
    }
  };

  function spawnHelper() {
    if (PLATFORM === 'win32') {
      const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
      const executable = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      return spawn(
        executable,
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', HELPER_SCRIPT],
        { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
      );
    }
    if (PLATFORM === 'darwin') {
      // -i prevents idle sleep without preventing display sleep.
      // -w ties the helper's lifetime to the Host process, even after a crash.
      return spawn('/usr/bin/caffeinate', ['-i', '-w', String(process.pid)], {
        stdio: ['ignore', 'ignore', 'pipe'],
      });
    }
    if (PLATFORM === 'linux') {
      // `cat` keeps the inhibitor alive while its stdin pipe stays open; the
      // pipe closes when the Host exits, which also releases the inhibitor.
      return spawn(
        'systemd-inhibit',
        [
          '--what=sleep:idle',
          '--who=DSH',
          '--why=DSH agents are working',
          '--mode=block',
          'cat',
        ],
        { stdio: ['pipe', 'ignore', 'pipe'], detached: true },
      );
    }
    return null;
  }

  function cancelRetry() {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  }

  function scheduleRetry() {
    if (disposed || unsupported || running.size === 0) return;
    cancelRetry();
    const delay = retryDelay;
    retryDelay = Math.min(retryDelay * 2, RETRY_MAX_MS);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (!disposed && running.size > 0 && lock === null) acquire();
    }, delay);
    retryTimer.unref?.();
  }

  function acquire() {
    if (disposed || unsupported || lock !== null || running.size === 0) return;

    let child;
    try {
      child = spawnHelper();
    } catch (error) {
      warn(`could not start the sleep-inhibition helper: ${String(error)}`);
      scheduleRetry();
      return;
    }
    if (child === null) {
      unsupported = true;
      warn(`idle-sleep inhibition is not implemented for platform "${PLATFORM}"`);
      return;
    }

    /** @type {{ child: import('node:child_process').ChildProcess, ready: boolean, stderr: string }} */
    const entry = { child, ready: false, stderr: '' };
    lock = entry;

    child.once('error', (error) => {
      if (lock !== entry) return;
      lock = null;
      stopChild(entry.child);
      warn(`sleep-inhibition helper failed: ${String(error)}`);
      scheduleRetry();
    });

    if (PLATFORM === 'win32') {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        if (!entry.ready && chunk.includes('LOCKED')) {
          entry.ready = true;
          retryDelay = RETRY_MIN_MS;
        }
      });
    } else {
      child.once('spawn', () => {
        entry.ready = true;
        retryDelay = RETRY_MIN_MS;
      });
    }

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      entry.stderr = (entry.stderr + chunk).slice(-2_000);
    });
    child.stdin?.on('error', () => {
      // The helper may exit before a graceful stdin close; the exit path owns reporting.
    });

    child.once('exit', (code, signal) => {
      if (lock !== entry) return; // intentionally released
      lock = null;
      const stderr = entry.stderr.trim();
      const detail = stderr || `exit code ${code ?? 'null'}${signal ? `, signal ${signal}` : ''}`;
      warn(`sleep-inhibition helper exited before the work finished (${detail})`);
      scheduleRetry();
    });
  }

  function stopChild(child) {
    try {
      child.stdin?.end();
    } catch {
      // Already closed.
    }
    if (PLATFORM === 'linux' && child.pid !== undefined) {
      // The Linux helper is detached so its `cat` child stays in the same
      // group; terminate the whole group, falling back to the direct child.
      try {
        process.kill(-child.pid, 'SIGTERM');
        return;
      } catch {
        // Fall through to the direct kill.
      }
    }
    try {
      child.kill();
    } catch {
      // Already gone.
    }
  }

  function release() {
    const entry = lock;
    if (entry === null) return;
    lock = null;
    stopChild(entry.child);
  }

  function sync() {
    if (disposed) return;
    if (running.size > 0) {
      if (lock === null) acquire();
      return;
    }
    cancelRetry();
    release();
  }

  function add(agent) {
    if (agent === undefined || agent === null) return;
    const status = agent.status;
    if (status !== undefined && status !== 'running') return;
    if (running.has(agent.id)) return;
    running.add(agent.id);
    sync();
  }

  function remove(agent) {
    if (agent === undefined || agent === null) return;
    if (!running.delete(agent.id)) return;
    sync();
  }

  // Register cleanup first so a failure while seeding still tears down.
  ctx.effect(() => () => {
    disposed = true;
    cancelRetry();
    release();
  }, 'keep-awake.lifecycle()');

  ctx.on('agent/status', ({ agent, status }) => {
    if (status === 'running') add(agent);
    else remove(agent);
  });

  ctx.on('agent/created', ({ agent }) => {
    // Normally a new agent starts idle; cover a restored or waking agent that
    // is already running when this plugin sees it.
    if (agent?.status === 'running') add(agent);
  });

  ctx.on('agent/disposed', ({ agent }) => {
    remove(agent);
  });

  // Seed from live agents so enabling the plugin during a running turn, or
  // reloading it via HMR, keeps the current work protected.
  try {
    for (const agent of ctx.agents.list()) {
      if (agent?.status === 'running' && !running.has(agent.id)) running.add(agent.id);
    }
  } catch (error) {
    warn(`could not read the live agent list: ${String(error)}`);
  }
  sync();
}
