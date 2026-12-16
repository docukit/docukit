// The machine around a measurement (README rule 10): one machine-wide lock for every timing and memory run, the
// machine's state (load average, thermal state) saved with every run, and the fixed rule that may replace a whole
// paired block.
//
// Lock: a directory made with mkdir (atomic: only one process can make it) at FAIR_LOCK_DIR (default
// /tmp/docukit-kevin-fair.lock, the same for every worktree and session of this machine) with owner.json = pid,
// session label (FAIR_SESSION, default the work folder and the command), start time, command and a token. A command
// that holds it passes the token to its children (FAIR_LOCK_TOKEN), so run.ts started by quick-compare.ts or all.ts does
// not wait for its own parent. A waiting process says at once who holds the lock and waits; a lock whose owner process
// is gone is removed safely (moved aside first, so two waiters cannot both remove a fresh lock).
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { availableParallelism, loadavg } from "node:os";
import { basename } from "node:path";

import * as v from "valibot";

const LOCK_DIR = process.env.FAIR_LOCK_DIR ?? "/tmp/docukit-kevin-fair.lock";
const Owner = v.object({
  pid: v.number(),
  session: v.string(),
  started: v.string(),
  command: v.string(),
  token: v.string(),
});
type Owner = v.InferOutput<typeof Owner>;

const sleep = (ms: number) =>
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const log = (...a: unknown[]) => console.log(new Date().toISOString(), ...a);
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e instanceof Error && "code" in e && e.code === "EPERM";
  }
};
const ownerAt = (dir: string): Owner | undefined => {
  try {
    const json: unknown = JSON.parse(readFileSync(`${dir}/owner.json`, "utf8"));
    return v.parse(Owner, json);
  } catch {
    return undefined;
  }
};
/** The current owner of the lock, if any. */
const lockOwner = () => ownerAt(LOCK_DIR);

/** Removes a lock whose owner is `dead`, without ever removing a lock another process just took. */
function removeStale(dead: Owner | undefined) {
  const aside = `${LOCK_DIR}.stale-${process.pid}-${Date.now()}`;
  try {
    renameSync(LOCK_DIR, aside);
  } catch {
    return; // someone else moved or released it first
  }
  const moved = ownerAt(aside);
  if (dead === undefined ? moved === undefined : moved?.token === dead.token)
    rmSync(aside, { recursive: true, force: true });
  else
    try {
      renameSync(aside, LOCK_DIR); // a live lock: put it back
    } catch {
      log(`WARNING: moved a live benchmark lock aside by mistake: ${aside}`);
    }
}

/**
 * Takes the machine-wide lock for this process and its children, waiting while another live process holds it.
 * Returns the release function (also called on exit). Re-entrant for children of the owner.
 */
export function acquireLock(label: string) {
  const inherited = process.env.FAIR_LOCK_TOKEN;
  if (inherited && lockOwner()?.token === inherited) return () => undefined;
  const owner: Owner = {
    pid: process.pid,
    session:
      process.env.FAIR_SESSION ?? `${basename(process.cwd())} · ${label}`,
    started: new Date().toISOString(),
    command: process.argv.slice(1).join(" "),
    token: randomUUID(),
  };
  let told = "";
  for (;;) {
    try {
      mkdirSync(LOCK_DIR);
      writeFileSync(`${LOCK_DIR}/owner.json`, JSON.stringify(owner, null, 1));
      break;
    } catch (e) {
      if (!(e instanceof Error && "code" in e && e.code === "EEXIST")) throw e;
    }
    const o = lockOwner();
    if (!o) {
      // Made but not written yet, or its owner died in between: wait a little, then treat it as stale.
      let age = 0;
      try {
        age = Date.now() - statSync(LOCK_DIR).mtimeMs;
      } catch {
        continue;
      }
      if (age > 30_000) removeStale(undefined);
      else sleep(500);
      continue;
    }
    if (!alive(o.pid)) {
      log(
        `benchmark lock: its owner (pid ${o.pid}, ${o.session}) is gone; removing it`,
      );
      removeStale(o);
      continue;
    }
    if (told !== o.token) {
      told = o.token;
      log(
        `WAITING for the benchmark lock: pid ${o.pid} (${o.session}) holds it since ${o.started}: ${o.command}`,
      );
    }
    sleep(5_000);
  }
  if (told) log("benchmark lock taken after waiting");
  process.env.FAIR_LOCK_TOKEN = owner.token;
  const release = () => {
    if (lockOwner()?.token === owner.token)
      rmSync(LOCK_DIR, { recursive: true, force: true });
  };
  process.on("exit", release);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
    process.on(signal, () => {
      release();
      process.exit(130);
    });
  return release;
}

/** The thermal state (macOS `pmset -g therm`): "clean" or the warning lines. Diagnostics only. */
function thermal() {
  if (process.platform !== "darwin") return "unknown";
  try {
    const out = execFileSync("pmset", ["-g", "therm"], { encoding: "utf8" });
    const lines = out
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !/^Note: No .* recorded$/.test(l));
    return lines.length ? lines.join(" | ") : "clean";
  } catch {
    return "unknown";
  }
}

/** Load average and thermal state now. */
export const machineState = () => {
  const [load1, load5] = loadavg();
  return { load1: load1!, load5: load5!, thermal: thermal() };
};

/**
 * Block replacement (README rule 10). A paired block (rounds 2k and 2k+1, every subject in both orders) is replaced as
 * a whole, never one side, when this rule says so. The rule is fixed before the run and never looks at the measured
 * values: a process of the block failed, or the 1-minute load average when one of its processes started was above
 * REPLACE_LOAD (default: the number of logical CPUs, where the measured thread may have to wait for a core).
 * Candidate values, to calibrate in the validation (README rule 17).
 */
export const REPLACE_LOAD = Number(
  process.env.REPLACE_LOAD ?? availableParallelism(),
);
/** At most this share of the planned blocks may be replaced; then the run stops and decides nothing. */
export const REPLACE_CAP = Number(process.env.REPLACE_CAP ?? 0.25);
export function blockInvalid(
  entries: { load1min: number; status: string }[],
): string | undefined {
  const failed = entries.find((e) => e.status === "error");
  if (failed) return "a process failed";
  const busy = entries.find((e) => e.load1min > REPLACE_LOAD);
  if (busy)
    return `load ${busy.load1min.toFixed(1)} > ${REPLACE_LOAD} at a process start`;
  return undefined;
}
