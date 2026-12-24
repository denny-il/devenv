import { type ChildProcess, type SpawnOptions, spawn } from "node:child_process";
import { constants } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import type { Command } from "./config.ts";

/** How long a stopped process group has to end before it is killed. */
export const stopGrace = 10_000;

export interface RunOptions {
  /** Where it runs: this process's directory unless given. */
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Collects the output instead of passing it through. */
  capture?: boolean;
  /** Rejects when the command fails; on unless turned off. */
  reject?: boolean;
  signal?: AbortSignal;
  detached?: boolean;
}

export interface RunResult {
  code: number;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

export interface Exit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

/** The lines of a command's output that are not blank. */
export function lines(output: string): string[] {
  return output.split("\n").filter((line) => line.trim());
}

// Ctrl-C, a plain `kill`, a closed terminal, and Ctrl-\: left to end this
// process on the spot, that one would leave running whatever was started in
// a process group of its own, with nothing to find it by afterwards.
const stopSignals = ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"] as const;

/**
 * Has `handler` take every signal that asks this process to stop, in place
 * of ending it, until the returned function is called.
 */
export function onStopSignal(handler: (signal: NodeJS.Signals) => void): () => void {
  for (const signal of stopSignals) process.on(signal, handler);
  return () => {
    for (const signal of stopSignals) process.off(signal, handler);
  };
}

export function describeCommand(command: Command): string {
  return typeof command === "string" ? command : command.join(" ");
}

export function spawnCommand(command: Command, options: SpawnOptions): ChildProcess {
  if (typeof command === "string") return spawn(command, { ...options, shell: true });
  const [program, ...args] = command;
  if (program === undefined) throw new Error("A command names a program");
  return spawn(program, args, options);
}

/** How a spawned child ends. Rejects when it could not be started. */
export function exited(child: ChildProcess): Promise<Exit> {
  return new Promise((resolveExit, rejectExit) => {
    child.once("error", rejectExit);
    child.once("close", (code, signal) => resolveExit({ code, signal }));
  });
}

/** Runs a command to its end. */
export function run(command: Command, options: RunOptions = {}): Promise<RunResult> {
  const {
    cwd,
    env = process.env,
    capture = false,
    reject = true,
    signal,
    detached = false,
  } = options;

  return new Promise((resolveRun, rejectRun) => {
    if (signal?.aborted) {
      rejectRun(signal.reason);
      return;
    }
    // An abortable child leads a process group of its own, which an abort
    // interrupts as a whole, as Ctrl-C at a terminal would, and kills if it
    // has not stopped in time; the call settles only once the child has
    // exited, so nothing it starts outlives it.
    const child = spawnCommand(command, {
      cwd,
      env,
      stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit",
      detached: detached || signal !== undefined,
    });
    let escalation: NodeJS.Timeout | undefined;
    let deadline = 0;
    const abort = () => {
      signalGroup(child.pid, "SIGINT");
      deadline = Date.now() + stopGrace;
      escalation = setTimeout(() => signalGroup(child.pid, "SIGKILL"), stopGrace);
    };
    signal?.addEventListener("abort", abort, { once: true });
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });

    child.on("error", (error) => {
      signal?.removeEventListener("abort", abort);
      rejectRun(error);
    });
    child.on("close", (code, exitSignal) => {
      signal?.removeEventListener("abort", abort);
      clearTimeout(escalation);
      const settle = () => {
        if (signal?.aborted) {
          rejectRun(signal.reason);
          return;
        }
        if (reject && code !== 0) {
          rejectRun(
            new Error(`${describeCommand(command)} failed${stderr ? `\n${stderr.trim()}` : ""}`),
          );
          return;
        }
        resolveRun({ code: code ?? 1, signal: exitSignal, stdout, stderr });
      };
      // What it started may outlive it: still stopping after the interrupt,
      // which keeps its grace period, or left running by a command that
      // ended on its own.
      if (signal?.aborted) void settleGroup(child.pid, deadline).then(settle);
      else if (signal) void reapGroup(child.pid).then(settle);
      else settle();
    });
  });
}

/** Sends `signal` to the process group `pid` leads, if it still exists. */
export function signalGroup(pid: number | undefined, signal: NodeJS.Signals | 0): boolean {
  if (pid === undefined) return false;
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Waits for every process in the group `pid` leads to end, and kills those
 * still running at `deadline` (in `Date.now()` time). No further signal is
 * sent before then: a group already told to stop may be cleaning up, such as
 * a server stopping the build it started, and a second signal often means
 * "stop at once".
 */
export async function settleGroup(pid: number | undefined, deadline: number): Promise<void> {
  while (signalGroup(pid, 0)) {
    if (Date.now() >= deadline) {
      signalGroup(pid, "SIGKILL");
      // SIGKILL cannot be ignored, but exits take a moment. Bounded: a
      // zombie nothing reaps would keep the group forever.
      for (let attempt = 0; attempt < 10 && signalGroup(pid, 0); attempt += 1) await sleep(100);
      return;
    }
    await sleep(100);
  }
}

/**
 * Ends the processes left in a child's group, such as servers a suite
 * started: none may outlive the stack they use. They get SIGTERM, then
 * `grace` milliseconds before they are killed.
 */
export async function reapGroup(pid: number | undefined, grace = 5_000): Promise<void> {
  if (!signalGroup(pid, 0)) return;
  signalGroup(pid, "SIGTERM");
  await settleGroup(pid, Date.now() + grace);
}

/**
 * What `ps` prints of process `pid` for `args`, or nothing once it has ended.
 * Throws when `ps` cannot tell: taken for an ended process, a running one
 * would be started again, left behind, or have its stack removed.
 */
export async function inspectProcess(pid: number, args: string[]): Promise<string | undefined> {
  let failure: string;
  try {
    const { code, signal, stdout, stderr } = await run(["ps", ...args, "-p", String(pid)], {
      // The same text for the same process whoever asks, whatever their locale.
      env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
      capture: true,
      reject: false,
    });
    if (code === 0 && stdout.trim()) return stdout.trim();
    // How it answers for a PID no process has; an option it does not know
    // fails with a message.
    if (code === 1 && !signal && !stdout.trim() && !stderr.trim()) return undefined;
    failure = lines(stderr)[0] ?? `it ended with ${signal ?? `exit code ${code}`}`;
  } catch (error) {
    failure = (error as Error).message;
  }
  const remedy = /not permitted|denied|EACCES|EPERM/i.test(failure)
    ? "Allow this command to run `ps`, which a sandbox may forbid."
    : process.platform === "linux"
      ? "devenv needs the `ps` of procps, not BusyBox's. Install the `procps` package."
      : "devenv needs the `ps` that comes with the system.";
  throw new Error(`\`ps\` cannot tell whether process ${pid} is running (${failure}). ${remedy}`);
}

/**
 * When process `pid` started, as `ps` tells it: with a PID, it tells one
 * process from a later one given the same PID. Undefined once the process has
 * ended, a zombie included; throws when `ps` cannot tell.
 */
export async function processStart(pid: number): Promise<string | undefined> {
  const found = await inspectProcess(pid, ["-o", "stat=", "-o", "lstart="]);
  const [, stat, started] = /^(\S+)\s+(.+)$/.exec(found ?? "") ?? [];
  return stat?.startsWith("Z") ? undefined : started;
}

/** The shell's exit status for a child's exit. */
export function exitStatus({ code, signal }: Exit): number {
  if (code !== null) return code;
  return 128 + (signal ? (constants.signals[signal] ?? 0) : 0);
}
