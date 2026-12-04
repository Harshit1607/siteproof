// Process hygiene for long steps: nothing siteproof starts may outlive it, and nothing may wait forever.
import { spawnSync } from 'node:child_process';
import { constants } from 'node:os';

const cleanups = new Set();
let installed = false;

// Newest first, like unwinding a stack: stop the preview before restoring the checkout it was serving.
function runCleanups() {
  for (const fn of [...cleanups].reverse()) {
    cleanups.delete(fn);
    try { fn(); } catch { /* best effort: we are exiting */ }
  }
}

/**
 * Run fn (synchronously) when this process exits or is interrupted (SIGINT, SIGTERM, SIGHUP: an agent's
 * tool timeout, Ctrl+C, a closed terminal). Returns a function that unregisters it.
 * A SIGKILL runs nothing; whatever must survive that (the preview) also leaves a pid file behind.
 */
export function onExit(fn) {
  if (!installed) {
    installed = true;
    process.on('exit', runCleanups);
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
      try {
        process.on(sig, () => { runCleanups(); process.exit(128 + (constants.signals[sig] ?? 1)); });
      } catch { /* signal not supported on this platform */ }
    }
  }
  cleanups.add(fn);
  return () => cleanups.delete(fn);
}

// Process trees siteproof starts are spawned as their own process group on POSIX (detached) and through
// cmd.exe on Windows, so a tree is addressed by its leader's pid. Only ever the group (POSIX) or a cmd.exe
// tree (Windows): a stale pid from a file may since belong to someone else's process.

/** Is the tree led by pid still running? */
export function alive(pid) {
  if (!pid) return false;
  if (process.platform === 'win32') {
    const r = spawnSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8' });
    return new RegExp(`^"cmd\\.exe","${pid}"`, 'im').test(r.stdout ?? '');
  }
  try { process.kill(-pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

/** Signal the tree led by pid (POSIX: its process group; Windows: taskkill /T /F, which ignores signal). */
export function killTree(pid, signal = 'SIGTERM') {
  if (!pid) return;
  if (process.platform === 'win32') { spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' }); return; }
  try { process.kill(-pid, signal); } catch { /* already gone */ }
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/** SIGTERM the tree, give it graceMs to go, then SIGKILL it. Resolves once it's gone (or we gave up). */
export async function stopTree(pid, { graceMs = 5000 } = {}) {
  if (!alive(pid)) return;
  killTree(pid, 'SIGTERM');
  for (const end = Date.now() + graceMs; Date.now() < end && alive(pid);) await sleep(100);
  if (!alive(pid)) return;
  killTree(pid, 'SIGKILL');
  for (const end = Date.now() + 2000; Date.now() < end && alive(pid);) await sleep(50);
}

/** Reject with `message` when `promise` takes longer than ms. The timer never keeps the process alive. */
export function withTimeout(promise, ms, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message ?? `timed out after ${Math.round(ms / 1000)}s`)), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
