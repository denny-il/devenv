import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { processStart } from "../src/process.ts";
import { claimStart } from "../src/state.ts";
import {
  base,
  busyBoxPs,
  configure,
  devenv,
  hookDocker,
  json,
  launch,
  listen,
  logged,
  pids,
  publishing,
  replacePs,
  root,
  running,
  state,
} from "./harness.ts";

afterEach(() => vi.unstubAllEnvs());

/** A project whose config is `config`, a JavaScript object literal, brought up. */
async function project(config: string, files: Record<string, string> = {}, compose = "") {
  await configure(`compose: { files: ["compose.yml"], ${compose} }, ${config}`, files);
  await devenv(["up"]);
}

// Like a build-then-serve tool: a helper in a process group of its own
// that ignores SIGTERM, which the server stops itself on SIGINT, taking
// longer than the five seconds the launcher once gave a group after its
// command exited.
const cleaningServer = `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const helper = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
let signals = 0;
writeFileSync("pids.json", JSON.stringify({ server: process.pid, helper: helper.pid }));
process.on("SIGINT", () => {
  signals += 1;
  writeFileSync("signals.json", JSON.stringify({ signals }));
  if (signals > 1) return;
  process.kill(-helper.pid, "SIGTERM");
  setTimeout(() => { process.kill(-helper.pid, "SIGKILL"); process.exit(0); }, 6000);
});
setInterval(() => {}, 1000);
`;

test("an app's group keeps the whole grace period after its shell exits, with one signal", async () => {
  await project(`apps: { api: { command: "node server.mjs" } }`, {
    "server.mjs": cleaningServer,
  });
  const run = launch("start");
  const { helper } = await json(join(root, "pids.json"));
  pids.push(helper!);
  const signaled = Date.now();
  run.child.kill("SIGTERM");

  expect(await run.exited).toBe(0);
  expect(Date.now() - signaled).toBeGreaterThanOrEqual(5_500);
  expect(running(helper!)).toBe(false);
  // SIGINT whatever stopped the launcher, as package script runners report
  // an app that SIGTERM ended as a failure.
  expect(await json(join(root, "signals.json"))).toEqual({ signals: 1 });
  expect(run.output().trimEnd().split("\n").at(-1)).toBe("Stopped (SIGTERM): api");
}, 20_000);

test("what ignores the stop is killed once the grace period is over", async () => {
  await project(`apps: { api: { command: "node stubborn.mjs" } }`, {
    "stubborn.mjs": `import { writeFileSync } from "node:fs";
process.on("SIGINT", () => {});
writeFileSync("pids.json", JSON.stringify({ server: process.pid }));
setInterval(() => {}, 1000);`,
  });
  const run = launch("start");
  const { server } = await json(join(root, "pids.json"));
  const signaled = Date.now();
  run.child.kill("SIGTERM");

  expect(await run.exited).toBe(0);
  expect(Date.now() - signaled).toBeGreaterThanOrEqual(9_500);
  expect(running(server!)).toBe(false);
}, 20_000);

test("Ctrl-\\ stops the apps too, rather than ending the launcher and leaving them", async () => {
  await project(`apps: { api: { command: "node server.mjs" } }`, {
    "server.mjs": `import { writeFileSync } from "node:fs";
writeFileSync("pids.json", JSON.stringify({ server: process.pid }));
setInterval(() => {}, 1000);`,
  });
  const run = launch("start");
  const { server } = await json(join(root, "pids.json"));
  pids.push(server!);
  run.child.kill("SIGQUIT");

  expect(await run.exited).toBe(0);
  expect(running(server!)).toBe(false);
  // Its last words may come after its exit.
  await run.until("Stopped (SIGQUIT): api");
});

// Builds for a second, then serves `/health`.
const slowServer = `
import { createServer } from "node:http";
setTimeout(() => {
  createServer((req, res) => {
    res.statusCode = req.url === "/health" ? 200 : 404;
    res.end();
  }).listen(Number(process.env.PORT), "127.0.0.1");
}, 1000);
`;

test("the URLs come once the apps with a readiness check answer", async () => {
  await project(
    `apps: {
      api: { command: "node slow.mjs", ready: { path: "/health" }, env: (ports) => ({ PORT: ports.http }) },
      worker: { command: "node -e 'setInterval(() => {}, 1000)'" },
    }`,
    { "slow.mjs": slowServer },
  );
  const run = launch("start");
  await run.until("Waiting for api to be ready");
  expect(run.output()).not.toMatch(/api: http/);
  await run.until("worker: http://localhost:");
  const output = run.output();
  expect(output).toMatch(
    /Ready: api\nStarted, without a readiness check: worker\napi: http:\/\/localhost:\d+\n/,
  );
  run.child.kill("SIGTERM");
  expect(await run.exited).toBe(0);
}, 20_000);

test("an app that exits before it is ready fails the start", async () => {
  await project(`apps: { api: { command: "node -e 'process.exit(0)'", ready: true } }`);
  const run = launch("start");
  expect(await run.exited).toBe(1);
  expect(run.output()).toContain(
    "api exited before it was ready (exit code 0); stopping the stack",
  );
  expect(run.output()).not.toContain("http://");
});

test("an app that is not ready in time stops the stack", async () => {
  await project(
    `apps: { api: { command: "node -e 'setInterval(() => {}, 1000)'", ready: { timeout: 1 } } }`,
  );
  const run = launch("start");
  expect(await run.exited).toBe(1);
  expect(run.output()).toMatch(
    /api was not ready within 1 second: at 127\.0\.0\.1:\d+, nothing answered; stopped the stack/,
  );
  expect(run.output()).not.toContain("http://");
}, 20_000);

test("a stop while waiting for readiness reports nothing as ready", async () => {
  await project(`apps: { api: { command: "node -e 'setInterval(() => {}, 1000)'", ready: true } }`);
  const run = launch("start");
  await run.until("Waiting for api to be ready");
  run.child.kill("SIGINT");
  expect(await run.exited).toBe(0);
  expect(run.output()).not.toMatch(/Ready|http:\/\//);
});

test("a readiness check on a port the app lacks fails before anything starts", async () => {
  await project(
    `apps: { api: { command: "node -e 'require(\\"fs\\").writeFileSync(\\"ran\\", \\"\\")'", ports: { a: {}, b: {} }, ready: { port: "c" } } }`,
  );
  const run = launch("start");
  expect(await run.exited).toBe(1);
  expect(run.output()).toContain("`api`'s readiness check: `api` has no port `c`; it has: a, b");
  await expect(readFile(join(root, "ran"))).rejects.toThrow();
});

test("a readiness path that is no URL path fails before anything starts", async () => {
  await project(
    `apps: { api: { command: "touch ran", ready: { path: "/a b" } }, web: { command: "touch ran" } }`,
  );
  expect(await devenv(["start"], 1)).toContain(
    '`api`\'s `ready.path` must be percent-encoded, as in a URL: "/a b"',
  );
  await expect(readFile(join(root, "ran"))).rejects.toThrow();
});

test("an app whose program is missing is never reported as started", async () => {
  await project(`apps: { api: { command: ["devenv-no-such-program"] } }`);
  const output = await devenv(["start"], 1);
  expect(output).toContain("api failed to start: spawn devenv-no-such-program ENOENT");
  expect(output).not.toMatch(/Started|http:/);
});

test("start refuses to run where `ps` could not find it again", async () => {
  await project(`apps: { api: { command: "touch ran" } }`);
  await replacePs(busyBoxPs);
  expect(await devenv(["start"], 1)).toMatch(/`ps` cannot tell .*unrecognized option/);
  await expect(readFile(join(root, "ran"))).rejects.toThrow();
});

test("start does not record itself while another start is doing so", async () => {
  await project(`apps: { api: { command: "sleep 60" } }`);
  vi.stubEnv("XDG_STATE_HOME", join(base, "state"));
  // This process stands for the other `start`, stopped halfway.
  const started = (await processStart(process.pid))!;
  const claim = await claimStart(state().project, { pid: process.pid, started });
  await replacePs('echo "$*" >> "$here/ps.log"; PATH=${PATH#*:}; exec ps "$@"');
  const run = launch("start");
  // Looked at a second time only after stepping back for it.
  const looks = () => logged("ps.log").filter((call) => call.endsWith(`-p ${process.pid}`));
  await expect.poll(() => looks().length, { timeout: 10_000 }).toBeGreaterThan(1);
  expect(state().launcher).toBeUndefined();
  await claim.remove();
  await run.until("Started");
  expect(state().launcher?.pid).toBe(run.child.pid);
});

test("where `ps` is forbidden a running start is used as recorded, but not stopped", async () => {
  await hookDocker(publishing(await listen()));
  await project(
    `apps: { web: { command: "sleep 60" } }, env: ({ url }) => ({ URL: url("web") })`,
    {},
    "serve: { storage: [9000] }",
  );
  const run = launch("start", "--tailscale");
  await run.until("storage: https://");
  const before = state();
  const url = `https://test.ts.net:${before.apps.web!.ports.http}`;
  // Not looked at either, or this would have it moved.
  await listen(before.apps.web!.ports.http);

  await replacePs("echo 'ps: Operation not permitted' >&2; exit 1");
  expect(await devenv(["run", "--", "printenv", "URL"])).toContain(`${url}\n`);
  const status = await devenv(["status"]);
  expect(status).toContain(`was recorded running the apps (pid ${run.child.pid}, unverified)`);
  expect(status).toContain(`web: ${url}`);
  await devenv(["up"]);
  expect(state()).toEqual(before);

  // What would signal it needs to know that it is still the one recorded.
  for (const command of ["start", "stop", "down", "reset"])
    expect(await devenv([command], 1)).toContain("Allow this command to run `ps`");
  await hookDocker(publishing(await listen()));
  expect(await devenv(["up"], 1)).toContain("and it could not be stopped");
  expect(run.child.exitCode).toBeNull();

  await rm(join(base, "ps"));
  await devenv(["stop"]);
  expect(await run.exited).toBe(0);
});
