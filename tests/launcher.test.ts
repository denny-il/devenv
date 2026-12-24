import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { whileClaimingStart } from "../src/launcher.ts";
import { processStart } from "../src/process.ts";
import { claimStart } from "../src/state.ts";
import { removeAbandonedTestStacks } from "../src/testing.ts";
import { base, busyBoxPs, logged, pids, replacePs } from "./harness.ts";

const project = "app-local-0123456789ab";
let stacks: string;

beforeEach(() => {
  vi.stubEnv("XDG_STATE_HOME", join(base, "state"));
  stacks = join(base, "state/devenv/stacks");
});
afterEach(() => vi.unstubAllEnvs());

/** A process that runs, as the launcher it would be recorded as. */
async function launcher() {
  const pid = spawn("sleep", ["60"], { detached: true }).pid!;
  pids.push(pid);
  return { pid, started: (await processStart(pid))! };
}

test("of the starts of one stack, one at a time records itself", async () => {
  const launchers = await Promise.all([launcher(), launcher(), launcher(), launcher()]);
  let inside = 0;
  const seen: number[] = [];
  await Promise.all(
    launchers.map((each) =>
      whileClaimingStart(project, each, async () => {
        seen.push((inside += 1));
        await sleep(20);
        inside -= 1;
      }),
    ),
  );
  expect(seen).toEqual([1, 1, 1, 1]);
  expect(readdirSync(stacks)).toEqual([]);
});

test("the claim of a start that was killed is in nobody's way", async () => {
  // This process's PID, as an earlier process had it.
  await claimStart(project, { pid: process.pid, started: "Thu Jan  1 00:00:00 1970" });
  expect(await whileClaimingStart(project, await launcher(), async () => "recorded")).toBe(
    "recorded",
  );
  expect(readdirSync(stacks)).toEqual([]);
});

test("a test stack whose launcher `ps` cannot tell of is kept", async () => {
  await replacePs(busyBoxPs);
  const env = { ...process.env, PATH: `${base}:${process.env.PATH}` };
  vi.stubEnv("PATH", env.PATH);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  await removeAbandonedTestStacks({ root: base, env }, "app-test-0123456789ab-", {
    projects: ["app-test-0123456789ab-4000000-abcdef"],
  });
  expect(warn.mock.calls.flat().join()).toContain("Kept the test stack of process 4000000");
  expect(logged("docker.log")).toEqual([]);
  warn.mockRestore();
});
