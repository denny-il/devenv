import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import {
  base,
  configure,
  devenv,
  hookDocker,
  launch,
  listen,
  logged,
  pidIn,
  pids,
  publishing,
  root,
  running,
  state,
  stateFiles,
} from "./harness.ts";

const compose = `compose: { files: ["compose.yml"], init: ["seed"], serve: { storage: [9000] } }`;
const apps = `apps: { web: { command: "sleep 60" } }`;
const origin = `env: ({ service }) => ({ ORIGIN: service("storage").url(9000) })`;
const services = `case "$*" in *"config --services") echo storage;; esac\n`;
const failing = (call: string) => `case "$*" in *"${call}"*) exit 1;; esac\n`;

test("an up that fails leaves a stack that was up as it was", async () => {
  const port = await listen();
  await hookDocker(services + publishing(port));
  await configure(`${compose}, ${apps}, ${origin}`);
  await devenv(["up"]);
  const run = launch("start");
  await run.until("Started");

  await hookDocker(failing("run --rm") + services + publishing(port));
  await devenv(["up"], 1);
  expect(state()).toMatchObject({ services: { storage: { ports: { 9000: port } } } });
  expect(await devenv(["status"])).toContain(`storage: http://localhost:${port}`);
  expect(await devenv(["run", "--", "printenv", "ORIGIN"])).toBe(`http://localhost:${port}\n`);
  expect(run.child.exitCode).toBeNull();
});

test("an up that moves a served port and then fails stops serving the old one", async () => {
  await hookDocker(services + publishing(await listen()));
  await configure(`${compose}, ${apps}, ${origin}`);
  await devenv(["up"]);
  const run = launch("start", "--tailscale");
  await run.until("storage: https://");

  const now = await listen();
  await hookDocker(failing("run --rm") + services + publishing(now));
  expect(await devenv(["up"], 1)).toContain(`now ${now}) on the port the running`);
  expect(await run.exited).toBe(0);
  expect(logged("tailscale.pids").map(Number).some(running)).toBe(false);
  expect(await devenv(["run", "--", "printenv", "ORIGIN"])).toBe(`http://localhost:${now}\n`);
});

test("a served port that moves is no longer served, though the config has dropped it", async () => {
  await hookDocker(services + publishing(await listen()));
  await configure(`${compose}, ${apps}`);
  await devenv(["up"]);
  const run = launch("start", "--tailscale");
  await run.until("storage: https://");

  await configure(`compose: { files: ["compose.yml"] }, ${apps}`);
  await hookDocker(publishing(await listen()));
  await devenv(["up"]);
  expect(await run.exited).toBe(0);
});

test("up gives up an app port that another process has taken", async () => {
  await configure(
    `apps: { web: { command: "sleep 60" } }, env: ({ url }) => ({ URL: url("web") }), setup: ["printenv URL > url"]`,
  );
  await devenv(["up"]);
  const before = state().apps.web!.ports.http!;
  await devenv(["down"]);
  await listen(before);
  await devenv(["up"]);
  const now = state().apps.web!.ports.http!;
  expect(now).not.toBe(before);
  expect(readFileSync(join(root, "url"), "utf8")).toBe(`http://localhost:${now}\n`);
});

test("stopping up stops the services' jobs with it", async () => {
  await hookDocker(
    `${services}case "$*" in *"run --rm"*) echo $$ > "$here/job"; exec sleep 60;; esac\n`,
  );
  await configure(compose);
  const up = launch("up");
  const job = await pidIn(join(base, "job"));
  pids.push(job);
  up.child.kill("SIGTERM");
  expect(await up.exited).toBe(1);
  expect(up.output()).toContain("Startup stopped (SIGTERM)");
  expect(running(job)).toBe(false);
});

test("up removes the containers of deleted services with their anonymous volumes", async () => {
  await hookDocker(`case "$*" in
  *"--orphans=false") echo kept;;
  "ps --all --quiet --no-trunc "*"oneoff=False") printf 'kept\\ngone\\n';;
esac
`);
  await configure(`compose: { files: ["compose.yml"] }`);
  await devenv(["up"]);
  const calls = logged("docker.log");
  const stop = calls.indexOf("stop gone");
  expect(stop).toBeGreaterThan(0);
  expect(calls[stop + 1]).toBe("rm --volumes gone");
  // Before what replaces it, which may use the same named volume.
  expect(calls.findIndex((call) => call.includes(" up -d "))).toBeGreaterThan(stop);
});

test("a stop while up removes a deleted service lets that finish", async () => {
  await hookDocker(`case "$*" in
  *"oneoff=False") echo gone;;
  "stop gone") touch "$here/stopping"; sleep 0.5;;
esac
`);
  await configure(`compose: { files: ["compose.yml"] }`);
  const up = launch("up");
  await expect.poll(() => existsSync(join(base, "stopping"))).toBe(true);
  // As Ctrl-C at a terminal does, the whole group.
  process.kill(-up.child.pid!, "SIGINT");
  expect(await up.exited).toBe(1);
  const calls = logged("docker.log");
  expect(calls).toContain("rm --volumes gone");
  expect(calls.some((call) => call.includes(" up -d "))).toBe(false);
});

test("down and reset need nothing of the Compose files", async () => {
  await configure(`compose: { files: ["compose.yml"] }`);
  await devenv(["up"]);
  await devenv(["down"]);
  // While they are there they are used to stop, for their `pre_stop` hooks.
  const calls = logged("docker.log");
  const stop = calls.findIndex((call) => /-f compose\.yml .* stop$/.test(call));
  expect(stop).toBeGreaterThan(0);
  expect(calls.findIndex((call) => call.includes(" rm --stop "))).toBeGreaterThan(stop);

  await devenv(["up"]);
  await hookDocker(failing("-f compose.yml"));
  const { project } = state();
  const removal = () => logged("docker.log").findLast((call) => / down /.test(call));
  await devenv(["down"]);
  expect(removal()).toMatch(new RegExp(`--project-name ${project} down --remove-orphans$`));
  expect(state().stopped).toBe(true);
  await devenv(["reset"]);
  expect(removal()).toContain(`--project-name ${project} down --remove-orphans --volumes`);
  expect(stateFiles()).toEqual([]);
});

test("names that `port()` cannot tell apart are refused, except by cleanup", async () => {
  await configure("");
  await devenv(["up"]);
  await configure(`apps: { "my.app": { command: "true" } }`);
  expect(await devenv(["up"], 1)).toContain("App name `my.app` in `apps` must not contain a dot");
  await configure(`apps: { app: { command: "true", ports: { "a.b": {} } } }`);
  expect(await devenv(["start"], 1)).toContain("Port name `a.b`");
  await devenv(["reset"]);
});

test("a stop that fails keeps a stack's data, and fails a test run that is removed", async () => {
  await configure(`compose: { files: ["compose.yml"] }, test: { command: "true" }`);
  await devenv(["up"]);
  // As a `pre_stop` hook that fails has it, with files Compose can read.
  await hookDocker(failing("* stop"));
  for (const command of ["down", "reset"]) {
    expect(await devenv([command], 1)).toContain("Compose could not stop the services of probe");
    expect(state().stopped).toBeUndefined();
  }
  expect(logged("docker.log").some((call) => / (down|rm) /.test(call))).toBe(false);
  await devenv(["test"], 1);
  expect(logged("docker.log").at(-1)).toMatch(/probe-test-.* down /);
});

test("a deleted service that was stopped but not removed is no longer served", async () => {
  await hookDocker(publishing(await listen()));
  await configure(`compose: { files: ["compose.yml"], serve: { storage: [9000] } }`);
  await devenv(["up"]);
  const run = launch("start", "--tailscale");
  await run.until("storage: https://");
  await hookDocker(
    `case "$*" in *"oneoff=False") echo gone;; "rm --volumes gone") exit 1;; esac\n`,
  );
  await devenv(["up"], 1);
  expect(await run.exited).toBe(0);
  expect(state().services).toEqual({});
});

test("a job's container that cannot be removed fails reset, one gone meanwhile does not", async () => {
  await configure(`compose: { files: ["compose.yml"] }`);
  await devenv(["up"]);
  const job = (gone: string) => `case "$*" in
  *"oneoff=True") [ -e "$here/removed" ] || echo job;;
  "rm --force --volumes job") ${gone}; echo denied >&2; exit 1;;
esac
`;
  await hookDocker(job("true"));
  expect(await devenv(["reset"], 1)).toContain("denied");
  expect(state().project).toContain("probe-local-");
  await hookDocker(job('touch "$here/removed"'));
  await devenv(["reset"]);
});
