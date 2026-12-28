/**
 * Keep-awake Host plugin.
 *
 * While at least one live DSH agent reports status "running", or at least one
 * background job is still alive, this plugin holds operating-system idle-sleep
 * inhibitors. The inhibitor is a separate helper process owned by this plugin,
 * so no native module is required:
 *
 *   Windows  PowerShell -> SetThreadExecutionState(
 *              ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED)
 *   macOS    caffeinate -d -i -w <host pid>
 *   Linux    systemd-inhibit --what=sleep:idle ... cat
 *
 * On Windows Modern Standby machines, ES_SYSTEM_REQUIRED alone is not enough in
 * practice: when the display idle timer turns the screen off, Windows can enter
 * Modern Standby (S0 low-power idle) and suspend work. Holding ES_DISPLAY_REQUIRED
 * as well keeps the display on while work is active, preventing that path.
 *
 * The lock is held for a short grace period after the last agent and job stop,
 * so brief gaps between turns do not let an already-expired idle timer put the
 * machine to sleep. It is released immediately when the plugin is disabled or
 * unloaded, and it is released by the OS when the helper or Host exits.
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HELPER_SCRIPT = fileURLToPath(new URL('./keep-awake.ps1', import.meta.url));
const RETRY_MIN_MS = 5_000;
const RETRY_MAX_MS = 60_000;
const DEFAULT_IDLE_GRACE_MS = 5 * 60_000;
const MAX_IDLE_GRACE_MS = 60 * 60_000;
const PLATFORM = process.platform;

function resolveIdleGrace() {
  const raw = process.env.DSH_KEEP_AWAKE_GRACE_MS;
  if (raw === undefined || raw === '') return DEFAULT_IDLE_GRACE_MS;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return DEFAULT_IDLE_GRACE_MS;
  return Math.min(value, MAX_IDLE_GRACE_MS);
}

const IDLE_GRACE_MS = resolveIdleGrace();

/** Cordis plugin name. */
export const name = 'dsh-keep-awake';

/** Required Host service: live-agent registry and status events. */
export const inject = ['agents'];

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 */
export function apply(ctx) {
  /** Session ids of live agents currently in status "running". */
  const runningAgents = new Set();
  /** @type {Map<unknown, unknown>} live job id -> owning session id (or undefined) */
  const activeJobs = new Map();
  /** @type {{ child: import('node:child_process').ChildProcess, ready: boolean, stderr: string } | null} */
  let lock = null;
  let disposed = false;
  let unsupported = false;
  let retryTimer = null;
  let retryDelay = RETRY_MIN_MS;
  let idleTimer = null;

  const warn = (message) => {
    try {
      ctx.logger.warn(`[keep-awake] ${message}`);
    } catch {
      // Logging must never break sleep inhibition or its cleanup.
    }
  };

  function hasActivity() {
    return runningAgents.size > 0 || activeJobs.size > 0;
  }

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
      // -d keeps the display on (Modern Standby must not be triggered by
      // display idle), -i prevents idle system sleep, and -w ties the helper's
      // lifetime to the Host process, even after a crash.
      return spawn('/usr/bin/caffeinate', ['-d', '-i', '-w', String(process.pid)], {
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
          '--why=DSH agents or background jobs are working',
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

  function cancelIdle() {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function scheduleRetry() {
    if (disposed || unsupported || !hasActivity()) return;
    cancelRetry();
    const delay = retryDelay;
    retryDelay = Math.min(retryDelay * 2, RETRY_MAX_MS);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (!disposed && hasActivity() && lock === null) acquire();
    }, delay);
    retryTimer.unref?.();
  }

  function acquire() {
    if (disposed || unsupported || lock !== null || !hasActivity()) return;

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
    if (hasActivity()) {
      cancelIdle();
      if (lock === null) acquire();
      return;
    }
    if (lock === null) {
      cancelRetry();
      cancelIdle();
      return;
    }
    if (idleTimer !== null) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (disposed) return;
      if (hasActivity()) {
        sync();
        return;
      }
      cancelRetry();
      release();
    }, IDLE_GRACE_MS);
    idleTimer.unref?.();
  }

  function addRunningAgent(agent) {
    if (agent === undefined || agent === null) return;
    const status = agent.status;
    if (status !== undefined && status !== 'running') return;
    if (runningAgents.has(agent.id)) return;
    runningAgents.add(agent.id);
    sync();
  }

  function removeRunningAgent(agent) {
    if (agent === undefined || agent === null) return;
    if (!runningAgents.delete(agent.id)) return;
    sync();
  }

  function disposeAgent(agent) {
    if (agent === undefined || agent === null) return;
    let changed = runningAgents.delete(agent.id);
    for (const [jobId, owner] of activeJobs) {
      if (owner === agent.id) {
        activeJobs.delete(jobId);
        changed = true;
      }
    }
    if (changed) sync();
  }

  function isLiveJob(job) {
    return job !== undefined && job !== null && (job.status === 'running' || job.status === 'stopping');
  }

  function addJob(job) {
    if (!isLiveJob(job) || job.id === undefined) return;
    if (activeJobs.has(job.id)) return;
    activeJobs.set(job.id, job.owner);
    sync();
  }

  function removeJob(jobOrId) {
    const id = jobOrId !== null && typeof jobOrId === 'object' ? jobOrId.id : jobOrId;
    if (id === undefined) return;
    if (activeJobs.delete(id)) sync();
  }

  function trackJobs(jobs) {
    if (typeof jobs?.list !== 'function' || typeof jobs?.events?.subscribe !== 'function') return;
    ctx.effect(() => {
      const unsubscribe = jobs.events.subscribe({ owners: 'all' }, (event) => {
        if (event === null || typeof event !== 'object') return;
        if (event.type === 'registered' || event.type === 'stopping' || event.type === 'detached') addJob(event.job);
        else if (event.type === 'settled' || event.type === 'removed') removeJob(event.job);
      });

      // Seed after subscribing so a job changing state during startup cannot
      // slip between the snapshot and the event stream.
      try {
        for (const job of jobs.list()) addJob(job);
      } catch (error) {
        warn(`could not read unowned background jobs: ${String(error)}`);
      }
      let agents = [];
      try {
        agents = ctx.agents.list();
      } catch (error) {
        warn(`could not read live agents for background-job seeding: ${String(error)}`);
      }
      for (const agent of agents) {
        if (agent?.id === undefined) continue;
        try {
          for (const job of jobs.list(agent.id)) addJob(job);
        } catch (error) {
          warn(`could not read background jobs for a live agent: ${String(error)}`);
        }
      }

      return () => {
        try {
          unsubscribe?.();
        } catch {
          // Already removed.
        }
        activeJobs.clear();
        sync();
      };
    }, 'keep-awake.jobs()');
  }

  // Register cleanup first so a failure while seeding still tears down.
  ctx.effect(() => () => {
    disposed = true;
    cancelIdle();
    cancelRetry();
    release();
  }, 'keep-awake.lifecycle()');

  ctx.on('agent/status', ({ agent, status }) => {
    if (status === 'running') addRunningAgent(agent);
    else removeRunningAgent(agent);
  });

  ctx.on('agent/created', ({ agent }) => {
    // Normally a new agent starts idle; cover a restored or waking agent that
    // is already running when this plugin sees it.
    if (agent?.status === 'running') addRunningAgent(agent);
  });

  ctx.on('agent/disposed', ({ agent }) => {
    disposeAgent(agent);
  });

  // Background jobs (for example a long-running dev server started with
  // run_in_background) keep their owner agent idle while the work continues.
  // They therefore count as active work in their own right when the profile
  // provides the optional Host `jobs` service.
  try {
    const jobs = typeof ctx.get === 'function' ? ctx.get('jobs') : undefined;
    if (jobs !== undefined && jobs !== null) trackJobs(jobs);
  } catch (error) {
    warn(`background-job tracking is unavailable: ${String(error)}`);
  }

  // Seed from live agents so enabling the plugin during a running turn, or
  // reloading it via HMR, keeps the current work protected.
  try {
    for (const agent of ctx.agents.list()) {
      if (agent?.status === 'running' && !runningAgents.has(agent.id)) runningAgents.add(agent.id);
    }
  } catch (error) {
    warn(`could not read the live agent list: ${String(error)}`);
  }
  sync();
}
