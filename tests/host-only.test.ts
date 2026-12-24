import { type ChildProcess, execFile, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { type Server, createServer } from "node:net";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, test } from "vitest";
import { projectName } from "../src/names.ts";
import { reservePort } from "../src/ports.ts";
import { parseState } from "../src/state.ts";

const execute = promisify(execFile);
const cli = `import { main } from ${JSON.stringify(pathToFileURL(resolve("src/cli.ts")).href)};
main(process.argv.slice(1)).catch(error => { console.error(error.message); process.exitCode = 1; });`;
let home: string;
let root: string;
let env: NodeJS.ProcessEnv;
const children: ChildProcess[] = [];
const listeners: Server[] = [];

beforeEach(() => {
  home = realpathSync(mkdtempSync(resolve(tmpdir(), "devenv-host-only-")));
  root = resolve(home, "project");
  mkdirSync(root);
  const bin = resolve(home, "bin");
  mkdirSync(bin);
  env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, XDG_STATE_HOME: home };
  // A sentinel catches even harmless Docker probes; these tests never use a daemon.
  writeFileSync(
    resolve(bin, "docker"),
    `#!${process.execPath}
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(resolve(home, "docker.log"))}, JSON.stringify(process.argv.slice(2)) + "\\n");
if (!process.env.ALLOW_DOCKER) process.exit(99);
// A daemon that is slow to answer, until the file DOCKER_HOLD names exists.
// Not for ever: a test that fails first never makes it.
if (process.argv[2] === "info" && process.env.DOCKER_HOLD)
  for (let waits = 0; waits < 500 && !fs.existsSync(process.env.DOCKER_HOLD); waits += 1)
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
if (process.env.DOCKER_CWD) fs.appendFileSync(process.env.DOCKER_CWD, process.cwd() + "\\n");
if (process.argv[2] === "info") console.log("26.0.0");
if (process.argv.includes("version")) console.log("2.24.4");
// The services \`compose ps\` lists, for the tests that have any.
if (process.argv.includes("ps") && process.argv.includes("json") && process.env.DOCKER_PS) console.log(process.env.DOCKER_PS);
`,
    { mode: 0o755 },
  );
  writeFileSync(
    resolve(bin, "tailscale"),
    `#!${process.execPath}
const fs = require("node:fs");
if (process.argv[2] === "status") {
  console.log(JSON.stringify({ BackendState: "Running", CertDomains: ["test.ts.net"], Self: { DNSName: "test.ts.net." } }));
} else if (process.argv[3] === "--https=" + process.env.TAILSCALE_TAKEN) {
  console.error("listener already exists for port " + process.env.TAILSCALE_TAKEN);
  process.exitCode = 1;
} else {
  fs.appendFileSync(${JSON.stringify(resolve(home, "tailscale.log"))}, JSON.stringify({ pid: process.pid, args: process.argv.slice(2) }) + "\\n");
  console.log("https://test.ts.net");
  // One that takes a moment to remove its entry once asked to stop.
  if (process.env.TAILSCALE_LINGERS) process.on("SIGTERM", () => setTimeout(() => process.exit(0), 1500));
  setInterval(() => {}, 1000);
}
`,
    { mode: 0o755 },
  );
  writeFileSync(
    resolve(root, "app.mjs"),
    `
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
if (process.env.WORKER_PORT) spawn(process.execPath, ["worker.mjs"], { stdio: "inherit" });
createServer((req, res) => { if (req.url === "/exit") process.exit(7); res.end("ok"); })
  .listen(Number(process.env.PORT), process.env.HOST, () => writeFileSync(process.env.APP + ".json", JSON.stringify(process.env)));
`,
  );
  writeFileSync(
    resolve(root, "worker.mjs"),
    `
import { createServer } from "node:net";
import { writeFileSync } from "node:fs";
createServer(socket => socket.end()).listen(Number(process.env.WORKER_PORT), "127.0.0.1", () => writeFileSync("worker.ready", "ready"));
`,
  );
});

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    const closed = once(child, "close");
    child.kill("SIGTERM");
    await closed;
  }
  for (const listener of listeners.splice(0)) listener.close();
  rmSync(home, { recursive: true, force: true });
});

/** `compose`, and `env` for the project's environment, are config source. */
function config(compose = "", env = ""): void {
  writeFileSync(resolve(root, ".env"), "FROM_DOTENV=loaded\n");
  writeFileSync(
    resolve(root, "devenv.config.js"),
    `export default {
    name: "fixture", ${compose}
    apps: {
      server: { command: [${JSON.stringify(process.execPath)}, "app.mjs"], ports: { http: {}, worker: { internal: true } },
        env: ports => ({ APP: "server", HOST: "127.0.0.1", PORT: ports.http, WORKER_PORT: ports.worker }) },
      web: { command: [${JSON.stringify(process.execPath)}, "app.mjs"],
        env: ports => ({ APP: "web", HOST: "127.0.0.1", PORT: ports.http }) }
    },
    env: ({ root, port, url, project, vars, service }) => ({ COMPOSE_SECRET: vars.SECRET, CONFIG: root + "/config.json", API_ORIGIN: "http://127.0.0.1:" + port("server.http"), WEB_URL: url("web"), STACK: project, ${env} }),
    setup: [[${JSON.stringify(process.execPath)}, "-e", "require('fs').writeFileSync('setup.json', JSON.stringify(process.env))"]],
    info: () => ({ Mode: process.env.MODE || "default" }),
    test: { command: [${JSON.stringify(process.execPath)}, "-e", "require('fs').writeFileSync('test.json', JSON.stringify(process.env)); process.exit(Number(process.argv[1] || 0))"] }
  };`,
  );
}

function command(...args: string[]) {
  return execute(process.execPath, ["--input-type=module", "-e", cli, "--", ...args], {
    cwd: root,
    env,
    timeout: 20_000,
  });
}

function statePath(): string {
  return resolve(home, "devenv/stacks", `${projectName("fixture", root)}.json`);
}
function state() {
  return parseState(readFileSync(statePath(), "utf8"), projectName("fixture", root));
}
function start(...args: string[]) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", cli, "--", ...args], {
    cwd: root,
    env,
  });
  children.push(child);
  let output = "";
  child.stdout!.on("data", (chunk) => {
    output += String(chunk);
  });
  child.stderr!.on("data", (chunk) => {
    output += String(chunk);
  });
  return { child, output: () => output };
}
async function ready() {
  await expect
    .poll(() =>
      ["server.json", "web.json", "worker.ready"].every((file) => existsSync(resolve(root, file))),
    )
    .toBe(true);
}
async function portsAreFree(ports: number[]) {
  for (const port of ports) {
    const reservation = await reservePort(port);
    try {
      expect(reservation.port).toBe(port);
    } finally {
      await reservation.release();
    }
  }
}

test.each(["", "compose: { files: [] },"])(
  "host-only up/status/run/down/reset need no Docker (%s)",
  async (compose) => {
    config(compose);
    expect((await command("status")).stdout).toContain("No stack yet");
    await command("up");
    const first = state();
    expect(first.hostOnly).toBe(true);
    expect(first.services).toEqual({});
    expect(JSON.parse(readFileSync(resolve(root, "setup.json"), "utf8"))).toMatchObject({
      WEB_URL: `http://localhost:${first.apps.web!.ports.http}`,
      FROM_DOTENV: "loaded",
    });
    const status = (await command("status")).stdout;
    expect(status).toContain(`server: http://localhost:${first.apps.server!.ports.http}`);
    expect(status).not.toContain(String(first.apps.server!.ports.worker));
    const run = await command(
      "run",
      "--",
      process.execPath,
      "-e",
      "console.log(JSON.stringify(process.env))",
    );
    expect(JSON.parse(run.stdout)).toMatchObject({
      FROM_DOTENV: "loaded",
      API_ORIGIN: `http://127.0.0.1:${first.apps.server!.ports.http}`,
      CONFIG: `${root}/config.json`,
    });
    expect((await command("list")).stdout).toContain("ready");
    await command("down");
    expect(state().stopped).toBe(true);
    await expect(command("run", "--", process.execPath, "-v")).rejects.toThrow(
      "Run `devenv up` first",
    );
    await command("up");
    expect(state().apps).toEqual(first.apps);
    await command("reset");
    expect(existsSync(statePath())).toBe(false);
    await command("down");
    await command("reset");
    expect(existsSync(resolve(home, "docker.log"))).toBe(false);
  },
);

test.each([false, true])(
  "host-only dev cleans app groups and serving, with tailscale=%s",
  async (tailscale) => {
    config();
    await command("up");
    const earlier = state();
    const dev = start("start", ...(tailscale ? ["--tailscale"] : []));
    await ready();
    const running = state();
    expect(running.apps).toEqual(earlier.apps);
    expect(JSON.parse(readFileSync(resolve(root, "server.json"), "utf8"))).toMatchObject({
      WORKER_PORT: String(running.apps.server!.ports.worker),
      FROM_DOTENV: "loaded",
    });
    const url = `${tailscale ? "https://test.ts.net" : "http://localhost"}:${running.apps.web!.ports.http}`;
    expect(JSON.parse(readFileSync(resolve(root, "web.json"), "utf8")).WEB_URL).toBe(url);
    expect((await command("status")).stdout).toContain(url);
    // `up` while dev owns the sockets must preserve every advertised port and the tailnet.
    await command("up");
    expect(state().apps).toEqual(running.apps);
    expect(state().tailnet).toBe(running.tailnet);
    // Setup reaches the apps on this machine, served or not.
    expect(JSON.parse(readFileSync(resolve(root, "setup.json"), "utf8")).WEB_URL).toBe(
      `http://localhost:${running.apps.web!.ports.http}`,
    );
    const closed = once(dev.child, "close");
    dev.child.kill("SIGTERM");
    expect((await closed)[0]).toBe(0);
    expect(state().tailnet).toBeUndefined();
    await portsAreFree(Object.values(running.apps).flatMap((app) => Object.values(app.ports)));
    if (tailscale) {
      const served = readFileSync(resolve(home, "tailscale.log"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(served.map((entry) => entry.args[1]).sort()).toEqual(
        [
          `--https=${running.apps.server!.ports.http}`,
          `--https=${running.apps.web!.ports.http}`,
        ].sort(),
      );
      for (const { pid } of served) expect(() => process.kill(pid, 0)).toThrow();
    }
    expect(existsSync(resolve(home, "docker.log"))).toBe(false);
  },
);

test("an app failure stops its sibling and descendant with the same exit status", async () => {
  config();
  await command("up");
  const dev = start("start");
  await ready();
  const running = state();
  const closed = once(dev.child, "close");
  await fetch(`http://127.0.0.1:${running.apps.server!.ports.http}/exit`).catch(() => {});
  expect((await closed)[0]).toBe(7);
  await portsAreFree(Object.values(running.apps).flatMap((app) => Object.values(app.ports)));
});

test("stop and status find this worktree's running start", async () => {
  config();
  expect((await command("stop")).stdout).toContain(
    "No `devenv start` is running for this worktree",
  );
  await expect(command("start")).rejects.toThrow("The stack is not up: run `devenv up` first");
  await command("up");
  const first = start("start");
  await ready();
  const { pid } = first.child;
  expect(first.output()).toContain(`Stack ${projectName("fixture", root)} (pid ${pid})`);
  expect((await command("status")).stdout).toContain(
    `\`devenv start\` is running the apps (pid ${pid})`,
  );
  await expect(command("start")).rejects.toThrow(`already running this stack (pid ${pid})`);
  await expect(command("restart")).rejects.toThrow(
    "`devenv restart` is gone: run `devenv stop`, then `devenv start`",
  );

  const ports = state().apps;
  const closed = once(first.child, "close");
  const stopped = (await command("stop")).stdout;
  expect(stopped).toContain(`Stopping \`devenv start\` (pid ${pid})`);
  expect(stopped.trimEnd().split("\n").at(-1)).toBe(`Stopped \`devenv start\` (pid ${pid})`);
  expect((await closed)[0]).toBe(0);
  expect(first.output().trimEnd().split("\n").at(-1)).toBe("Stopped (SIGINT): server, web");
  expect(state().launcher).toBeUndefined();
  expect((await command("status")).stdout).toContain("No `devenv start` is running");
  await portsAreFree(Object.values(ports).flatMap((app) => Object.values(app.ports)));

  // Started again on the same ports.
  for (const file of ["server.json", "web.json", "worker.ready"]) rmSync(resolve(root, file));
  const second = start("start");
  await ready();
  expect(state().apps).toEqual(ports);
  expect(state().launcher?.pid).toBe(second.child.pid);
});

test.each(["down", "reset"])("%s stops a running start first", async (name) => {
  config();
  await command("up");
  const dev = start("start", "--tailscale");
  await ready();
  const closed = once(dev.child, "close");
  const output = (await command(name)).stdout;
  expect(output).toContain(`Stopped \`devenv start\` (pid ${dev.child.pid})`);
  expect((await closed)[0]).toBe(0);
  if (name === "reset") expect(existsSync(statePath())).toBe(false);
  else {
    expect(state()).toMatchObject({ stopped: true });
    expect(state().launcher).toBeUndefined();
    expect(state().tailnet).toBeUndefined();
  }
});

test("what a start that was killed outright recorded is not taken for the stack's", async () => {
  config();
  await command("up");
  const { apps } = state();
  // As a `start --tailscale` leaves the state when it cannot remove its
  // launcher and tailnet name: the PID is of a process that has ended.
  const { pid } = spawnSync(process.execPath, ["-e", ""]);
  const launcher = { pid, started: "Thu Jan  1 00:00:00 1970" };
  writeFileSync(statePath(), JSON.stringify({ ...state(), tailnet: "test.ts.net", launcher }));

  const local = `http://localhost:${apps.web!.ports.http}`;
  const status = (await command("status")).stdout;
  expect(status).toContain("No `devenv start` is running");
  expect(status).toContain(`web: ${local}`);
  const run = await command("run", "--", process.execPath, "-p", "process.env.WEB_URL");
  expect(run.stdout.trim()).toBe(local);
});

test("start runs only the apps: the services and setup are up's", async () => {
  config('compose: { files: ["compose.yml"] },');
  env.ALLOW_DOCKER = "1";
  await command("up");
  expect(existsSync(resolve(root, "setup.json"))).toBe(true);
  const { services, apps } = state();
  rmSync(resolve(root, "setup.json"));
  rmSync(resolve(home, "docker.log"));

  const dev = start("start");
  await ready();
  expect(state()).toMatchObject({ services, apps, launcher: { pid: dev.child.pid } });
  expect(existsSync(resolve(root, "setup.json"))).toBe(false);
  expect(existsSync(resolve(home, "docker.log"))).toBe(false);

  const closed = once(dev.child, "close");
  await command("stop");
  await closed;
  // Neither does stopping it touch the services.
  expect(existsSync(resolve(home, "docker.log"))).toBe(false);
  await command("down");
  await expect(command("start")).rejects.toThrow("The stack is not up: run `devenv up` first");
});

test("status shows the info lines of the running start, not its own", async () => {
  config();
  await command("up");
  env.MODE = "watch";
  const run = start("start");
  await ready();
  await expect.poll(run.output).toContain("Mode: watch");
  delete env.MODE;
  // Recorded just after it is printed.
  await expect.poll(async () => (await command("status")).stdout).toContain("Mode: watch");

  const closed = once(run.child, "close");
  await command("stop");
  await closed;
  expect((await command("status")).stdout).toContain("Mode: default");
});

test("stopping up stops its setup step's process group", async () => {
  writeFileSync(
    resolve(root, "devenv.config.js"),
    `export default { name: "fixture", setup: [[${JSON.stringify(process.execPath)}, "-e", "require('fs').writeFileSync('setup.pid', String(process.pid)); setInterval(() => {}, 1000)"]] };`,
  );
  const up = start("up");
  await expect.poll(() => existsSync(resolve(root, "setup.pid"))).toBe(true);
  const pid = Number(readFileSync(resolve(root, "setup.pid"), "utf8"));
  const closed = once(up.child, "close");
  up.child.kill("SIGTERM");
  expect((await closed)[0]).toBe(1);
  expect(up.output()).toContain("Setup stopped (SIGTERM)");
  expect(() => process.kill(pid, 0)).toThrow();
});

test("host-only test uses a fresh context, propagates failure, and leaves dev state alone", async () => {
  config();
  await command("up");
  const before = readFileSync(statePath(), "utf8");
  await command("test");
  const tested = JSON.parse(readFileSync(resolve(root, "test.json"), "utf8"));
  expect(tested.STACK).toContain("fixture-test-");
  expect(tested.FROM_DOTENV).toBe("loaded");
  await expect(command("test", "--", "3")).rejects.toMatchObject({ code: 3 });
  expect(readFileSync(statePath(), "utf8")).toBe(before);
  expect(existsSync(resolve(home, "docker.log"))).toBe(false);
});

test("host-only prune removes orphan state without Docker", async () => {
  config();
  await command("up");
  const path = statePath();
  rmSync(root, { recursive: true });
  root = home;
  await command("prune", "--yes");
  expect(existsSync(path)).toBe(false);
  expect(existsSync(resolve(home, "docker.log"))).toBe(false);
});

test("Compose lifecycle and legacy cleanup still use Docker after the config drops Compose", async () => {
  config('compose: { files: ["compose.yml"], env: { LOGIN: "original" } },');
  env.ALLOW_DOCKER = "1";
  await command("up");
  expect(state().hostOnly).toBeUndefined();
  expect(state().composeEnv).toEqual({ LOGIN: "original" });
  await command("status");
  await command("down");
  config();
  await expect(command("up")).rejects.toThrow("reset");
  await command("reset");
  const calls: string[][] = readFileSync(resolve(home, "docker.log"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(
    calls.some(
      (args) => args.includes("up") && args.includes("--wait") && args.includes("compose.yml"),
    ),
  ).toBe(true);
  expect(calls.some((args) => args.includes("ps"))).toBe(true);
  expect(
    calls.some(
      (args) => args.includes("down") && args.includes("--volumes") && !args.includes("-f"),
    ),
  ).toBe(true);
  rmSync(resolve(home, "docker.log"));
  delete env.ALLOW_DOCKER;
  await command("up");
  expect(state().hostOnly).toBe(true);
  expect(existsSync(resolve(home, "docker.log"))).toBe(false);
});

test("adding Compose to a host-only stack records its credentials and restores Docker cleanup", async () => {
  config();
  await command("up");
  const ports = state().apps;
  config('compose: { files: ["compose.yml"], env: { LOGIN: "new-database" } },');
  env.ALLOW_DOCKER = "1";
  await command("up");
  expect(state().hostOnly).toBeUndefined();
  expect(state().composeEnv).toEqual({ LOGIN: "new-database" });
  expect(state().apps).toEqual(ports);
  config('compose: { files: ["compose.yml"], env: { LOGIN: "changed" } },');
  expect((await command("up")).stderr).toContain("differs from what this stack was created with");
  expect(state().composeEnv).toEqual({ LOGIN: "new-database" });
  // Even after the config disappears, down keeps volumes and reset removes them.
  config();
  await command("down");
  const calls: string[][] = readFileSync(resolve(home, "docker.log"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const lastDown = calls.filter((args) => args.includes("down")).at(-1)!;
  expect(lastDown).not.toContain("--volumes");
  expect(lastDown).not.toContain("-f");
  await command("reset");
  expect(existsSync(statePath())).toBe(false);
});

test("reset warns about ambiguous damaged state when Docker is unavailable", async () => {
  config();
  await command("up");
  writeFileSync(statePath(), "{broken");
  await expect(command("up")).rejects.toThrow("Cannot read");
  const reset = await command("reset");
  expect(reset.stderr).toContain(
    `Docker cleanup for project ${projectName("fixture", root)} was skipped`,
  );
  expect(reset.stderr).toContain("Containers and volumes may remain");
  expect(existsSync(statePath())).toBe(false);
});

test("adding Compose tests to a host-only stack retains Docker cleanup if the config is removed", async () => {
  config();
  await command("up");
  config('compose: { files: [], test: ["compose.test.yml"], env: { LOGIN: "new-database" } },');
  env.ALLOW_DOCKER = "1";
  await command("test");
  expect(state().hostOnly).toBeUndefined();
  expect(state().composeEnv).toEqual({ LOGIN: "new-database" });
  config();
  rmSync(resolve(home, "docker.log"));
  delete env.ALLOW_DOCKER;
  await command("up");
  expect(state().devHostOnly).toBe(true);
  expect(state().hostOnly).toBeUndefined();
  expect((await command("status")).stdout).not.toContain("run `devenv reset`");
  await command("down");
  expect(state().stopped).toBe(true);
  expect(existsSync(resolve(home, "docker.log"))).toBe(false);
  env.ALLOW_DOCKER = "1";
  await command("reset");
  const calls: string[][] = readFileSync(resolve(home, "docker.log"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(calls.some((args) => args.includes("down") && args.includes("--volumes"))).toBe(true);
});

test("damaged Compose state is cleaned by name after Compose is removed from config", async () => {
  config('compose: { files: ["compose.yml"] },');
  env.ALLOW_DOCKER = "1";
  await command("up");
  writeFileSync(statePath(), "{broken");
  config();
  rmSync(resolve(home, "docker.log"));
  await command("reset");
  const calls: string[][] = readFileSync(resolve(home, "docker.log"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(
    calls.some(
      (args) => args.includes("down") && args.includes("--volumes") && !args.includes("-f"),
    ),
  ).toBe(true);
  expect(calls.some((args) => args.includes("volume") && args.includes("ls"))).toBe(true);
  expect(existsSync(statePath())).toBe(false);
});

test("test-only Compose configs keep dev/up/status/list/down independent of Docker", async () => {
  config('compose: { files: [], test: ["compose.test.yml"] },');
  await command("up");
  expect(state().devHostOnly).toBe(true);
  expect(state().hostOnly).toBeUndefined();
  expect((await command("status")).stdout).toContain("http://localhost:");
  expect((await command("list")).stdout).toContain("ready");
  const dev = start("start");
  await ready();
  const closed = once(dev.child, "close");
  dev.child.kill("SIGTERM");
  expect((await closed)[0]).toBe(0);
  await command("down");
  expect(state().stopped).toBe(true);
  expect((await command("list")).stdout).toContain("stopped");
  expect(existsSync(resolve(home, "docker.log"))).toBe(false);
  // Reset still owns the throwaway test resources, including abandoned runs.
  env.ALLOW_DOCKER = "1";
  await command("reset");
  expect(existsSync(statePath())).toBe(false);
});

test("a dev-only Compose overlay does not make the test command require Docker", async () => {
  config('compose: { files: [], dev: ["compose.dev.yml"] },');
  env.ALLOW_DOCKER = "1";
  await command("up");
  expect(state().devHostOnly).toBeUndefined();
  rmSync(resolve(home, "docker.log"));
  delete env.ALLOW_DOCKER;
  await command("test");
  expect(existsSync(resolve(home, "docker.log"))).toBe(false);
});

test("removing dev Compose files requires cleanup even when test Compose files remain", async () => {
  config('compose: { files: ["compose.yml"] },');
  env.ALLOW_DOCKER = "1";
  await command("up");
  config('compose: { files: [], test: ["compose.test.yml"] },');
  expect((await command("status")).stdout).toContain("run `devenv reset`");
  await expect(command("up")).rejects.toThrow("reset");
  expect(state().devHostOnly).toBeUndefined();
});

test("Tailscale teardown preserves Docker cleanup recorded by a concurrent test run", async () => {
  config();
  await command("up");
  const dev = start("start", "--tailscale");
  await ready();
  config('compose: { files: [], test: ["compose.test.yml"] },');
  env.ALLOW_DOCKER = "1";
  await command("test");
  expect(state().devHostOnly).toBe(true);
  const closed = once(dev.child, "close");
  dev.child.kill("SIGTERM");
  expect((await closed)[0]).toBe(0);
  expect(state().tailnet).toBeUndefined();
  expect(state().hostOnly).toBeUndefined();
  expect(state().devHostOnly).toBe(true);
});

test.each(["", ', test: ["compose.test.yml"]'])(
  "volume-free dev stacks refresh variables before first Compose startup (%s)",
  async (overlay) => {
    config(`compose: { files: [], env: { SECRET: "a" }${overlay} },`);
    await command("up");
    config(`compose: { files: [], env: { SECRET: "b" }${overlay} },`);
    expect((await command("up")).stderr).not.toContain(
      "differs from what this stack was created with",
    );
    expect(state().composeEnv).toEqual({ SECRET: "b" });
    const result = await command(
      "run",
      "--",
      process.execPath,
      "-e",
      "console.log(process.env.COMPOSE_SECRET)",
    );
    expect(result.stdout.trim()).toBe("b");
    expect(existsSync(resolve(home, "docker.log"))).toBe(false);
    // The first real dev volumes must use current values, then retain them.
    env.ALLOW_DOCKER = "1";
    config('compose: { files: ["compose.yml"], env: { SECRET: "c" } },');
    expect((await command("up")).stderr).not.toContain(
      "differs from what this stack was created with",
    );
    expect(state().composeEnv).toEqual({ SECRET: "c" });
    expect(state().hostOnly).toBeUndefined();
    expect(state().devHostOnly).toBeUndefined();
    config('compose: { files: ["compose.yml"], env: { SECRET: "d" } },');
    expect((await command("up")).stderr).toContain("differs from what this stack was created with");
    expect(state().composeEnv).toEqual({ SECRET: "c" });
  },
);

/** A Compose service whose port 9000 Docker has published on a loopback port. */
async function publishStorage(): Promise<number> {
  const listener = createServer((socket) => socket.destroy());
  listeners.push(listener);
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const { port } = listener.address() as { port: number };
  env.ALLOW_DOCKER = "1";
  env.DOCKER_PS = JSON.stringify({
    Service: "storage",
    Publishers: [{ TargetPort: 9000, PublishedPort: port, Protocol: "tcp" }],
  });
  return port;
}

const storage = [
  'compose: { files: ["compose.yml"], serve: { storage: [9000] } },',
  'STORAGE_URL: service("storage").url(9000)',
] as const;

function tailscaleLog(): { pid: number; args: string[] }[] {
  return readFileSync(resolve(home, "tailscale.log"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

test("a service port in compose.serve is served with the apps, and has their kind of origin", async () => {
  config(...storage);
  const port = await publishStorage();
  const local = `http://localhost:${port}`;
  const tailnet = `https://test.ts.net:${port}`;
  await command("up");
  expect(JSON.parse(readFileSync(resolve(root, "setup.json"), "utf8")).STORAGE_URL).toBe(local);
  expect((await command("status")).stdout).toContain(`storage: ${local}`);

  const dev = start("start", "--tailscale");
  await ready();
  const running = state();
  // Under the number of its loopback port, like the app ports before it.
  expect(tailscaleLog().map(({ args }) => args.slice(1))).toEqual(
    [running.apps.server!.ports.http, running.apps.web!.ports.http, port].map((each) => [
      `--https=${each}`,
      `http://127.0.0.1:${each}`,
    ]),
  );
  expect(JSON.parse(readFileSync(resolve(root, "web.json"), "utf8")).STORAGE_URL).toBe(tailnet);
  await expect.poll(dev.output).toContain(`storage: ${tailnet}`);
  expect((await command("status")).stdout).toContain(`storage: ${tailnet}`);
  const run = await command("run", "--", process.execPath, "-p", "process.env.STORAGE_URL");
  expect(run.stdout.trim()).toBe(tailnet);
  // Setup and the tests reach the service on this machine.
  await command("up");
  expect(JSON.parse(readFileSync(resolve(root, "setup.json"), "utf8")).STORAGE_URL).toBe(local);
  await command("test");
  expect(JSON.parse(readFileSync(resolve(root, "test.json"), "utf8")).STORAGE_URL).toBe(local);

  const closed = once(dev.child, "close");
  await command("stop");
  expect((await closed)[0]).toBe(0);
  for (const { pid } of tailscaleLog()) expect(() => process.kill(pid, 0)).toThrow();
  expect((await command("status")).stdout).toContain(`storage: ${local}`);
});

test("without --tailscale a service port in compose.serve is not served", async () => {
  config(...storage);
  const port = await publishStorage();
  await command("up");
  const dev = start("start");
  await ready();
  await expect.poll(dev.output).toContain(`storage: http://localhost:${port}`);
  expect(JSON.parse(readFileSync(resolve(root, "web.json"), "utf8")).STORAGE_URL).toBe(
    `http://localhost:${port}`,
  );
  expect(existsSync(resolve(home, "tailscale.log"))).toBe(false);
});

test("a service port that cannot be served fails the start before any app runs", async () => {
  config(...storage);
  env.TAILSCALE_TAKEN = String(await publishStorage());
  await command("up");
  await expect(command("start", "--tailscale")).rejects.toThrow(
    `Port ${env.TAILSCALE_TAKEN} is already served under this machine's tailnet name`,
  );
  expect(existsSync(resolve(root, "web.json"))).toBe(false);
  // The app ports served before it are let go.
  for (const { pid } of tailscaleLog()) expect(() => process.kill(pid, 0)).toThrow();
  expect(state().tailnet).toBeUndefined();
});

test("up stops a start --tailscale whose served service port Docker has moved", async () => {
  config(...storage);
  const before = await publishStorage();
  await command("up");
  const dev = start("start", "--tailscale");
  await ready();
  // An `up` that leaves the port where it is leaves the apps running.
  await command("up");
  expect(dev.child.exitCode).toBeNull();

  const closed = once(dev.child, "close");
  const after = await publishStorage();
  const up = await command("up");
  expect(up.stderr).toContain(
    `Docker no longer publishes storage port 9000 (${before}, now ${after}) on the port the running \`devenv start --tailscale\` serves`,
  );
  expect((await closed)[0]).toBe(0);
  for (const { pid } of tailscaleLog()) expect(() => process.kill(pid, 0)).toThrow();
  expect(state()).toMatchObject({ services: { storage: { ports: { 9000: after } } } });
  expect(state().tailnet).toBeUndefined();
  expect(state().launcher).toBeUndefined();
});

test("up moves a served service port under a start without --tailscale, which keeps running", async () => {
  config(...storage);
  await publishStorage();
  await command("up");
  const dev = start("start");
  await ready();
  await publishStorage();
  await command("up");
  expect(dev.child.exitCode).toBeNull();
  expect(state().launcher?.pid).toBe(dev.child.pid);
});

test("up keeps the app ports a start recorded while up was waiting for Docker", async () => {
  config('compose: { files: ["compose.yml"] },');
  env.ALLOW_DOCKER = "1";
  await command("up");
  const before = state();
  rmSync(resolve(home, "docker.log"));
  env.DOCKER_HOLD = resolve(home, "docker.answers");
  const up = start("up");
  const closed = once(up.child, "close");
  await expect.poll(() => existsSync(resolve(home, "docker.log"))).toBe(true);

  // Force a real start to move its port while up is still waiting on the daemon.
  const taken = await reservePort(before.apps.web!.ports.http);
  try {
    const dev = start("start");
    await ready();
    const running = state();
    expect(running.apps.web!.ports.http).not.toBe(before.apps.web!.ports.http);
    expect(running.launcher?.pid).toBe(dev.child.pid);

    writeFileSync(env.DOCKER_HOLD, "");
    expect((await closed)[0], up.output()).toBe(0);
    expect(state().apps).toEqual(running.apps);
    expect(state().launcher?.pid).toBe(dev.child.pid);
  } finally {
    await taken.release();
  }
});

test("Docker is asked from the project root, wherever in the project the command runs", async () => {
  config('compose: { files: ["compose.yml"] },');
  env.ALLOW_DOCKER = "1";
  env.DOCKER_CWD = resolve(home, "docker.cwd");
  mkdirSync(resolve(root, "apps/web"), { recursive: true });
  await execute(process.execPath, ["--input-type=module", "-e", cli, "--", "up"], {
    cwd: resolve(root, "apps/web"),
    env,
  });
  // What the root `.env` names by a relative path, a Docker config say, must
  // be the same for the checks as for Compose.
  const asked = new Set(readFileSync(env.DOCKER_CWD, "utf8").trim().split("\n"));
  expect([...asked]).toEqual([root]);
});

test("tailnet serve asked to stop twice still waits for its entries to go", async () => {
  env.TAILSCALE_LINGERS = "1";
  const serving = start("tailnet", "serve", "4000");
  await expect.poll(serving.output).toContain("https://test.ts.net:4000");
  const closed = once(serving.child, "close");
  serving.child.kill("SIGINT");
  // Apart, or the two would reach it as one.
  await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  serving.child.kill("SIGINT");
  expect(await closed).toEqual([0, null]);
  for (const { pid } of tailscaleLog()) expect(() => process.kill(pid, 0)).toThrow();
});

test("tailnet info takes only --json", async () => {
  expect(JSON.parse((await command("tailnet", "info", "--json")).stdout)).toEqual({
    host: "test.ts.net",
    problems: [],
  });
  await expect(command("tailnet", "info", "--jsn")).rejects.toThrow("takes only `--json`");
});

test("a service or port that compose.serve names and the stack lacks fails up", async () => {
  await publishStorage();
  config('compose: { files: ["compose.yml"], serve: { storage: [9001] } },');
  await expect(command("up")).rejects.toThrow(
    "`compose.serve`: Service `storage` publishes no port 9001",
  );
  config('compose: { files: ["compose.yml"], serve: { cache: [6379] } },');
  await expect(command("up")).rejects.toThrow(
    "`compose.serve`: No running service `cache`; there are: storage",
  );
});
