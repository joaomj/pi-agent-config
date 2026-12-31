/**
 * Detached jobs for long-running bash commands. This extension owns the
 * `bash` tool; pi-bg-bash is no longer used.
 *
 * A foreground bash call runs from the start under `detached-runner.mjs`:
 * detached in its own process group, output in the job's log file, and a
 * status file the runner keeps current. Signals, timeouts, and streamed
 * output behave as in Pi's own bash tool. What happens at the foreground
 * limit is the point: the same live process becomes a detached job instead
 * of a session-bound task. Nothing restarts and nothing is copied; the
 * foreground call simply stops waiting.
 *
 * Every long-running shape becomes the same kind of job:
 *
 * - a foreground command still running at the limit (20 s by default) is
 *   promoted;
 * - `background: true` starts a job at once; an explicit `timeout` shorter
 *   than the hard cap is its deadline;
 * - `waitFor: "<text>"` returns early when the text appears in the output
 *   and the command keeps running as a job.
 *
 * A detached job:
 * - survives this Pi session, including a crash: no process watches Pi to
 *   kill it, and the runner enforces a fixed hard deadline (30 min by
 *   default; `PI_DETACHED_DEADLINE_SECONDS` overrides it, for tests). A
 *   server that must outlive that cap is started outside this extension,
 *   for example under tmux at the operator's explicit request;
 * - writes its log and status under `$XDG_STATE_HOME/pi-detached/<id>/`
 *   (default `~/.local/state/pi-detached/`), never in the project or `/tmp`;
 * - reports its end to the session that started it, with a backoff poll
 *   of the status file (2 s, 5 s, 15 s, then 60 s); the message carries
 *   the log tail and exit code. Each job records its starting session
 *   (id and, for a persisted session, its session file — an explicit
 *   `--session-id` alone is only unique within one project): reopening
 *   that same session re-adopts its still-running jobs and
 *   says so at start, while a different session never inherits a job,
 *   even one started with the same explicit `--session-id` elsewhere —
 *   no notice, no completion message. Another session's jobs stay
 *   reachable only on request (`/jobs`, `job_tasks`, `job_output`);
 *   jobs from before this record existed are treated the same way;
 * - is collected at session start and on every promotion: finished jobs
 *   are pruned after 24 h, and a job whose runner vanished with its whole
 *   group is marked failed. The runner's deadline is the only deadline
 *   enforcement; there is no periodic sweep.
 *
 * Tools: `job_output`, `job_tasks`, `job_kill`, plus `/jobs` and
 * `ctrl+shift+b` to promote a running foreground command. Permission checks
 * happen before any of this, on the original command, as before. Codemode
 * keeps foreground-limit's session-bound treatment. A job that sets its own
 * session (`setsid`) escapes the group kill at its deadline; the status
 * file names its main pid so the escape is at least visible.
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type BashOperations,
  createBashToolDefinition,
  type ExtensionAPI,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
// Read through a namespace so a Pi without these exports falls back in
// resolveShell instead of failing to load.
import * as piNamespace from "@earendil-works/pi-coding-agent";
import { type TObject, Type } from "typebox";

const MESSAGE_TYPE = "detached-job";
const DEFAULT_LIMIT_MS = 20_000;
const LIMIT_VARIABLE = "PI_BG_BASH_PROMOTE_MS";
const DEADLINE_VARIABLE = "PI_DETACHED_DEADLINE_SECONDS";
const DEFAULT_DEADLINE_SECONDS = 1800; // fixed 30-minute hard cap
const RETENTION_MS = 24 * 60 * 60 * 1000;
const BACKOFF_MS = [2000, 5000, 15000, 60000];
const COMPLETION_TEXT =
  "Its completion is reported automatically to this session and starts your next turn: if nothing else is left to do, " +
  "end your turn now instead of sleeping or polling.";
const RUNNER = join(dirname(fileURLToPath(import.meta.url)), "detached-runner.mjs");

// What the agent reads of a command's output: no ANSI escape codes and no
// control characters but newline and tab, mirroring the pipeline Pi applies
// to the user's `!` commands. Pi does not export these helpers.
const ST = "(?:\\u0007|\\u001B\\u005C|\\u009C)";
const OSC = `(?:\\u001B\\][\\s\\S]*?${ST})`;
const CSI = "[\\u001B\\u009B][[\\]()#;?]*(?:\\d{1,4}(?:[;:]\\d{0,4})*)?[\\dA-PR-TZcf-nq-uy=><~]";
const ANSI = new RegExp(`${OSC}|${CSI}`, "g");

function sanitize(text: string): string {
  const stripped =
    text.includes("\u001B") || text.includes("\u009B") ? text.replace(ANSI, "") : text;
  return stripped.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFF9-\uFFFB]/g, "").replace(/\r/g, "");
}

type JobStatus = {
  state: string;
  id?: string;
  /** Session that started the job; absent on jobs from before this was recorded. */
  sessionId?: string;
  /** Canonical path of the starting session's file; absent for in-memory sessions and older jobs. */
  sessionFile?: string;
  command?: string;
  cwd?: string;
  startedAt?: number;
  deadlineAt?: number;
  endedAt?: number;
  exitCode?: number | null;
  signal?: string | null;
  reason?: string | null;
  pid?: number | null;
  pgid?: number | null;
  childPid?: number | null;
};

/** `$XDG_STATE_HOME/pi-detached`, by default `~/.local/state/pi-detached`. */
function stateRoot(): string {
  return join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "pi-detached");
}

/** The foreground limit in milliseconds, read per call. */
function limitMs(): number {
  const set = Number(process.env[LIMIT_VARIABLE]);
  return Number.isFinite(set) && set > 0 ? set : DEFAULT_LIMIT_MS;
}

/** The hard deadline in seconds; fixed at 30 min unless the test override is set. */
function deadlineSeconds(): number {
  const set = Number(process.env[DEADLINE_VARIABLE]);
  return Number.isFinite(set) && set > 0 ? set : DEFAULT_DEADLINE_SECONDS;
}

/** `12.3s`, or `2m 5s` from a minute on. */
function formatRuntime(ms: number): string {
  const seconds = Math.max(0, ms / 1000);
  return seconds < 60 ? `${seconds.toFixed(1)}s` : `${Math.floor(seconds / 60)}m ${Math.floor(seconds % 60)}s`;
}

function jobId(cwd: string, command: string): string {
  // Unique per submission: the same command always runs again as a new job.
  return createHash("sha256")
    .update(`${cwd}\0${command}\0${Date.now()}\0${Math.random()}`)
    .digest("hex")
    .slice(0, 24);
}

function readStatus(dir: string): JobStatus | undefined {
  try {
    return JSON.parse(readFileSync(join(dir, "status.json"), "utf8")) as JobStatus;
  } catch {
    return undefined;
  }
}

function writeStatus(dir: string, status: JobStatus): void {
  const tmp = join(dir, `status.json.${process.pid}.tmp`);
  writeFileSync(tmp, JSON.stringify(status));
  renameSync(tmp, join(dir, "status.json"));
}

type JobEntry = { id: string; dir: string; status: JobStatus | undefined };

function listJobs(): JobEntry[] {
  const root = stateRoot();
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return [];
  }
  const entries: JobEntry[] = [];
  for (const id of names) {
    const dir = join(root, id);
    try {
      if (!statSync(dir).isDirectory()) continue;
    } catch {
      continue;
    }
    entries.push({ id, dir, status: readStatus(dir) });
  }
  entries.sort((a, b) => (a.status?.startedAt ?? 0) - (b.status?.startedAt ?? 0));
  return entries;
}

const isTerminal = (status: JobStatus) => status.state !== "running";

function jobLines(entries: JobEntry[]): string[] {
  return entries.map((entry) => {
    const status = entry.status;
    if (status === undefined) return `${entry.id} state=unknown (no status file)`;
    const ran =
      status.startedAt !== undefined ? formatRuntime((status.endedAt ?? Date.now()) - status.startedAt) : "?";
    const code =
      status.exitCode !== undefined && status.exitCode !== null
        ? ` exit=${status.exitCode}`
        : status.reason
          ? ` reason=${status.reason}`
          : "";
    return `${entry.id} ${status.state} after ${ran}${code}  ${status.command ?? ""}`;
  });
}

function resolveJob(id: string): JobEntry {
  const matches = listJobs().filter((entry) => entry.id.startsWith(id));
  if (matches.length === 1) return matches[0];
  const known = listJobs().map((entry) => entry.id).join(", ") || "none";
  throw new Error(
    matches.length === 0
      ? `Unknown detached job ${id}. Known jobs: ${known}. job_tasks lists them.`
      : `Detached job id ${id} is ambiguous: ${matches.map((m) => m.id).join(", ")}.`,
  );
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function signalGroup(pgid: number, sig: string): void {
  try {
    process.kill(-pgid, sig);
  } catch {
    try {
      process.kill(pgid, sig);
    } catch {}
  }
}

async function waitGroupGone(pgid: number, timeoutMs: number): Promise<boolean> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (!alive(-pgid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return !alive(-pgid);
}

async function killJobGroup(status: JobStatus): Promise<boolean> {
  const pgid = status.pgid ?? status.pid;
  if (pgid === undefined || pgid === null) return false;
  signalGroup(pgid, "SIGTERM");
  if (!(await waitGroupGone(pgid, 1000))) {
    signalGroup(pgid, "SIGKILL");
    await waitGroupGone(pgid, 500);
  }
  return true;
}

/** The shell and environment Pi's own `bash` uses. */
function resolveShell(): { shell: string; args: string[]; env: NodeJS.ProcessEnv } {
  let shell = "sh";
  let args = ["-c"];
  let env: NodeJS.ProcessEnv | undefined;
  try {
    const api = piNamespace as unknown as Record<string, any>;
    const config = api.getShellConfig?.() as { shell: string; args: string[] } | undefined;
    if (config !== undefined) ({ shell, args } = config);
    env = api.getShellEnv?.() as NodeJS.ProcessEnv | undefined;
  } catch {}
  if (env === undefined) {
    env = { ...process.env };
    try {
      const bin = join((piNamespace as unknown as Record<string, any>).getAgentDir?.() as string, "bin");
      const key = Object.keys(env).find((k) => k.toLowerCase() === "path") ?? "PATH";
      const current = env[key] ?? "";
      if (!current.split(":").includes(bin)) env[key] = [bin, current].filter(Boolean).join(":");
    } catch {}
  }
  return { shell, args, env };
}

/** The last bytes of a job's log, decoded leniently. */
function logTail(logPath: string, bytes = 8192): string {
  try {
    const size = statSync(logPath).size;
    const fd = openSync(logPath, "r");
    try {
      const len = Math.min(bytes, size);
      const buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, size - len);
      return buf.toString("utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return "";
  }
}

type Spawned = {
  id: string;
  dir: string;
  logPath: string;
  pid: number;
  startedAt: number;
  deadlineAt: number;
};

/**
 * Whether this session is a `pi-lean-sub` child: its transcript lives under
 * `<cwd>/.pi/subagents/sessions/`. Children have no `job_output` in their
 * allowlist and nobody left to report a completion to — a promoted job
 * there only outlives its worker. Promotion is disabled in children
 * (foreground calls are bounded at the limit instead), and see the
 * try/catch in `watchJob`: a disposed child's runner is invalidated
 * without `session_shutdown`, so a surviving timer must never throw.
 */
function isChildSession(ctx: any): boolean {
  try {
    const file = ctx?.sessionManager?.getSessionFile?.() as string | undefined;
    if (!file) return false;
    const parts = file.split(/[\\/]/);
    const i = parts.lastIndexOf(".pi");
    return i >= 0 && parts[i + 1] === "subagents" && parts[i + 2] === "sessions";
  } catch {
    return false;
  }
}

/** Identity of the session behind `ctx`: its id and, when persisted, its canonical session-file path. */
type SessionOwner = { sessionId?: string; sessionFile?: string };

function sessionOwnerOf(ctx: any): SessionOwner {
  const owner: SessionOwner = {};
  try {
    owner.sessionId = ctx?.sessionManager?.getSessionId?.() || undefined;
  } catch {}
  try {
    const file = ctx?.sessionManager?.getSessionFile?.() || undefined;
    if (file) {
      try {
        owner.sessionFile = realpathSync(file);
      } catch {
        owner.sessionFile = resolve(file);
      }
    }
  } catch {}
  return owner;
}

/**
 * Whether a job status belongs to `owner`. A session id alone is not
 * unique — Pi scopes an explicit `--session-id` to one project's session
 * directory, so two projects can hold different session files under the
 * same id. Persisted ownership therefore requires both the file and the
 * id to match; the id-only fallback applies only when the current session
 * has no file (in-memory) and the job recorded none either.
 */
function isOwnedBy(status: JobStatus | undefined, owner: SessionOwner): boolean {
  if (!status || !owner.sessionId || status.sessionId !== owner.sessionId) return false;
  if (owner.sessionFile) return status.sessionFile === owner.sessionFile;
  return status.sessionFile === undefined;
}

export default function (pi: ExtensionAPI) {
  /** Per-session read offsets for `job_output`, by job id. */
  const offsets = new Map<string, number>();
  /** Status watchers by job id; a job killed here reports no completion message. */
  const watched = new Map<string, { timer?: ReturnType<typeof setTimeout>; suppress: boolean }>();
  /** Foreground calls in flight, for the promote shortcut. */
  const foreground = new Set<{ promote(): void }>();

  function reportJob(entry: JobEntry): void {
    const status = entry.status as JobStatus;
    const ran = formatRuntime((status.endedAt ?? Date.now()) - (status.startedAt ?? status.endedAt ?? Date.now()));
    const verb = status.state === "done" ? "finished" : status.state === "killed" ? "was killed" : "failed";
    const code =
      status.exitCode === null || status.exitCode === undefined ? "no exit code" : `exit code ${status.exitCode}`;
    const reason = status.reason ? ` (${status.reason})` : "";
    const tail = logTail(join(entry.dir, "log"));
    pi.sendMessage(
      {
        customType: MESSAGE_TYPE,
        content: [
          {
            type: "text",
            text:
              `Detached job ${entry.id} ${verb} after ${ran}: ${code}${reason}.\n\n` +
              `Output (tail):\n${tail || "(no output)"}\n\nLog: ${join(entry.dir, "log")}`,
          },
        ],
        display: true,
        details: { id: entry.id, state: status.state, exitCode: status.exitCode ?? null },
      },
      { deliverAs: "steer", triggerTurn: true },
    );
  }

  /** Poll a job's status file with backoff until it ends, then report once. */
  function watchJob(id: string): void {
    if (watched.has(id)) return;
    const watch = { suppress: false } as { timer?: ReturnType<typeof setTimeout>; suppress: boolean };
    watched.set(id, watch);
    let step = 0;
    const poll = () => {
      const entry = listJobs().find((e) => e.id === id);
      if (entry === undefined) {
        watched.delete(id);
        return;
      }
      if (entry.status !== undefined && isTerminal(entry.status)) {
        watched.delete(id);
        // pi.sendMessage throws once this session's runner is invalidated
        // (a lean-sub child disposed without session_shutdown). A bare
        // timer callback must never take the parent process down with it.
        try {
          if (!watch.suppress) reportJob(entry);
        } catch {}
        return;
      }
      watch.timer = setTimeout(poll, BACKOFF_MS[Math.min(step++, BACKOFF_MS.length - 1)]);
      watch.timer.unref?.();
    };
    watch.timer = setTimeout(poll, BACKOFF_MS[0]);
    watch.timer.unref?.();
  }

  /**
   * Collect finished jobs older than the retention window and return the
   * still-running jobs found. Runs at session start and on promotion
   * only; the runner enforces deadlines. Callers adopt (watch) only
   * their own session's jobs.
   */
  function collect(): JobEntry[] {
    const running: JobEntry[] = [];
    const now = Date.now();
    for (const entry of listJobs()) {
      const status = entry.status;
      if (status === undefined) {
        // Crashed between creating the job directory and its first status.
        try {
          if (now - statSync(entry.dir).mtimeMs > 60_000) rmSync(entry.dir, { recursive: true, force: true });
        } catch {}
        continue;
      }
      if (isTerminal(status)) {
        if (status.endedAt !== undefined && now - status.endedAt > RETENTION_MS) {
          rmSync(entry.dir, { recursive: true, force: true });
        }
        continue;
      }
      const pgid = status.pgid ?? status.pid;
      const runnerGone =
        status.pid && !alive(status.pid) && (pgid === undefined || pgid === null || !alive(-pgid));
      // A pid still null past the startup grace means the runner died
      // before it could record itself; retire it the same way.
      const neverStarted =
        !status.pid && status.startedAt !== undefined && now - status.startedAt > 60_000;
      if (runnerGone || neverStarted) {
        // Re-read before writing: the job may have finished since listJobs().
        const fresh = readStatus(entry.dir);
        if (fresh !== undefined && !isTerminal(fresh))
          writeStatus(entry.dir, { ...fresh, state: "failed", reason: "runner lost", exitCode: null, endedAt: now });
        continue;
      }
      running.push(entry);
    }
    return running;
  }

  pi.on("session_start", (_event, ctx) => {
    // Only this session's own jobs are adopted and reported here. A job
    // from any other session (or predating the session record) stays
    // silent in this session; it remains reachable via /jobs and the
    // job_* tools when asked for by id.
    const owner = sessionOwnerOf(ctx);
    const all = collect();
    const running = all.filter((entry) => isOwnedBy(entry.status, owner));
    for (const entry of running) watchJob(entry.id);
    if (running.length > 0) {
      ctx.ui.notify(
        `detached-promotion: ${running.length} detached job(s) from this session are still running ` +
          `(${running.map((e) => e.id).join(", ")}). Their completion will be reported here; ` +
          "job_tasks lists them, job_kill stops one.",
        "info",
      );
    }
  });

  pi.on("session_shutdown", () => {
    // Detached jobs keep running; only this session's watchers stop.
    for (const watch of watched.values()) if (watch.timer !== undefined) clearTimeout(watch.timer);
    watched.clear();
  });

  /**
   * Start `command` under the runner as a new job. The pending status is
   * written before the spawn, so a crash in between leaves a recognizable
   * entry the next collect() can retire.
   */
  async function spawnJob(
    command: string,
    cwd: string,
    env: NodeJS.ProcessEnv | undefined,
    deadlineSec: number,
    owner: SessionOwner,
  ): Promise<Spawned> {
    const startedAt = Date.now();
    mkdirSync(stateRoot(), { recursive: true, mode: 0o700 });
    let id = jobId(cwd, command);
    let dir = join(stateRoot(), id);
    for (;;) {
      try {
        mkdirSync(dir, { mode: 0o700 });
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        id = jobId(cwd, command);
        dir = join(stateRoot(), id);
      }
    }
    const deadlineAt = startedAt + deadlineSec * 1000;
    writeStatus(dir, {
      state: "running",
      id,
      sessionId: owner.sessionId,
      sessionFile: owner.sessionFile,
      command,
      cwd,
      startedAt,
      deadlineAt,
      pid: null,
      pgid: null,
      exitCode: null,
    });
    const logPath = join(dir, "log");
    let logFd: number;
    try {
      logFd = openSync(logPath, "wx", 0o600);
    } catch (error) {
      rmSync(dir, { recursive: true, force: true });
      throw error;
    }
    const shell = resolveShell();
    let child;
    try {
      child = spawn(process.execPath, [RUNNER, dir, String(deadlineSec), shell.shell, ...shell.args, "--", command], {
        cwd,
        env: env ?? shell.env,
        detached: true,
        stdio: ["ignore", logFd, logFd],
      });
    } catch (error) {
      closeSync(logFd);
      rmSync(dir, { recursive: true, force: true });
      throw error;
    }
    closeSync(logFd);
    try {
      await new Promise<void>((resolvePromise, rejectPromise) => {
        child.once("spawn", resolvePromise);
        child.once("error", rejectPromise);
      });
    } catch (error) {
      rmSync(dir, { recursive: true, force: true });
      throw error;
    }
    child.on("error", () => {});
    child.unref();
    // Record the pid ourselves: job_kill may run before the runner starts
    // up and writes it, and must not see pid: null.
    try {
      const pending = readStatus(dir);
      if (pending !== undefined)
        writeStatus(dir, { ...pending, pid: child.pid as number, pgid: child.pid as number });
    } catch {}
    return { id, dir, logPath, pid: child.pid as number, startedAt, deadlineAt };
  }

  /** What one foreground call leaves behind when it promotes to a job. */
  type Run = {
    job?: Spawned;
    owner?: SessionOwner;
    deadlineSec?: number;
    waitFor?: string;
    matched?: boolean;
    by?: "timer" | "shortcut" | "waitFor";
    /** Child session: never promote; a foreground call still running at the limit is killed. */
    bounded?: boolean;
  };

  function operations(run: Run) {
    return {
      exec: async (
        command: string,
        cwd: string,
        options: { onData: (data: Buffer) => void; signal?: AbortSignal; timeout?: number; env?: NodeJS.ProcessEnv },
      ) => {
        const { onData, signal, timeout, env } = options;
        if (signal?.aborted) throw new Error("aborted");
        const spawned = await spawnJob(command, cwd, env, run.deadlineSec ?? deadlineSeconds(), run.owner ?? {});
        const { dir, logPath, pid } = spawned;

        let logReadFd = openSync(logPath, "r");
        let position = 0;
        let scanTail = "";
        const pump = () => {
          try {
            const size = statSync(logPath).size;
            if (size > position) {
              const buf = Buffer.alloc(size - position);
              const read = readSync(logReadFd, buf, 0, buf.length, position);
              if (read > 0) {
                const chunk = buf.subarray(0, read);
                onData(chunk);
                position += read;
                if (run.waitFor !== undefined && !run.matched) {
                  const text = scanTail + sanitize(chunk.toString("utf8"));
                  if (text.includes(run.waitFor)) run.matched = true;
                  else scanTail = run.waitFor.length > 1 ? text.slice(-(run.waitFor.length - 1)) : "";
                }
              }
            }
          } catch {}
        };

        return await new Promise<{ exitCode: number | null }>((resolvePromise, rejectPromise) => {
          let done = false;
          let killing = false;
          let terminalStatus: JobStatus | undefined;
          let promoting = false;
          let lateTimer: ReturnType<typeof setTimeout> | undefined;
          let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
          let promoteTimer: ReturnType<typeof setTimeout> | undefined;
          const poll = setInterval(check, 50);
          const handle = { promote: () => promote("shortcut") };
          const finish = (settle: () => void) => {
            if (done) return;
            done = true;
            clearInterval(poll);
            clearTimeout(timeoutTimer);
            clearTimeout(promoteTimer);
            clearTimeout(lateTimer);
            foreground.delete(handle);
            signal?.removeEventListener("abort", onAbort);
            try {
              closeSync(logReadFd);
            } catch {}
            settle();
          };
          const killAndClean = async (error: Error) => {
            // Stop promotion and polling first: the awaits below must not let
            // promote() resolve this call as a live job while it is dying.
            if (killing) return;
            killing = true;
            clearTimeout(promoteTimer);
            clearTimeout(timeoutTimer);
            clearInterval(poll);
            signalGroup(pid, "SIGTERM");
            if (!(await waitGroupGone(pid, 1000))) {
              signalGroup(pid, "SIGKILL");
              await waitGroupGone(pid, 500);
            }
            pump();
            rmSync(dir, { recursive: true, force: true });
            finish(() => rejectPromise(error));
          };
          function onAbort() {
            void killAndClean(new Error("aborted"));
          }
          function check() {
            if (done || killing) return;
            pump();
            const status = readStatus(dir);
            if (status !== undefined && isTerminal(status)) {
              terminalStatus = status;
              if (lateTimer === undefined) {
                lateTimer = setTimeout(() => {
                  pump();
                  finish(() => resolvePromise({ exitCode: terminalStatus?.exitCode ?? null }));
                }, 150);
              }
            } else if (!alive(pid)) {
              pump();
              finish(() => resolvePromise({ exitCode: status?.exitCode ?? null }));
            } else if (run.matched && !promoting) {
              promoting = true;
              promote("waitFor");
            }
          }
          function promote(by: "timer" | "shortcut" | "waitFor" = "timer") {
            if (done || killing || run.bounded) return;
            check();
            if (done || killing || terminalStatus !== undefined) return;
            pump();
            collect();
            run.job = spawned;
            run.by = by;
            finish(() => resolvePromise({ exitCode: 0 }));
          }
          foreground.add(handle);
          if (timeout !== undefined)
            timeoutTimer = setTimeout(() => void killAndClean(new Error(`timeout:${timeout}`)), timeout * 1000);
          else if (run.bounded)
            timeoutTimer = setTimeout(() => void killAndClean(new Error(`timeout:${limitMs() / 1000}`)), limitMs());
          if (!run.bounded) promoteTimer = setTimeout(() => promote("timer"), limitMs());
          if (signal?.aborted) void killAndClean(new Error("aborted"));
          else signal?.addEventListener("abort", onAbort, { once: true });
        });
      },
    } satisfies BashOperations;
  }

  // The `:;` before a leading `sleep` that foreground-limit used to add now
  // lives here, with the tool it applies to. A `timeout` longer than the
  // limit is not rewritten into the command any more: the foreground call
  // passes it to spawnJob as the job deadline (capped), so the command
  // stays in the runner's process group and job_kill reaches all of it.
  pi.on("tool_call", (event) => {
    const input = event.input as Record<string, unknown>;
    if (event.toolName !== "bash" || typeof input.command !== "string" || input.background) return;
    if (/^\s*sleep(\s|$)/.test(input.command)) {
      input.command = `:; ${input.command}`;
    }
  });

  const builtin = createBashToolDefinition(process.cwd());
  const LIMIT_SEGMENT = /still running after [\d.]+ s moves to the background as a detached job[^.]*\./;
  const limitSegment = () =>
    `still running after ${Math.round(limitMs()) / 1000} s moves to the background as a detached job that survives this session, ends within a fixed 30-minute limit, and reports its result automatically.`;
  const BACKGROUND_DESCRIPTION =
    "Set `background: true` for a command you expect to outlast a minute or two, such as a long build or a deploy, " +
    "when you have other work to do meanwhile or nothing to do until it ends. The call returns a job id at once; " +
    "when the command exits, a message with its exit status and last lines of output arrives and starts a turn if " +
    "you are idle, so do not sleep or poll `job_output` to wait for it. Set `waitFor` to text such as \"listening on\" " +
    "to return as soon as it appears in the output; the command then keeps running as a detached job. " +
    `A foreground command ${limitSegment()}`;

  /** `definition` whose loadout states the current limit, so `/bgtimer` updates it at the next tool change. */
  function describingLimit(definition: ToolDefinition<any, any, any>): ToolDefinition<any, any, any> {
    return {
      ...definition,
      prepareLoadout(loadout) {
        const changes = definition.prepareLoadout?.(loadout);
        const bash = changes?.descriptions?.bash ?? loadout.declared.find((tool) => tool.name === "bash")?.description;
        if (!bash || !LIMIT_SEGMENT.test(bash)) return changes;
        return { ...changes, descriptions: { ...changes?.descriptions, bash: bash.replace(LIMIT_SEGMENT, limitSegment()) } };
      },
    };
  }

  pi.registerTool(describingLimit({
    ...builtin,
    description: `${builtin.description} ${BACKGROUND_DESCRIPTION}`,
    parameters: Type.Object({
      ...builtin.parameters.properties,
      waitFor: Type.Optional(
        Type.String({
          description:
            'Text to wait for in the output, such as "listening on" for a server. When it appears the call returns the output so far and the command keeps running as a detached job. A `timeout` longer than the foreground limit ends the job at that timeout (capped at the fixed job deadline); a shorter timeout limits only the call.',
        }),
      ),
      background: Type.Optional(
        Type.Boolean({ description: "Run the command as a detached job and return its id" }),
      ),
    }),
    outputSchema:
      builtin.outputSchema &&
      Type.Object({
        ...(builtin.outputSchema as TObject).properties,
        exit_code: Type.Optional(Type.Number({ description: "Absent while the command runs on as a job" })),
        job_id: Type.Optional(
          Type.String({ description: "Set when the command runs on as a detached job; pass it to job_output or job_kill" }),
        ),
      }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    async execute(toolCallId: string, params: any, signal: AbortSignal, onUpdate: any, ctx: any) {
      if (params.waitFor !== undefined && params.background)
        throw new Error("waitFor applies to foreground calls: drop `background: true`, or drop `waitFor`.");
      if (params.waitFor === "") throw new Error("waitFor must not be empty.");
      // A lean-sub child cannot receive a job completion (its allowlist has
      // no job_output and it is disposed when its turn ends), so jobs never
      // start there: background and waitFor degrade to a bounded foreground
      // call that is killed at the limit instead of promoted.
      const child = isChildSession(ctx);
      const waitFor = child ? undefined : params.waitFor;

      if (params.background && !child) {
        const cap = deadlineSeconds();
        const deadlineSec = params.timeout !== undefined ? Math.min(params.timeout, cap) : cap;
        const spawned = await spawnJob(params.command, ctx.cwd, undefined, deadlineSec, sessionOwnerOf(ctx));
        watchJob(spawned.id);
        return {
          content: [
            {
              type: "text" as const,
              text:
                `Started detached job ${spawned.id}. ${COMPLETION_TEXT} ` +
                `It survives this session and ends by ${new Date(spawned.deadlineAt).toISOString()}. ` +
                `Read it with job_output ${spawned.id}, stop it with job_kill ${spawned.id}.`,
            },
          ],
          details: undefined,
          structuredContent: { output: "", truncated: false, wall_time_seconds: 0, job_id: spawned.id },
        };
      }

      const run: Run = {
        waitFor,
        bounded: child,
        matched: false,
        owner: sessionOwnerOf(ctx),
        // A longer timeout becomes the job's deadline, as with background:true.
        deadlineSec: params.timeout !== undefined ? Math.min(params.timeout, deadlineSeconds()) : undefined,
      };
      const delegate = createBashToolDefinition(ctx.cwd, { operations: operations(run) });
      let result: any;
      try {
        result = await delegate.execute(toolCallId, { command: params.command, timeout: params.timeout }, signal, onUpdate, ctx);
      } catch (error) {
        if (error instanceof Error) {
          error.message = sanitize(error.message);
          if (waitFor !== undefined && !run.matched)
            error.message += `\n\n"${waitFor}" never appeared in the output.`;
        }
        throw error;
      }
      result = {
        ...result,
        content: (result.content as any[]).map((part) =>
          part.type === "text" ? { ...part, text: sanitize(part.text) } : part,
        ),
      };
      if (typeof result.structuredContent?.output === "string") {
        result = { ...result, structuredContent: { ...result.structuredContent, output: sanitize(result.structuredContent.output) } };
      }
      if (run.job !== undefined) {
        const job = run.job;
        watchJob(job.id);
        let output = result.content[0]?.type === "text" ? result.content[0].text : "";
        const piFile = result.details?.fullOutputPath;
        if (piFile !== undefined) {
          output = output.replace(
            `Full output: ${piFile}]`,
            `Full output so far: ${job.logPath}; the detached job keeps writing there.]`,
          );
          rmSync(piFile, { force: true });
        }
        const secs = Math.round((Date.now() - job.startedAt) / 100) / 10;
        let head = `Command still running after ${secs} s; moved to the background as detached job ${job.id}. `;
        if (run.matched)
          head = `"${run.waitFor}" appeared after ${secs} s; the command keeps running as detached job ${job.id}. `;
        else if (run.by === "shortcut")
          head = `The user pressed ctrl+shift+b after ${secs} s: this command was deliberately moved to the background as detached job ${job.id}, so you are not blocked on it. Do not run it again or start a sleep in its place. `;
        const text =
          head +
          `${COMPLETION_TEXT} This job survives this session, including closing Pi, and ends no later than its fixed deadline ` +
          `(${new Date(job.deadlineAt).toISOString()}). ` +
          `Read it with job_output ${job.id}, list jobs with job_tasks, stop it with job_kill ${job.id}.\n\n` +
          `Log: ${job.logPath}\n\nOutput so far:\n${output === "(no output)" ? "" : output}`;
        const structured = result.structuredContent as Record<string, unknown> | undefined;
        if (structured === undefined) return { content: [{ type: "text" as const, text }], details: undefined };
        const { exit_code: _drop, ...rest } = structured;
        return {
          content: [{ type: "text" as const, text }],
          details: undefined,
          structuredContent: {
            ...rest,
            ...(rest.full_output_path === undefined ? {} : { full_output_path: job.logPath }),
            wall_time_seconds: secs,
            job_id: job.id,
          },
        };
      }

      if (waitFor !== undefined && !run.matched) {
        const last = result.content.findLastIndex((part: any) => part.type === "text");
        if (last >= 0) {
          result = {
            ...result,
            content: result.content.map((part: any, i: number) =>
              i === last ? { ...part, text: `${part.text}\n\n"${waitFor}" never appeared in the output.` } : part,
            ),
          };
        }
      }
      return result;
    },
    // The spread builtin's renderCall is typed for the builtin's own parameters;
    // widening to ToolDefinition<any, any, any> is the registerTool contract.
  } as unknown as ToolDefinition<any, any, any>));

  pi.registerShortcut("ctrl+shift+b", {
    description: "Move the running foreground command to a detached job",
    handler: () => {
      for (const run of [...foreground]) run.promote();
    },
  });

  pi.registerCommand("jobs", {
    description: "List detached bash jobs",
    handler: async (_args, ctx) => {
      const lines = jobLines(listJobs());
      ctx.ui.notify(lines.length > 0 ? lines.join("\n") : "No detached jobs.", "info");
    },
  });

  pi.registerTool({
    name: "job_output",
    label: "job_output",
    description:
      "Read the output of a detached job (one a bash call moved to the background, or started with `background: true`) " +
      "from where you last stopped. Each call returns only output you have not read yet. `latest: true` jumps to the " +
      "newest output; `filter` is a regex that keeps only matching lines. The result says the job's state and exit " +
      "code. Do not poll it to wait for the end: completion is reported automatically.",
    parameters: Type.Object({
      id: Type.String({ description: "The detached job id returned by the bash call" }),
      latest: Type.Optional(Type.Boolean({ description: "Skip to the newest output" })),
      filter: Type.Optional(Type.String({ description: "Regex; return only matching lines of the output read" })),
    }),
    async execute(_toolCallId, params: any) {
      // Validate the filter before touching the read offset, so a bad regex
      // does not silently swallow unread output.
      let regex: RegExp | undefined;
      if (params.filter !== undefined) {
        try {
          regex = new RegExp(params.filter);
        } catch (error) {
          throw new Error(`job_output: invalid filter regex: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      const entry = resolveJob(params.id);
      const logPath = join(entry.dir, "log");
      let size = 0;
      try {
        size = statSync(logPath).size;
      } catch {}
      let from = params.latest ? Math.max(0, size - 65536) : (offsets.get(entry.id) ?? 0);
      if (from > size) from = size;
      // Cap each read: logs are uncapped while a job runs, and one call must
      // not allocate the whole log or dump it into the model context.
      const want = Math.min(size - from, 65536);
      let data = "";
      let read = 0;
      if (want > 0) {
        const fd = openSync(logPath, "r");
        try {
          const buf = Buffer.alloc(want);
          read = readSync(fd, buf, 0, want, from);
          data = buf.subarray(0, read).toString("utf8");
        } finally {
          closeSync(fd);
        }
      }
      offsets.set(entry.id, from + read);
      const unreadBytes = size - (from + read);
      const truncated = unreadBytes > 0 || (params.latest === true && from > 0);
      if (regex !== undefined) {
        data = data.split("\n").filter((line) => regex.test(line)).join("\n");
      }
      const status = entry.status;
      const state = status?.state ?? "unknown";
      const header =
        `job ${entry.id} state=${state}` +
        (status?.exitCode !== undefined && status?.exitCode !== null ? ` exit=${status.exitCode}` : "") +
        (status?.reason ? ` reason=${status.reason}` : "") +
        `\nLog: ${logPath}\n`;
      const more =
        unreadBytes > 0 ? `\n[${unreadBytes} more bytes unread; call job_output again for the next chunk]` : "";
      return {
        content: [{ type: "text" as const, text: header + (data || "(no new output)") + more }],
        details: { state, exitCode: status?.exitCode ?? null, unreadBytes, truncated },
      };
    },
  });

  pi.registerTool({
    name: "job_tasks",
    label: "job_tasks",
    description:
      "List detached jobs: every bash command that moved to the background as a job that survives this session, " +
      "with its id, command, state, and exit code or reason. Jobs finished more than 24 h ago are pruned.",
    parameters: Type.Object({}),
    async execute() {
      const entries = listJobs();
      if (entries.length === 0) return { content: [{ type: "text" as const, text: "No detached jobs." }], details: {} };
      return { content: [{ type: "text" as const, text: jobLines(entries).join("\n") }], details: {} };
    },
  });

  pi.registerTool({
    name: "job_kill",
    label: "job_kill",
    description:
      "Stop a detached job and everything it started: SIGTERM to its process group, then SIGKILL after a grace " +
      "period if anything is left. No completion message follows. The job's log stays readable for 24 h.",
    parameters: Type.Object({ id: Type.String({ description: "The detached job id returned by the bash call" }) }),
    async execute(_toolCallId, params: any) {
      const entry = resolveJob(params.id);
      const status = entry.status;
      if (status === undefined || isTerminal(status)) {
        return {
          content: [{ type: "text" as const, text: `Job ${entry.id} has already ended (${status?.state ?? "unknown"}).` }],
          details: {},
        };
      }
      const watch = watched.get(entry.id);
      if (watch !== undefined) watch.suppress = true;
      const killed = await killJobGroup(status);
      if (!killed) {
        // The job is still running; its completion must be reported after all.
        if (watch !== undefined) watch.suppress = false;
        return {
          content: [
            {
              type: "text" as const,
              text: `Could not stop job ${entry.id}: it has no live process group recorded.`,
            },
          ],
          details: {},
        };
      }
      // A SIGKILLed runner cannot write its terminal status; record it here
      // so job_tasks does not keep showing the job as running.
      try {
        const fresh = readStatus(entry.dir);
        if (fresh !== undefined && !isTerminal(fresh))
          writeStatus(entry.dir, { ...fresh, state: "killed", endedAt: Date.now(), exitCode: null });
      } catch {}
      return { content: [{ type: "text" as const, text: `Stopped job ${entry.id}.` }], details: {} };
    },
  });
}
