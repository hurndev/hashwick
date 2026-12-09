#!/usr/bin/env node
// Free the local dev ports (BCH/Kaspa indexers, Vite webs, wallet bridge).
//
// `ss -tlnp` (iproute2) is used instead of lsof/fuser because it is always present on the target
// Linux hosts. A process suspended with Ctrl+Z (ps state `T`) keeps its listening socket and will
// not act on SIGTERM until it is continued, so every PID gets SIGCONT before SIGTERM. Anything
// still alive after a short grace period is SIGKILLed. Only PIDs reported by `ss` for exactly the
// ports below are ever signalled.

import { execFileSync } from 'node:child_process';

const DEV_PORTS = new Map([
  [4787, 'bch indexer'],
  [4797, 'kaspa indexer'],
  [5173, 'bch web'],
  [5174, 'kaspa web'],
  [4789, 'wallet bridge'],
]);

const GRACE_MS = 1_500;
const KILL_WAIT_MS = 1_000;
const dryRun = process.argv.includes('--dry-run');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function listenTable() {
  let output;
  try {
    output = execFileSync('ss', ['-tlnpH'], { encoding: 'utf8' });
  } catch (err) {
    throw new Error(`failed to run \`ss -tlnpH\`: ${err.message}`);
  }

  // port -> { pids: Set<number> } for exactly the dev ports.
  const byPort = new Map();
  for (const line of output.split('\n')) {
    if (!line.trim()) continue;
    // Columns: State Recv-Q Send-Q Local:Port Peer:Port Process...
    const fields = line.trim().split(/\s+/);
    const local = fields[3];
    if (!local) continue;
    const portMatch = local.match(/:(\d+)$/);
    if (!portMatch) continue;
    const port = Number(portMatch[1]);
    if (!DEV_PORTS.has(port)) continue;

    const entry = byPort.get(port) ?? { pids: new Set() };
    for (const match of line.matchAll(/pid=(\d+)/g)) {
      const pid = Number(match[1]);
      // Never signal ourselves, PID 1, or malformed values.
      if (Number.isInteger(pid) && pid > 1 && pid !== process.pid) entry.pids.add(pid);
    }
    byPort.set(port, entry);
  }
  return byPort;
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means it exists but is not ours; treat it as alive so we report the failure.
    return err.code === 'EPERM';
  }
}

function sendSignal(pid, signal) {
  try {
    process.kill(pid, signal);
    return true;
  } catch (err) {
    if (err.code === 'ESRCH') return false;
    throw err;
  }
}

async function waitForExit(pids, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!pids.some(isAlive)) return true;
    await sleep(50);
  }
  return !pids.some(isAlive);
}

const pidLabel = (pids) => pids.map((pid) => `pid ${pid}`).join(', ');

async function main() {
  const found = listenTable();
  const ports = [];
  let failed = false;

  for (const [port, label] of DEV_PORTS) {
    const entry = found.get(port);
    if (!entry) {
      ports.push({ port, label, pids: null });
      continue;
    }
    if (entry.pids.size === 0) {
      console.error(
        `[dev-stop] ${label} is listening on port ${port} but no owning PID could be read; refusing to guess (try sudo).`,
      );
      failed = true;
      ports.push({ port, label, pids: null });
      continue;
    }
    ports.push({ port, label, pids: [...entry.pids].sort((a, b) => a - b) });
  }
  const targets = ports.filter((entry) => entry.pids !== null);

  if (dryRun) {
    for (const { port, label, pids } of ports) {
      if (pids === null) {
        console.log(`nothing listening on ${port}`);
      } else {
        console.log(`${label} (${pidLabel(pids)}, port ${port}): would terminate`);
      }
    }
    console.log('[dev-stop] dry run: no processes were signalled.');
    if (failed) process.exitCode = 1;
    return;
  }

  const signalled = new Set();
  for (const { port, label, pids } of targets) {
    for (const pid of pids) {
      try {
        // Wake suspended processes first so they can handle SIGTERM instead of holding the port.
        sendSignal(pid, 'SIGCONT');
        sendSignal(pid, 'SIGTERM');
        signalled.add(pid);
      } catch (err) {
        console.error(
          `[dev-stop] failed to signal pid ${pid} (${label}, port ${port}): ${err.message}`,
        );
        failed = true;
      }
    }
  }

  if (signalled.size > 0) {
    await sleep(GRACE_MS);
    const survivors = [...signalled].filter(isAlive);
    for (const pid of survivors) {
      try {
        sendSignal(pid, 'SIGKILL');
      } catch (err) {
        console.error(`[dev-stop] failed to kill pid ${pid}: ${err.message}`);
        failed = true;
      }
    }
    if (survivors.length > 0) {
      await waitForExit(survivors, KILL_WAIT_MS);
    }
  }

  for (const { port, label, pids } of ports) {
    if (pids === null) {
      console.log(`nothing listening on ${port}`);
      continue;
    }
    const alive = pids.filter(isAlive);
    if (alive.length === 0) {
      console.log(`${label} (${pidLabel(pids)}, port ${port}): terminated`);
    } else {
      console.log(
        `${label} (${pidLabel(pids)}, port ${port}): FAILED — still alive: ${pidLabel(alive)}`,
      );
      failed = true;
    }
  }

  // Final sweep: a port can be rebound by a process we did not see in the first snapshot.
  const remaining = listenTable();
  for (const port of DEV_PORTS.keys()) {
    if (remaining.has(port)) {
      console.error(`[dev-stop] port ${port} is still listening after cleanup.`);
      failed = true;
    }
  }

  if (failed) {
    console.error('[dev-stop] Some dev ports could not be freed.');
    process.exitCode = 1;
    return;
  }
  console.log('All dev ports free.');
}

main().catch((err) => {
  console.error(`[dev-stop] ${err.message}`);
  process.exitCode = 1;
});
