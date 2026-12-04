/**
 * pi-async-jobs — foreground timeout guard + background jobs for the pi coding agent.
 *
 * Two problems, one extension:
 *
 * 1. A foreground tool call that never ends blocks the whole turn. Every built-in
 *    tool (bash, powershell, read, grep, find, ls, write, edit) is re-registered with
 *    the same implementation wrapped in a wall-clock cap. On timeout the call is
 *    aborted (bash kills the whole process tree), and the model gets a result that
 *    tells it to re-run the command as a background job. Tools this extension cannot
 *    wrap (MCP, other extensions, codemode-nested) get a watchdog instead: a warning
 *    plus a steering message after the threshold, optionally aborting the turn.
 *
 * 2. Long commands have no home. `job_start` spawns a detached shell, returns a job
 *    id immediately, and later pushes a message back into the session when the job
 *    finishes, fails, or times out. `job_list` / `job_output` / `job_kill` manage them.
 *
 * Config: <agentDir>/async-jobs.json (see README). Env: PI_TOOL_TIMEOUT, PI_BASH_TIMEOUT.
 * Logs: <agentDir>/async-jobs/<jobId>.log
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  createBashToolDefinition,
  createEditToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createPowerShellToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";

// ---------------------------------------------------------------- config

type Config = {
  /** Foreground cap per built-in tool, in seconds. 0 disables the cap. */
  timeouts: Record<string, number>;
  /** Watchdog for tools this extension cannot wrap. */
  watchdog: {
    default: number;
    hardAbort: boolean;
    perTool: Record<string, number>;
    /** Tool name patterns that wait on a human and must never be nagged or aborted. */
    exempt: string[];
  };
  jobs: {
    notify: boolean;
    /** Kill every running job when pi shuts down (quit, reload, /new, /resume, /fork). */
    killOnExit: boolean;
  };
};

const DEFAULT_CONFIG: Config = {
  // 30s for shells is the point of the extension. write/edit default to 0:
  // aborting them mid-write risks a half-written file.
  timeouts: { bash: 30, powershell: 30, read: 20, grep: 20, find: 20, ls: 10, write: 0, edit: 0 },
  watchdog: {
    default: 60,
    hardAbort: false,
    perTool: {},
    // Human-in-the-loop tools are slow by definition: the user is the one holding
    // the tool call open. Warning on them is noise, and aborting them is worse.
    exempt: [
      "ask_user_question",
      "contact_supervisor",
      "subagent*",
      "computer_*",
      "browser*",
      "window*",
      "clipboard*",
      "recording*",
      "diagnostics*",
    ],
  },
  jobs: { notify: true, killOnExit: true },
};

const AGENT_DIR = getAgentDir();

// Survives /reload: the process keeps one pid registry and one exit hook no matter
// how many times the extension runtime is replaced.
const STATE: { pids: Set<number>; killOnExit: boolean; hooked: boolean } = ((globalThis as any)[
  Symbol.for("pi-async-jobs.state")
] ??= { pids: new Set<number>(), killOnExit: true, hooked: false });

if (!STATE.hooked) {
  STATE.hooked = true;
  // Last-resort net: if the graceful shutdown path never finished, nothing is
  // left running once the process goes away.
  process.on("exit", () => {
    if (!STATE.killOnExit) return;
    for (const pid of STATE.pids) {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    }
  });
}
const CONFIG_PATH = join(AGENT_DIR, "async-jobs.json");
const JOBS_DIR = join(AGENT_DIR, "async-jobs");
const LOG_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const TIMEOUT = Symbol("timeout");

function num(value: unknown): number | undefined {
  const n = typeof value === "string" ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : undefined;
}

function loadConfig(): Config {
  let raw: any = {};
  try {
    if (existsSync(CONFIG_PATH)) raw = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
  } catch {
    // A broken config must never take the session down; fall back to defaults.
  }
  const cfg: Config = {
    timeouts: { ...DEFAULT_CONFIG.timeouts, ...(raw?.timeouts ?? {}) },
    watchdog: {
      ...DEFAULT_CONFIG.watchdog,
      ...(raw?.watchdog ?? {}),
      perTool: { ...(raw?.watchdog?.perTool ?? {}) },
      exempt: Array.isArray(raw?.watchdog?.exempt) ? raw.watchdog.exempt : DEFAULT_CONFIG.watchdog.exempt,
    },
    jobs: { ...DEFAULT_CONFIG.jobs, ...(raw?.jobs ?? {}) },
  };

  const all = num(process.env.PI_TOOL_TIMEOUT);
  if (all !== undefined) {
    for (const name of Object.keys(cfg.timeouts)) cfg.timeouts[name] = all;
  }
  const bashOnly = num(process.env.PI_BASH_TIMEOUT);
  if (bashOnly !== undefined) cfg.timeouts.bash = bashOnly;

  for (const [name, value] of Object.entries(cfg.timeouts)) {
    const n = num(value);
    cfg.timeouts[name] = n ?? 0;
  }
  return cfg;
}

// ---------------------------------------------------------------- helpers

function tailFile(path: string, lines: number, maxChars = 8000, pattern?: string): string {
  try {
    const size = statSync(path).size;
    if (size === 0) return "";
    const start = Math.max(0, size - 256 * 1024);
    const buf = Buffer.alloc(size - start);
    const fd = openSync(path, "r");
    try {
      readSync(fd, buf, 0, buf.length, start);
    } finally {
      closeSync(fd);
    }
    let text = buf.toString("utf8");
    let rows = text.split("\n");
    if (pattern) {
      let re: RegExp;
      try {
        re = new RegExp(pattern, "i");
      } catch {
        re = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
      }
      rows = rows.filter((row) => re.test(row));
    }
    text = rows.slice(-lines).join("\n");
    if (text.length > maxChars) text = `…${text.slice(text.length - maxChars)}`;
    return text.trim();
  } catch {
    return "";
  }
}

function truncate(text: string, max: number): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > max ? `${oneLine.slice(0, max)}…` : oneLine;
}

function fmtDuration(ms: number): string {
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  const m = Math.floor(s / 60);
  return `${m}m${Math.round(s - m * 60)}s`;
}

const TITLE_MAX = 48;

/** Glob match for tool names: `ask_user_question`, `subagent*`, `mcp__*`. */
function matchesAny(name: string, patterns: string[]): boolean {
  return patterns.some((pattern) => {
    if (!pattern.includes("*")) return pattern === name;
    const body = pattern
      .split("*")
      .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
      .join(".*");
    return new RegExp(`^${body}$`).test(name);
  });
}

/** Cut on a word boundary so labels never end mid-word. */
function cutWord(text: string, max: number): string {
  if (text.length <= max) return text;
  const slice = text.slice(0, max);
  const space = slice.lastIndexOf(" ");
  return `${(space > max * 0.6 ? slice.slice(0, space) : slice).trimEnd()}…`;
}

/** Short label derived from a command: skip `cd`/env prefixes, first 3 words, no paths. */
function deriveTitle(command: string): string {
  let rest = command.trim();
  for (let i = 0; i < 6; i++) {
    const next = rest
      .replace(/^(?:cd|pushd)\s+\S+\s*(?:&&\s*)?/, "")
      .replace(/^(?:env|sudo|nohup|time|command)\s+/, "")
      .replace(/^[A-Za-z_][A-Za-z0-9_]*=\S*\s+/, "");
    if (next === rest) break;
    rest = next;
  }
  const first = rest.split(/&&|\|\||[;|\n]/)[0].trim();
  const tokens = first
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 3)
    .map((token) => token.split("/").filter(Boolean).pop() ?? token);
  return tokens.join(" ") || "shell command";
}

/**
 * Job titles are labels, not commands: single line, short, and never a copy of the
 * command itself (that is what the notification's `$ ...` line is for).
 */
function jobTitle(raw: string | undefined, command: string): string {
  const cmd = truncate(command, 400);
  let title = truncate(raw ?? "", TITLE_MAX).replace(/^[$>#]\s*/, "");
  if (!title || cmd.startsWith(title) || title.startsWith(cmd.slice(0, 24))) title = deriveTitle(cmd);
  return cutWord(title, TITLE_MAX);
}

function killTree(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid) return;
  try {
    process.kill(-pid, signal); // detached child leads its own process group
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      /* already gone */
    }
  }
}

function ensureDir(path: string): void {
  try {
    if (!existsSync(path)) mkdirSync(path, { recursive: true });
  } catch {
    /* best effort */
  }
}

function pruneLogs(): void {
  ensureDir(JOBS_DIR);
  let names: string[] = [];
  try {
    names = readdirSync(JOBS_DIR);
  } catch {
    return;
  }
  const now = Date.now();
  for (const name of names) {
    if (!name.endsWith(".log")) continue;
    const path = join(JOBS_DIR, name);
    try {
      if (now - statSync(path).mtimeMs > LOG_RETENTION_MS) unlinkSync(path);
    } catch {
      /* ignore */
    }
  }
}

/** Message shown to the model when a foreground call is killed at the cap. */
function timeoutHint(name: string, seconds: number, command?: string): string {
  const cmd = command ? JSON.stringify(truncate(command, 300)) : '"<same command>"';
  return [
    `${name} exceeded the ${seconds}s foreground cap and was terminated.`,
    "",
    "Run long work as a background job instead — it is not capped and reports back here:",
    `  job_start({ command: ${cmd}, title: "<short label>" })`,
    "",
    "job_start returns a job id immediately. When the job finishes, fails, or times out you get a message in this session; then read the log with job_output({ id: \"<job id>\" }).",
    "",
    seconds > 0
      ? `If this specific command really must run in the foreground, raise "timeouts.${name}" (seconds) in ~/.pi/agent/async-jobs.json. The model cannot override the cap per call.`
      : "",
  ]
    .filter(Boolean)
    .join("\n");
}

// ---------------------------------------------------------------- jobs

type JobStatus = "running" | "done" | "failed" | "timeout" | "killed";

interface Job {
  id: string;
  command: string;
  cwd: string;
  title?: string;
  startedAt: number;
  endedAt?: number;
  status: JobStatus;
  /** Set before a kill so the exit handler can label the termination. */
  killStatus?: "timeout" | "killed";
  exitCode?: number;
  signal?: string;
  pid?: number;
  logPath: string;
  timer?: ReturnType<typeof setTimeout>;
  error?: string;
}

export default function piAsyncJobs(pi: ExtensionAPI) {
  let cfg = loadConfig();
  STATE.killOnExit = cfg.jobs.killOnExit;
  ensureDir(JOBS_DIR);
  pruneLogs();

  const jobs = new Map<string, Job>();
  let seq = 0;
  let shuttingDown = false;

  // -------- notifications --------

  function notify(text: string): void {
    if (!cfg.jobs.notify || shuttingDown) return;
    try {
      pi.sendMessage(
        { customType: "async-job", content: text, display: true, details: { kind: "async-job" } },
        { deliverAs: "followUp", triggerTurn: true },
      );
    } catch {
      // Session shutting down or not started: the log file is still on disk.
    }
  }

  // -------- lifecycle --------

  function finishJob(job: Job, fallback: JobStatus, exitCode?: number, signal?: string): void {
    if (job.status !== "running") return;
    job.status = job.killStatus ?? fallback;
    job.endedAt = Date.now();
    job.exitCode = exitCode;
    job.signal = signal;
    if (job.pid) STATE.pids.delete(job.pid);
    if (job.timer) clearTimeout(job.timer);

    const elapsed = fmtDuration(job.endedAt - job.startedAt);
    const icon =
      job.status === "done" ? "✅ finished" : job.status === "timeout" ? "⏱ timed out" : job.status === "killed" ? "⛔ killed" : "❌ failed";
    const head = `[async-job] ${job.id} “${job.title}” ${icon} in ${elapsed}${exitCode !== undefined ? ` · exit ${exitCode}` : ""}`;
    const lines = [`${head}`, `$ ${truncate(job.command, 200)}`];

    if (job.status !== "done") {
      const tail = tailFile(job.logPath, 15, 4000);
      if (tail) lines.push("", "last output:", tail);
    }
    lines.push("", `Log: ${job.logPath} — read it with job_output({ id: "${job.id}" }).`);
    notify(lines.join("\n"));
  }

  function startJob(command: string, opts: { cwd?: string; title?: string; timeout?: number }): Job {
    const id = `j${++seq}`;
    // pid in the filename keeps two concurrent pi sessions from sharing one log.
    const logPath = join(JOBS_DIR, `${id}-${process.pid}.log`);
    const cwd = opts.cwd && existsSync(opts.cwd) ? opts.cwd : process.cwd();
    const shell = process.env.SHELL || "/bin/zsh";

    const fd = openSync(logPath, "w");
    const child = spawn(shell, ["-lc", command], {
      cwd,
      detached: process.platform !== "win32",
      stdio: ["ignore", fd, fd],
      env: { ...process.env, PI_JOB_ID: id },
    });
    closeSync(fd);

    const job: Job = {
      id,
      command,
      cwd,
      title: jobTitle(opts.title, command),
      startedAt: Date.now(),
      status: "running",
      pid: child.pid,
      logPath,
    };
    jobs.set(id, job);
    if (child.pid) STATE.pids.add(child.pid);

    child.on("error", (err: Error) => {
      job.error = err.message;
      finishJob(job, "failed");
    });
    child.on("exit", (code, signal) => {
      finishJob(job, code === 0 ? "done" : "failed", code ?? undefined, signal ?? undefined);
    });

    const limit = opts.timeout && opts.timeout > 0 ? opts.timeout : 0;
    if (limit) {
      job.timer = setTimeout(() => {
        job.killStatus = "timeout";
        killTree(child.pid, "SIGTERM");
        const hard = setTimeout(() => killTree(child.pid, "SIGKILL"), 5000);
        hard.unref?.();
      }, limit * 1000);
      job.timer.unref?.();
    }

    try {
      child.unref();
    } catch {
      /* not detachable */
    }
    return job;
  }

  function killJob(job: Job): void {
    if (job.status !== "running" || !job.pid) return;
    job.killStatus = "killed";
    try {
      process.kill(-job.pid, "SIGTERM");
    } catch {
      try {
        process.kill(job.pid, "SIGTERM");
      } catch {
        /* gone */
      }
    }
    const hard = setTimeout(() => {
      try {
        process.kill(-job.pid!, "SIGKILL");
      } catch {
        /* gone */
      }
    }, 5000);
    hard.unref?.();
  }

  async function shutdownJobs(): Promise<void> {
    if (!cfg.jobs.killOnExit) return;
    const running = [...jobs.values()].filter((job) => job.status === "running" && job.pid);
    if (running.length === 0) {
      shuttingDown = true;
      return;
    }
    shuttingDown = true;
    for (const job of running) {
      job.killStatus = "killed";
      killTree(job.pid, "SIGTERM");
    }
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && running.some((job) => job.status === "running")) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    for (const job of running) {
      if (job.status !== "running") continue;
      job.killStatus = "killed";
      job.status = "killed";
      job.endedAt = Date.now();
      if (job.timer) clearTimeout(job.timer);
      if (job.pid) {
        STATE.pids.delete(job.pid);
        killTree(job.pid, "SIGKILL");
      }
    }
  }

  function resolveJob(idOrPrefix: string): Job | undefined {
    const key = idOrPrefix.trim().replace(/^#/, "");
    if (!key) return undefined;
    const exact = jobs.get(key);
    if (exact) return exact;
    const matches = [...jobs.values()].filter((job) => job.id.startsWith(key));
    return matches.length === 1 ? matches[0] : undefined;
  }

  function listJobs(includeFinished: boolean): string {
    const all = [...jobs.values()].filter((job) => includeFinished || job.status === "running");
    if (all.length === 0) return includeFinished ? "No background jobs yet." : "No running jobs.";
    const rows = all.map((job) => {
      const elapsed = fmtDuration((job.endedAt ?? Date.now()) - job.startedAt);
      const exit =
        job.status === "running"
          ? "-"
          : job.exitCode !== undefined
            ? `exit ${job.exitCode}`
            : job.signal
              ? `sig ${job.signal}`
              : "-";
      return `${job.id.padEnd(4)} ${job.status.padEnd(8)} ${elapsed.padStart(7)}  ${exit.padEnd(12)} ${job.title}${job.title === job.command ? "" : ` · ${truncate(job.command, 60)}`}`;
    });
    return [rows.join("\n"), "", `Logs: ${JOBS_DIR}`].join("\n");
  }

  // -------- job tools --------

  pi.registerTool({
    name: "job_start",
    label: "job_start",
    description:
      "Start a shell command in the background and return a job id immediately. Use this instead of bash for builds, installs, long test suites, dev servers, and anything else that may exceed the foreground timeout. You get a message in this session when the job finishes, fails, or times out; read its output with job_output.",
    promptSnippet: "Run a long command in the background and get a job id immediately",
    promptGuidelines: [
      "Long-running commands (builds, installs, full test suites, servers, watchers) must use job_start; foreground bash is capped at 30 seconds by default.",
      'Give every job a specific title (3-6 words naming the task, e.g. "install deps", "build webpack", "pytest full suite"). Do not paste the command into the title, and do not use vague labels like "job" or "command".',
      "After job_start, call job_output once to confirm the job is running, then tell the user in one sentence what is running in the background and roughly how long it will take, and end the turn — the completion message wakes you to continue.",
      "Do not poll in a loop: never run bash with `sleep N` to burn time, never call job_output repeatedly to check progress, and never leave the user with no message while waiting. Report progress with a sentence, not with a sleep.",
    ],
    parameters: Type.Object({
      command: Type.String({ description: "Shell command to run" }),
      title: Type.Optional(
        Type.String({
          description:
            'Short human-readable label, 3-6 words, in the user\'s language: e.g. "install deps", "build webpack", "pytest full suite". Never restate the command and never pass a bare command string; if omitted, a label is derived from the command.',
        }),
      ),
      cwd: Type.Optional(Type.String({ description: "Working directory (defaults to the session cwd)" })),
      timeout: Type.Optional(Type.Number({ description: "Kill the job after this many seconds (0 or omitted = no limit)" })),
    }),
    async execute(_callId, params, _signal, _onUpdate, ctx) {
      const { command, title, cwd, timeout } = params as {
        command: string;
        title?: string;
        cwd?: string;
        timeout?: number;
      };
      if (!command?.trim()) {
        return { content: [{ type: "text", text: "job_start needs a non-empty command." }], isError: true };
      }
      const job = startJob(command, { cwd: cwd ?? ctx?.cwd, title, timeout });
      return {
        content: [
          {
            type: "text",
            text: [
              `Started ${job.id} “${job.title}”${job.pid ? ` (pid ${job.pid})` : ""} in ${job.cwd}`,
              `Title shows up in job_list and in the completion message; pass a better one with title: "..." if this label is wrong.`,
              `$ ${truncate(command, 200)}`,
              `Log: ${job.logPath}`,
              timeout && timeout > 0 ? `Killed automatically after ${timeout}s.` : "",
              "",
              "It keeps running in the background. You will get a message here when it finishes, fails, or times out — do not poll it in a loop.",
              "Tell the user what is running and roughly how long it will take, then end the turn; the completion message wakes you.",
            ]
              .filter(Boolean)
              .join("\n"),
          },
        ],
        details: { id: job.id, pid: job.pid, status: job.status },
      };
    },
  });

  pi.registerTool({
    name: "job_list",
    label: "job_list",
    description: "List background jobs started with job_start, with status, elapsed time, exit code, and command.",
    promptSnippet: "List background jobs and their status",
    parameters: Type.Object({
      include_finished: Type.Optional(Type.Boolean({ description: "Include finished jobs (default true)" })),
    }),
    async execute(_callId, params) {
      const includeFinished = (params as { include_finished?: boolean }).include_finished !== false;
      return { content: [{ type: "text", text: listJobs(includeFinished) }], details: { count: jobs.size } };
    },
  });

  pi.registerTool({
    name: "job_output",
    label: "job_output",
    description:
      "Read the tail of a background job's log (stdout+stderr). Optionally filter lines with a regular expression. Works for finished jobs too.",
    promptSnippet: "Read the log tail of a background job",
    parameters: Type.Object({
      id: Type.String({ description: "Job id, e.g. j1" }),
      lines: Type.Optional(Type.Number({ description: "How many trailing lines (default 60, max 2000)" })),
      pattern: Type.Optional(Type.String({ description: "Keep only lines matching this regular expression" })),
    }),
    async execute(_callId, params) {
      const { id, lines, pattern } = params as { id: string; lines?: number; pattern?: string };
      const job = resolveJob(id);
      if (!job) {
        return { content: [{ type: "text", text: `Unknown job "${id}". Call job_list to see known jobs.` }], isError: true };
      }
      const count = Math.min(Math.max(Math.floor(lines ?? 60), 1), 2000);
      const tail = tailFile(job.logPath, count, 30_000, pattern);
      const status = job.status === "running" ? `running for ${fmtDuration(Date.now() - job.startedAt)}` : job.status;
      const header = `${job.id} · ${status}${job.exitCode !== undefined ? ` · exit ${job.exitCode}` : ""} · $ ${truncate(job.command, 160)}`;
      const body = tail
        ? pattern
          ? `${tail}`
          : `last ${count} line(s):\n${tail}`
        : pattern
          ? "(no lines matched)"
          : "(log is empty so far)";
      return {
        content: [{ type: "text", text: `${header}\n${body}` }],
        details: { id: job.id, status: job.status, logPath: job.logPath },
      };
    },
  });

  pi.registerTool({
    name: "job_kill",
    label: "job_kill",
    description: "Stop a background job: SIGTERM to its process group, SIGKILL after 5 seconds if it is still alive.",
    promptSnippet: "Kill a background job",
    parameters: Type.Object({
      id: Type.String({ description: "Job id, e.g. j1" }),
    }),
    async execute(_callId, params) {
      const { id } = params as { id: string };
      const job = resolveJob(id);
      if (!job) {
        return { content: [{ type: "text", text: `Unknown job "${id}". Call job_list to see known jobs.` }], isError: true };
      }
      if (job.status !== "running") {
        return { content: [{ type: "text", text: `${job.id} already ${job.status}.` }], details: { id: job.id, status: job.status } };
      }
      killJob(job);
      return {
        content: [{ type: "text", text: `Sent SIGTERM to ${job.id}${job.pid ? ` (pid ${job.pid})` : ""}; SIGKILL follows in 5s if needed.` }],
        details: { id: job.id, status: job.status },
      };
    },
  });

  // -------- foreground timeout guard --------

  const BASE_FACTORIES: Record<string, (cwd: string) => any> = {
    bash: createBashToolDefinition,
    powershell: createPowerShellToolDefinition,
    read: createReadToolDefinition,
    write: createWriteToolDefinition,
    edit: createEditToolDefinition,
    grep: createGrepToolDefinition,
    find: createFindToolDefinition,
    ls: createLsToolDefinition,
  };

  const baseCache = new Map<string, { cwd: string; def: any }>();

  function baseFor(name: string, cwd: string): any {
    const hit = baseCache.get(name);
    if (hit && hit.cwd === cwd) return hit.def;
    const def = BASE_FACTORIES[name](cwd);
    baseCache.set(name, { cwd, def });
    return def;
  }

  const wrapped = new Set<string>();

  for (const name of Object.keys(BASE_FACTORIES)) {
    // Registering `powershell` off Windows would advertise a tool that cannot run.
    if (name === "powershell" && process.platform !== "win32") continue;
    let probe: any;
    try {
      probe = BASE_FACTORIES[name](process.cwd());
    } catch {
      continue; // powershell on non-Windows, or an api change
    }
    if (!probe?.execute) continue;
    wrapped.add(name);

    const seconds = cfg.timeouts[name] ?? 0;
    const capNote = seconds > 0 ? ` Foreground calls are capped at ${seconds}s; use job_start for longer work.` : "";

    pi.registerTool({
      name,
      label: probe.label ?? name,
      description: `${probe.description}${capNote}`,
      promptSnippet: probe.promptSnippet,
      promptGuidelines: probe.promptGuidelines,
      parameters: probe.parameters,
      prepareArguments: probe.prepareArguments,
      outputSchema: probe.outputSchema,
      executionMode: probe.executionMode,
      async execute(callId: string, params: any, signal: any, onUpdate: any, ctx: any) {
        const limit = cfg.timeouts[name] ?? 0;
        const base = baseFor(name, ctx?.cwd ?? process.cwd());
        if (!limit) return base.execute(callId, params, signal, onUpdate, ctx);

        const isShell = name === "bash" || name === "powershell";
        const input = isShell ? { ...params } : params;
        if (isShell) {
          // Let the shell backend own the kill: it terminates the whole process tree.
          const requested = typeof input.timeout === "number" && input.timeout > 0 ? input.timeout : undefined;
          input.timeout = requested ? Math.min(requested, limit) : limit;
        }

        const controller = new AbortController();
        const onAbort = () => controller.abort();
        if (signal) {
          if (signal.aborted) controller.abort();
          else signal.addEventListener("abort", onAbort, { once: true });
        }

        // Deferred sentinel: aborts the call the moment the cap is hit, so even a
        // tool that ignores its signal gets a deterministic answer.
        let fireTimeout: (value: typeof TIMEOUT) => void = () => {};
        const guard = new Promise<typeof TIMEOUT>((resolve) => {
          fireTimeout = resolve;
        });
        const timer = setTimeout(() => {
          controller.abort();
          fireTimeout(TIMEOUT);
        }, limit * 1000);

        const startedAt = Date.now();
        const run = base.execute(callId, input, controller.signal, onUpdate, ctx);

        try {
          const result = await Promise.race([run, guard]);
          if (result === TIMEOUT) {
            run.catch(() => {});
            return {
              content: [
                {
                  type: "text",
                  text: `${timeoutHint(name, limit, isShell ? input.command : undefined)}\n\n(elapsed ${fmtDuration(Date.now() - startedAt)})`,
                },
              ],
              details: undefined,
              isError: true,
            };
          }
          // The shell backend hit the same cap first and already wrote its own error.
          const text = (result?.content ?? [])
            .map((part: any) => (part?.type === "text" ? part.text : ""))
            .join("\n");
          if (result?.isError && /timed out after .* seconds/i.test(text)) {
            return {
              ...result,
              content: [{ type: "text", text: `${text}\n\n${timeoutHint(name, limit, isShell ? input.command : undefined)}` }],
              isError: true,
            };
          }
          return result;
        } finally {
          clearTimeout(timer);
          if (signal) signal.removeEventListener("abort", onAbort);
        }
      },
    });
  }

  // -------- watchdog for tools we cannot wrap --------

  const watchdogs = new Map<string, { timer: ReturnType<typeof setTimeout>; startedAt: number }>();

  function clearWatchdog(callId: string): void {
    const entry = watchdogs.get(callId);
    if (!entry) return;
    clearTimeout(entry.timer);
    watchdogs.delete(callId);
  }

  pi.on("tool_call", (event, ctx) => {
    const name = event.toolName;
    if (wrapped.has(name) || name.startsWith("job_")) return;
    // An explicit perTool entry overrides the exempt list; otherwise interactive
    // tools (waiting for the user) are skipped entirely.
    if (cfg.watchdog.perTool[name] === undefined && matchesAny(name, cfg.watchdog.exempt)) return;
    const limit = cfg.watchdog.perTool[name] ?? cfg.watchdog.default;
    if (!limit || limit <= 0) return;
    const callId = event.toolCallId;
    clearWatchdog(callId);
    const timer = setTimeout(() => {
      watchdogs.delete(callId);
      const advice = name.startsWith("mcp__")
        ? "Job tools cannot run MCP calls, so narrow the request or check the server."
        : "If it does not return soon, prefer job_start for work like this.";
      const msg = `${name} has been running for ${limit}s (tool call ${callId}). ${advice}`;
      try {
        ctx?.ui?.notify?.(`⚠ ${name} 超过 ${limit}s 仍在运行`, "warning");
      } catch {
        /* headless */
      }
      if (cfg.watchdog.hardAbort) {
        try {
          ctx?.abort?.();
        } catch {
          /* no active turn */
        }
      } else {
        try {
          pi.sendMessage(
            { customType: "async-job", content: `[async-jobs] ${msg}`, display: true, details: { kind: "watchdog" } },
            { deliverAs: "steer", triggerTurn: false },
          );
        } catch {
          /* session shutting down */
        }
      }
    }, limit * 1000);
    timer.unref?.();
    watchdogs.set(callId, { timer, startedAt: Date.now() });
  });

  pi.on("tool_result", (event) => {
    clearWatchdog(event.toolCallId);
  });

  pi.on("agent_end", () => {
    for (const callId of [...watchdogs.keys()]) clearWatchdog(callId);
  });

  // -------- /jobs --------

  pi.registerEntryRenderer("async-jobs-status", (entry: any, { expanded }: any, theme: any) => {
    const data = entry.data as { text: string };
    const text = new Text(theme.fg("dim", data?.text ?? ""));
    return text;
  });

  pi.registerCommand("jobs", {
    description: "后台任务：/jobs 列表 · /jobs log <id> · /jobs kill <id>",
    handler: async (args, ctx) => {
      const [sub, id] = (args ?? "").trim().split(/\s+/);
      let text: string;
      if (sub === "kill" && id) {
        const job = resolveJob(id);
        if (!job) text = `没有找到任务 ${id}`;
        else if (job.status !== "running") text = `${job.id} 已经是 ${job.status}`;
        else {
          killJob(job);
          text = `已向 ${job.id} 发送 SIGTERM`;
        }
      } else if ((sub === "log" || sub === "output") && id) {
        const job = resolveJob(id);
        text = job ? tailFile(job.logPath, 40, 6000) || "(日志为空)" : `没有找到任务 ${id}`;
      } else {
        text = listJobs(true);
      }
      pi.appendEntry("async-jobs-status", { text });
    },
  });

  // -------- config reload --------

  pi.on("session_start", () => {
    cfg = loadConfig();
    STATE.killOnExit = cfg.jobs.killOnExit;
    ensureDir(JOBS_DIR);
    pruneLogs();
  });

  // Jobs do not outlive the session that owns them: /reload, /new, /resume and
  // /fork replace the extension runtime, so a survivor would be unmanageable.
  pi.on("session_shutdown", async () => {
    await shutdownJobs();
  });
}
