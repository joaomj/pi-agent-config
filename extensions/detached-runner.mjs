// Runs one promoted command for detached-promotion.ts and keeps its status
// file current. The extension spawns this script detached (its own process
// group) with stdout and stderr on the job's log file, so the command, this
// runner, and everything the command starts share one group the extension
// can signal as a whole.
//
//   node detached-runner.mjs <jobDir> <deadlineSeconds> <shell> [shellArgs...] -- <command>
//
// Writes <jobDir>/status.json atomically (temp file, then rename): the
// extension writes a "starting" entry before spawning, this script fills in
// the pids, and the terminal state when the command ends. The hard deadline
// is enforced here, so a job ends even if no Pi session ever runs again.
// Terminal states: "done" (exit 0), "failed" (non-zero, deadline, or error),
// "killed" (stopped by a signal to the group).

import { spawn } from "node:child_process";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [jobDir, deadlineRaw, ...rest] = process.argv.slice(2);
const sep = rest.indexOf("--");
const shellParts = rest.slice(0, sep);
const [shell, ...shellArgs] = shellParts;
const command = rest[sep + 1];
const deadlineSeconds = Number(deadlineRaw);

const statusPath = join(jobDir, "status.json");
let status = {};
try {
  status = JSON.parse(readFileSync(statusPath, "utf8"));
} catch {}

function writeStatus(patch) {
  status = { ...status, ...patch };
  const tmp = `${statusPath}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(status));
  renameSync(tmp, statusPath);
}

/** Linux process start time (field 22 of /proc/<pid>/stat), or undefined off Linux. */
function procStart(pid) {
  try {
    const text = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = text.slice(text.lastIndexOf(")") + 2).split(" ");
    return fields[19];
  } catch {
    return undefined;
  }
}

writeStatus({
  state: "running",
  pid: process.pid,
  pgid: process.pid,
  pidStartTime: procStart(process.pid),
});

let reason = null;
let child;
let killTimer;

function signalGroup(sig) {
  try {
    process.kill(-process.pid, sig);
  } catch {
    try {
      child?.kill(sig);
    } catch {}
  }
}

function stop(why) {
  if (reason === null) reason = why;
  signalGroup("SIGTERM");
  clearTimeout(killTimer);
  killTimer = setTimeout(() => signalGroup("SIGKILL"), 5000);
}

const deadlineTimer = setTimeout(() => stop("deadline"), deadlineSeconds * 1000);
for (const name of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(name, () => stop("killed"));

child = spawn(shell, [...shellArgs, command], { stdio: "inherit" });
writeStatus({ childPid: child.pid, childStartTime: child.pid === undefined ? undefined : procStart(child.pid) });

child.on("error", (error) => {
  clearTimeout(deadlineTimer);
  clearTimeout(killTimer);
  writeStatus({
    state: "failed",
    reason: `spawn failed: ${error.message}`,
    exitCode: null,
    endedAt: Date.now(),
  });
  process.exit(127);
});

child.on("exit", (code, sig) => {
  clearTimeout(deadlineTimer);
  clearTimeout(killTimer);
  const state =
    reason === "killed" ? "killed" : code === 0 && reason === null ? "done" : "failed";
  writeStatus({
    state,
    reason: state === "failed" && reason === "deadline" ? "deadline" : (status.reason ?? null),
    exitCode: code,
    signal: sig,
    endedAt: Date.now(),
  });
  process.exit(code ?? 1);
});
