import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { type Server, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, expect } from "vitest";
import type { State } from "../src/state.ts";

// Runs the launcher from source, against stand-ins for Docker and Tailscale
// that have nothing to start: what is under test is how it runs, reports and
// stops things.
const cli = resolve(import.meta.dirname, "../src/cli.ts");

// `docker.hook`, shell a test writes, answers or fails calls before the rest.
const docker = `#!/bin/sh
here=$(dirname "$0")
echo "$*" >> "$here/docker.log"
[ -e "$here/docker.hook" ] && . "$here/docker.hook"
case "$*" in
  "info --format "*) echo 28.0.0;;
  "compose version --short") echo 2.39.0;;
esac
exit 0
`;
const tailscale = `#!/bin/sh
if [ "$1" = status ]; then
  echo '{"BackendState":"Running","CertDomains":["test.ts.net"],"Self":{"DNSName":"test.ts.net."}}'
  exit
fi
echo $$ >> "$(dirname "$0")/tailscale.pids"
echo https://test.ts.net
exec sleep 60
`;

/** Holds the stand-ins, their logs and the state; `root` in it is the checkout. */
export let base: string;
export let root: string;
/** Processes to kill after the test, with their groups. */
export const pids: number[] = [];
const started: ChildProcess[] = [];
const servers: Server[] = [];

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "devenv-test-")));
  root = join(base, "project");
  await mkdir(root);
  await writeFile(join(base, "docker"), docker, { mode: 0o755 });
  await writeFile(join(base, "tailscale"), tailscale, { mode: 0o755 });
});

afterEach(async () => {
  // The apps run in process groups of their own, which only the launcher
  // knows: a test that failed early leaves it to stop them.
  for (const child of started.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolveExit) => child.once("exit", resolveExit));
      child.kill("SIGTERM");
      await Promise.race([exited, sleep(15_000)]);
    }
    killGroup(child.pid);
  }
  for (const pid of pids.splice(0)) killGroup(pid);
  for (const server of servers.splice(0)) server.close();
  await rm(base, { recursive: true, force: true });
}, 20_000);

function killGroup(pid: number | undefined) {
  try {
    if (pid) process.kill(-pid, "SIGKILL");
  } catch {}
}

export function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Writes the project's config, `config` being the inside of an object literal. */
export async function configure(config: string, files: Record<string, string> = {}) {
  await writeFile(join(root, "devenv.config.js"), `export default { name: "probe", ${config} };`);
  for (const [name, content] of Object.entries(files)) await writeFile(join(root, name), content);
}

/** Runs `devenv` in the checkout, or next to where it was. */
export function launch(...args: string[]) {
  return launchIn(existsSync(root) ? root : base, ...args);
}

export function launchIn(cwd: string, ...args: string[]) {
  // Nothing of the Docker that whoever runs the tests has chosen.
  const inherited = Object.entries(process.env).filter(([name]) => !name.startsWith("DOCKER_"));
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { main } from ${JSON.stringify(cli)};
main(process.argv.slice(1)).catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});`,
      "--",
      ...args,
    ],
    {
      cwd,
      env: {
        ...Object.fromEntries(inherited),
        PATH: `${base}:${process.env.PATH}`,
        XDG_STATE_HOME: join(base, "state"),
      },
      // Its own group, so the test can clean up whatever is left.
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  started.push(child);
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  const exited = new Promise<number | null>((resolveExit) =>
    child.once("close", (code) => resolveExit(code)),
  );
  return {
    child,
    exited,
    output: () => output,
    async until(text: string, timeout = 10_000) {
      const end = Date.now() + timeout;
      while (!output.includes(text)) {
        if (Date.now() > end) throw new Error(`No "${text}" in:\n${output}`);
        await sleep(50);
      }
    },
  };
}

/** Runs `devenv` to its end, which must be an exit with `code`; gives its output. */
export async function devenv(args: string[], code = 0): Promise<string> {
  const run = launch(...args);
  const exit = await run.exited;
  expect(exit, run.output()).toBe(code);
  return run.output();
}

export async function json(path: string, timeout = 10_000): Promise<Record<string, number>> {
  const end = Date.now() + timeout;
  for (;;) {
    try {
      return JSON.parse(await readFile(path, "utf8"));
    } catch (error) {
      if (Date.now() > end) throw error;
      await sleep(50);
    }
  }
}

/** The PID a process writes to `path`, once it is all there. */
export async function pidIn(path: string): Promise<number> {
  let pid = 0;
  await expect
    .poll(() => (pid = existsSync(path) ? Number(readFileSync(path, "utf8")) : 0), {
      timeout: 10_000,
    })
    .toBeGreaterThan(0);
  return pid;
}

/** The state files, one for each stack. */
export function stateFiles(): string[] {
  return readdirSync(join(base, "state/devenv/stacks")).filter((name) => name.endsWith(".json"));
}

export function state(): State {
  return JSON.parse(readFileSync(join(base, "state/devenv/stacks", stateFiles()[0]!), "utf8"));
}

/** What the stand-ins logged in `name`, by line. */
export function logged(name: "docker.log" | "tailscale.pids" | "ps.log"): string[] {
  const path = join(base, name);
  return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n") : [];
}

export function hookDocker(hook: string): Promise<void> {
  return writeFile(join(base, "docker.hook"), hook);
}

/** A `ps` that runs `script` in place of the real one. */
export function replacePs(script: string): Promise<void> {
  return writeFile(join(base, "ps"), `#!/bin/sh\nhere=$(dirname "$0")\n${script}\n`, {
    mode: 0o755,
  });
}

/** BusyBox's, which knows no `-p`. */
export const busyBoxPs = "echo 'ps: unrecognized option: p' >&2; exit 1";

/** A listener on `port`, or any, closed after the test. */
export async function listen(port = 0): Promise<number> {
  const server = createServer((socket) => socket.destroy());
  servers.push(server);
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(port, "127.0.0.1", resolveListen);
  });
  return (server.address() as { port: number }).port;
}

/** Hook lines that have Compose list `storage`, its port 9000 published on `port`. */
export function publishing(port: number): string {
  const container = {
    Service: "storage",
    Publishers: [{ TargetPort: 9000, PublishedPort: port, Protocol: "tcp" }],
  };
  return `case "$*" in *"ps --format json") echo '${JSON.stringify(container)}';; esac\n`;
}
