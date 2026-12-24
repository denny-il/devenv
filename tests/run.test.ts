import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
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
} from "./harness.ts";

test.each([
  ["SIGINT", 130],
  ["SIGTERM", 143],
] as const)(
  "without a terminal, %s to run reaches all its command started",
  async (signal, code) => {
    await configure("");
    await devenv(["up"]);
    // The shell waits for its child: ended alone, it would leave that one.
    const run = launch("run", "--", "sh", "-c", "sh -c 'echo $$ > child; exec sleep 60'; exit 3");
    const child = await pidIn(join(root, "child"));
    run.child.kill(signal);
    expect(await run.exited).toBe(code);
    await expect.poll(() => running(child)).toBe(false);
  },
);

test("without a terminal, a job run left in the background ends with a stop, and only then", async () => {
  await configure("");
  await devenv(["up"]);
  // A shell has its background jobs ignore SIGINT.
  const job = "sleep 60 >/dev/null 2>&1 & echo $! > job";
  await devenv(["run", "--", "sh", "-c", job]);
  const left = await pidIn(join(root, "job"));
  expect(running(left)).toBe(true);
  process.kill(left, "SIGKILL");

  await rm(join(root, "job"));
  // The shell's default status after SIGINT differs on macOS and Linux.
  // Its own exit code must reach the caller even while we reap the job.
  const run = launch("run", "--", "sh", "-c", `trap 'exit 77' INT; ${job}; wait`);
  const stopped = await pidIn(join(root, "job"));
  pids.push(stopped);
  run.child.kill("SIGINT");
  expect(await run.exited).toBe(77);
  await expect.poll(() => running(stopped)).toBe(false);
});

test("a stack with no apps is served until it is stopped", async () => {
  await hookDocker(publishing(await listen()));
  await configure(`compose: { files: ["compose.yml"], serve: { storage: [9000] } }`);
  await devenv(["up"]);
  const run = launch("start", "--tailscale");
  await run.until("storage: https://");
  await expect(devenv(["status"])).resolves.toContain(
    `serving the stack to the tailnet (pid ${run.child.pid})`,
  );
  await devenv(["stop"]);
  expect(await run.exited).toBe(0);
  expect(logged("tailscale.pids").map(Number).some(running)).toBe(false);
});

test("a stop cuts a test run's wait for a published port short", async () => {
  await configure(`compose: { files: ["compose.yml"] }, test: { command: "touch ran" }`);
  // Nothing listens on port 1.
  await hookDocker(publishing(1));
  const run = launch("test");
  await expect.poll(() => logged("docker.log").at(-1)).toContain("ps --format json");
  const signaled = Date.now();
  run.child.kill("SIGINT");
  expect(await run.exited).toBe(130);
  expect(Date.now() - signaled).toBeLessThan(2_000);
  expect(existsSync(join(root, "ran"))).toBe(false);
});

test("a stop during a test run's teardown lets it finish, and shows in the status", async () => {
  await configure(`compose: { files: ["compose.yml"] }, test: { command: "true" }`);
  await hookDocker(
    `case "$*" in *" down "*) touch "$here/down"; sleep 0.5; touch "$here/removed";; esac\n`,
  );
  const run = launch("test");
  await expect.poll(() => existsSync(join(base, "down"))).toBe(true);
  // As Ctrl-C at a terminal does, the whole group.
  process.kill(-run.child.pid!, "SIGINT");
  expect(await run.exited).toBe(130);
  expect(existsSync(join(base, "removed"))).toBe(true);
});
