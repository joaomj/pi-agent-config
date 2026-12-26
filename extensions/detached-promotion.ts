/**
 * Detached promotion for long-running bash commands.
 *
 * A foreground bash call runs from the start under `detached-runner.mjs`:
 * detached in its own process group, output in the job's log file, and a
 * status file the runner keeps current. Signals, timeouts, and streamed
 * output behave as in pi-bg-bash's foreground path. The difference is what
 * happens at the foreground limit: instead of becoming a session-bound
 * pi-bg-bash task, which its watcher and session shutdown kill when Pi goes
 * away, the same live process becomes a detached job. Nothing restarts and
 * nothing is copied; the foreground call simply stops waiting.
 *
 * A detached job:
 * - survives this Pi session, including a crash: no process watches Pi to
 *   kill it, and the runner enforces a fixed hard deadline (30 min by
 *   default; `PI_DETACHED_DEADLINE_SECONDS` overrides it, for tests);
 * - writes its log and status under `$XDG_STATE_HOME/pi-detached/<id>/`
 *   (default `~/.local/state/pi-detached/`), never in the project or `/tmp`;
 * - is idempotent: submitting the same command in the same directory while
 *   its job is live returns the existing job instead of running it twice;
 * - reports its end to a live session with a backoff poll of the status
 *   file (2 s, 5 s, 15 s, then 60 s); the message carries the log tail and
 *   exit code. With no live session, the next session adopts still-running
 *   jobs and says so at start;
 * - is garbage-collected at session start, on every promotion, and every
 *   60 s in a long-lived session: finished jobs are pruned after 24 h,
 *   jobs past their deadline are killed (PID-guarded), and a job whose
 *   runner vanished with its whole group is marked failed.
 *
 * Only terminating jobs are promotable, by construction: calls with
 * `background: true` or `waitFor` (servers and the like) pass through to
 * pi-bg-bash unchanged and stay session-bound. Codemode keeps
 * foreground-limit's treatment. Permission checks happen before any of
 * this, on the original command, as before.
 *
 * Tools: `job_output`, `job_tasks`, `job_kill`. A job that sets its own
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
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type BashOperations,
  createBashToolDefinition,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
// Read through a namespace, like pi-bg-bash's launch.ts, so a Pi without
// these exports falls back in resolveShell instead of failing to load.
import * as piNamespace from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
// pi-bg-bash keeps the parts this extension does not take over: `background: true`
// and `waitFor` calls, `bash_output`/`bash_tasks`/`bash_kill`, `/bg`, and the
// shortcut. Its factory is run against a proxy `pi` so its `bash` tool can be
// wrapped, the same way foreground-limit wraps codemode.
import bgBash from "../node_modules/pi-bg-bash/src/index.ts";
import { sanitize } from "../node_modules/pi-bg-bash/src/sanitize.ts";

const MESSAGE_TYPE = "detached-job";
const DEFAULT_LIMIT_MS = 20_000;
const LIMIT_VARIABLE = "PI_BG_BASH_PROMOTE_MS";
const DEADLINE_VARIABLE = "PI_DETACHED_DEADLINE_SECONDS";
const DEFAULT_DEADLINE_SECONDS = 1800; // fixed 30-minute hard cap
const RETENTION_MS = 24 * 60 * 60 * 1000;
const BACKOFF_MS = [2000, 5000, 15000, 60000];
const COMPLETION_TEXT =
  "Its completion is reported automatically and starts your next turn: if nothing else is left to do, " +
  "end your turn now instead of sleeping or polling.";
const BG_BASH_SENTENCE =
  /A foreground command with no `timeout` still running after \d+ s \(unless it starts with `sleep`\) moves to the background on its own\./;
const RUNNER = join(dirname(fileURLToPath(import.meta.url)), "detached-runner.mjs");

type JobStatus = {
  state: string;
  id?: string;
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
  pidStartTime?: string;
  childPid?: number | null;
  childStartTime?: string;
};

/** `$XDG_STATE_HOME/pi-detached`, by default `~/.local/state/pi-detached`. */
function stateRoot(): string {
  return join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "pi-detached");
}

/** The foreground limit in milliseconds, read per call like pi-bg-bash does. */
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
  return createHash("sha256").update(`${cwd}\0${command}`).digest("hex").slice(0, 24);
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

function procStart(pid: number): string | undefined {
  try {
    const text = readFileSync(`/proc/${pid}/stat`, "utf8");
    return text.slice(text.lastIndexOf(")") + 2).split(" ")[19];
  } catch {
    return undefined;
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * The PID guard: refuse to kill when the recorded leader's start time is known
 * and no longer matches, so a reused pid is never signalled. Off Linux there
 * is no start time to compare and the guard is existence only.
 */
function guardOk(status: JobStatus): boolean {
  if (status.pidStartTime !== undefined && status.pid) {
    const actual = procStart(status.pid);
    if (actual !== undefined && actual !== status.pidStartTime) return false;
  }
  return true;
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

/** Signal a job's group after the PID guard. Returns false when the guard refuses. */
function guardedSignal(status: JobStatus, sig: string): boolean {
  const pgid = status.pgid ?? status.pid;
  if (pgid === undefined || pgid === null || !guardOk(status)) return false;
  signalGroup(pgid, sig);
  return true;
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
  if (pgid === undefined || pgid === null || !guardedSignal(status, "SIGTERM")) return false;
  if (!(await waitGroupGone(pgid, 1000))) {
    signalGroup(pgid, "SIGKILL");
    await waitGroupGone(pgid, 500);
  }
  return true;
}

/** The shell and environment Pi's own `bash` uses, as pi-bg-bash resolves them. */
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
  return { shell, args, env: env ?? process.env };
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

export default function (pi: ExtensionAPI) {
  /** Per-session read offsets for `job_output`, by job id. */
  const offsets = new Map<string, number>();
  /** Status watchers by job id; a job killed here reports no completion message. */
  const watched = new Map<string, { timer?: ReturnType<typeof setTimeout>; suppress: boolean }>();

  function reportJob(entry: JobEntry): void {
    const status = entry.status as JobStatus;
    const ran = formatRuntime((status.endedAt ?? Date.now()) - (status.startedAt ?? status.endedAt ?? Date.now()));
    const verb =
      status.state === "done" ? "finished" : status.state === "killed" ? "was killed" : "failed";
    const code = status.exitCode === null || status.exitCode === undefined ? "no exit code" : `exit code ${status.exitCode}`;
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
        if (!watch.suppress) reportJob(entry);
        return;
      }
      watch.timer = setTimeout(poll, BACKOFF_MS[Math.min(step++, BACKOFF_MS.length - 1)]);
      watch.timer.unref?.();
    };
    watch.timer = setTimeout(poll, BACKOFF_MS[0]);
    watch.timer.unref?.();
  }

  /**
   * One garbage-collection sweep. Returns the still-running jobs found, which
   * the caller adopts (watches). The runner's own deadline is the backstop;
   * this sweep is the second line of defense.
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
      if (status.deadlineAt !== undefined && now > status.deadlineAt) {
        if (guardedSignal(status, "SIGTERM")) {
          const pgid = status.pgid ?? status.pid;
          if (pgid !== undefined && pgid !== null) {
            const timer = setTimeout(() => signalGroup(pgid, "SIGKILL"), 1000);
            timer.unref?.();
          }
        } else if (status.pid && !alive(status.pid)) {
          writeStatus(entry.dir, { ...status, state: "failed", reason: "runner lost", exitCode: null, endedAt: now });
        }
        continue;
      }
      const pgid = status.pgid ?? status.pid;
      if (status.pid && !alive(status.pid) && (pgid === undefined || pgid === null || !alive(-pgid))) {
        writeStatus(entry.dir, { ...status, state: "failed", reason: "runner lost", exitCode: null, endedAt: now });
        continue;
      }
      running.push(entry);
    }
    return running;
  }

  let sweepTimer: ReturnType<typeof setInterval> | undefined;
  pi.on("session_start", (_event, ctx) => {
    const running = collect();
    for (const entry of running) watchJob(entry.id);
    if (running.length > 0) {
      ctx.ui.notify(
        `detached-promotion: ${running.length} detached job(s) from earlier sessions are still running ` +
          `(${running.map((e) => e.id).join(", ")}). Their completion will be reported here; ` +
          "job_tasks lists them, job_kill stops one.",
        "info",
      );
    }
    sweepTimer = setInterval(() => {
      for (const entry of collect()) watchJob(entry.id);
    }, 60_000);
    sweepTimer.unref?.();
  });

  pi.on("session_shutdown", () => {
    // Detached jobs keep running; only this session's watchers and sweep stop.
    if (sweepTimer !== undefined) clearInterval(sweepTimer);
    sweepTimer = undefined;
    for (const watch of watched.values()) if (watch.timer !== undefined) clearTimeout(watch.timer);
    watched.clear();
  });

  /** What one foreground call leaves behind: a promoted job, or a duplicate. */
  type Run = { job?: { id: string; dir: string; logPath: string; startedAt: number; deadlineAt: number }; duplicateOf?: string };

  function operations(run: Run) {
    return {
      exec: async (command: string, cwd: string, options: { onData: (data: Buffer) => void; signal?: AbortSignal; timeout?: number; env?: NodeJS.ProcessEnv }) => {
        const { onData, signal, timeout, env } = options;
        if (signal?.aborted) throw new Error("aborted");
        const startedAt = Date.now();
        const id = jobId(cwd, command);
        const dir = join(stateRoot(), id);
        mkdirSync(stateRoot(), { recursive: true, mode: 0o700 });
        try {
          mkdirSync(dir, { mode: 0o700 });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          const existing = readStatus(dir);
          if (existing !== undefined && !isTerminal(existing)) {
            run.duplicateOf = id;
            return { exitCode: 0 };
          }
          rmSync(dir, { recursive: true, force: true });
          mkdirSync(dir, { mode: 0o700 });
        }
        const deadlineAt = startedAt + deadlineSeconds() * 1000;
        writeStatus(dir, {
          state: "running",
          id,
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
          child = spawn(process.execPath, [RUNNER, dir, String(deadlineSeconds()), shell.shell, ...shell.args, "--", command], {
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
        const pid = child.pid as number;

        let logReadFd = openSync(logPath, "r");
        let position = 0;
        const pump = () => {
          try {
            const size = statSync(logPath).size;
            if (size > position) {
              const buf = Buffer.alloc(size - position);
              const read = readSync(logReadFd, buf, 0, buf.length, position);
              if (read > 0) {
                onData(buf.subarray(0, read));
                position += read;
              }
            }
          } catch {}
        };

        return await new Promise<{ exitCode: number | null }>((resolvePromise, rejectPromise) => {
          let done = false;
          let terminalStatus: JobStatus | undefined;
          let lateTimer: ReturnType<typeof setTimeout> | undefined;
          let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
          let promoteTimer: ReturnType<typeof setTimeout> | undefined;
          const poll = setInterval(check, 50);
          const finish = (settle: () => void) => {
            if (done) return;
            done = true;
            clearInterval(poll);
            clearTimeout(timeoutTimer);
            clearTimeout(promoteTimer);
            clearTimeout(lateTimer);
            signal?.removeEventListener("abort", onAbort);
            try {
              closeSync(logReadFd);
            } catch {}
            settle();
          };
          const killAndClean = async (error: Error) => {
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
            if (done) return;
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
            }
          }
          function promote() {
            if (done) return;
            check();
            if (done || terminalStatus !== undefined) return;
            pump();
            collect();
            run.job = { id, dir, logPath, startedAt, deadlineAt };
            finish(() => resolvePromise({ exitCode: 0 }));
          }
          if (timeout !== undefined) timeoutTimer = setTimeout(() => void killAndClean(new Error(`timeout:${timeout}`)), timeout * 1000);
          promoteTimer = setTimeout(promote, limitMs());
          if (signal?.aborted) void killAndClean(new Error("aborted"));
          else signal?.addEventListener("abort", onAbort, { once: true });
        });
      },
    } satisfies BashOperations;
  }

  /** The detached sentence that replaces pi-bg-bash's, with the startup limit. */
  function detachedSentence(): string {
    const secs = Math.round(limitMs()) / 1000;
    return (
      `A foreground command still running after ${secs} s moves to the background as a detached job that survives this session, ` +
      "ends within a fixed 30-minute limit, and reports its result automatically; " +
      "`background: true` and `waitFor` remain session tasks."
    );
  }

  function wrapBash(tool: any): any {
    return {
      ...tool,
      description: String(tool.description ?? "").replace(BG_BASH_SENTENCE, detachedSentence()),
      async execute(toolCallId: string, params: any, signal: AbortSignal, onUpdate: any, ctx: any) {
        // Servers and deliberate waits stay pi-bg-bash session tasks.
        if (params.background || params.waitFor !== undefined) return tool.execute(toolCallId, params, signal, onUpdate, ctx);
        const run: Run = {};
        const delegate = createBashToolDefinition(ctx.cwd, { operations: operations(run) });
        let result: any = await delegate.execute(toolCallId, { command: params.command, timeout: params.timeout }, signal, onUpdate, ctx);
        result = {
          ...result,
          content: (result.content as any[]).map((part) =>
            part.type === "text" ? { ...part, text: sanitize(part.text) } : part,
          ),
        };
        if (typeof result.structuredContent?.output === "string") {
          result = { ...result, structuredContent: { ...result.structuredContent, output: sanitize(result.structuredContent.output) } };
        }
        if (run.duplicateOf !== undefined) {
          return {
            content: [
              {
                type: "text" as const,
                text:
                  `The same command is already running as detached job ${run.duplicateOf}; it was not started again. ` +
                  `Read it with job_output ${run.duplicateOf}, list jobs with job_tasks, stop it with job_kill ${run.duplicateOf}.`,
              },
            ],
            details: { job_id: run.duplicateOf },
          };
        }
        if (run.job === undefined) return result;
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
        const text =
          `Command still running after ${secs} s; moved to the background as detached job ${job.id}. ` +
          "This job survives this session, including closing Pi, and ends no later than its fixed deadline " +
          `(${new Date(job.deadlineAt).toISOString()}). ${COMPLETION_TEXT} ` +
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
      },
    };
  }

  const wrapping = new Proxy(pi, {
    get(target, key) {
      if (key === "registerTool") {
        return (tool: any) => target.registerTool(tool.name !== "bash" ? tool : wrapBash(tool));
      }
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  bgBash(wrapping as any);

  pi.registerTool({
    name: "job_output",
    label: "job_output",
    description:
      "Read the output of a detached job (one a bash call moved to the background) from where you last stopped. " +
      "Each call returns only output you have not read yet. `latest: true` jumps to the newest output; `filter` is a " +
      "regex that keeps only matching lines. The result says the job's state and exit code. Do not poll it to wait " +
      "for the end: completion is reported automatically.",
    parameters: Type.Object({
      id: Type.String({ description: "The detached job id returned by the bash call" }),
      latest: Type.Optional(Type.Boolean({ description: "Skip to the newest output" })),
      filter: Type.Optional(Type.String({ description: "Regex; return only matching lines of the output read" })),
    }),
    async execute(_toolCallId, params: any) {
      const entry = resolveJob(params.id);
      const logPath = join(entry.dir, "log");
      let size = 0;
      try {
        size = statSync(logPath).size;
      } catch {}
      let from = params.latest ? Math.max(0, size - 65536) : (offsets.get(entry.id) ?? 0);
      if (from > size) from = size;
      let data = "";
      if (size > from) {
        const fd = openSync(logPath, "r");
        try {
          const buf = Buffer.alloc(size - from);
          readSync(fd, buf, 0, buf.length, from);
          data = buf.toString("utf8");
        } finally {
          closeSync(fd);
        }
      }
      offsets.set(entry.id, size);
      let truncated = false;
      if (params.latest && from > 0) truncated = true;
      if (params.filter !== undefined) {
        let regex: RegExp;
        try {
          regex = new RegExp(params.filter);
        } catch (error) {
          throw new Error(`job_output: invalid filter regex: ${error instanceof Error ? error.message : String(error)}`);
        }
        data = data.split("\n").filter((line) => regex.test(line)).join("\n");
      }
      const status = entry.status;
      const state = status?.state ?? "unknown";
      const header =
        `job ${entry.id} state=${state}` +
        (status?.exitCode !== undefined && status?.exitCode !== null ? ` exit=${status.exitCode}` : "") +
        (status?.reason ? ` reason=${status.reason}` : "") +
        `\nLog: ${logPath}\n`;
      return {
        content: [{ type: "text" as const, text: header + (data || "(no new output)") }],
        details: { state, exitCode: status?.exitCode ?? null, unreadBytes: 0, truncated },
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
      const lines = entries.map((entry) => {
        const status = entry.status;
        if (status === undefined) return `${entry.id} state=unknown (no status file)`;
        const ran =
          status.startedAt !== undefined
            ? formatRuntime((status.endedAt ?? Date.now()) - status.startedAt)
            : "?";
        const code =
          status.exitCode !== undefined && status.exitCode !== null
            ? ` exit=${status.exitCode}`
            : status.reason
              ? ` reason=${status.reason}`
              : "";
        return `${entry.id} ${status.state} after ${ran}${code}  ${status.command ?? ""}`;
      });
      return { content: [{ type: "text" as const, text: lines.join("\n") }], details: {} };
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
        return {
          content: [
            {
              type: "text" as const,
              text: `Refused to stop job ${entry.id}: its process no longer matches the recorded job (pid reuse guard), or it has no live process group.`,
            },
          ],
          details: {},
        };
      }
      return { content: [{ type: "text" as const, text: `Stopped job ${entry.id}.` }], details: {} };
    },
  });
}
