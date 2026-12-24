import { readFileSync } from "node:fs";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "vitest";
import {
  base,
  configure,
  devenv,
  hookDocker,
  launch,
  launchIn,
  logged,
  pidIn,
  root,
  running,
  stateFiles,
} from "./harness.ts";

test("prune stops the start of a checkout that is gone, and what it serves", async () => {
  await configure(
    `apps: { web: { command: ["node", "-e", "require('fs').writeFileSync('../app', String(process.pid)); setInterval(() => {}, 1000)"] } }`,
  );
  await devenv(["up"]);
  const run = launch("start", "--tailscale");
  await run.until("web: https://");
  const app = await pidIn(join(base, "app"));
  expect(running(app)).toBe(true);
  await rm(root, { recursive: true });
  await devenv(["prune", "--yes"]);
  expect(await run.exited).toBe(0);
  expect(running(app)).toBe(false);
  expect(logged("tailscale.pids").map(Number).some(running)).toBe(false);
  expect(stateFiles()).toEqual([]);
});

async function orphan(name: string, env: Record<string, string> = {}) {
  const checkout = join(base, name);
  await mkdir(checkout);
  const config = { name: "probe", compose: { files: ["compose.yml"], env } };
  await writeFile(join(checkout, "devenv.config.js"), `export default ${JSON.stringify(config)};`);
  const up = launchIn(checkout, "up");
  expect(await up.exited, up.output()).toBe(0);
  await rm(checkout, { recursive: true });
}

test("prune continues past a failed removal and searches Docker once", async () => {
  for (const name of ["one", "two", "three"]) await orphan(name);
  const [first, ...others] = stateFiles()
    .toSorted()
    .map((file) => file.replace(".json", ""));
  await hookDocker(`case "$*" in *"${first} down"*) echo refused >&2; exit 1;; esac\n`);
  const output = await devenv(["prune", "--yes"], 1);
  expect(output).toContain(`Could not remove ${first}`);
  for (const other of others) expect(output).toContain(`Removed ${other}`);
  expect(stateFiles()).toEqual([`${first}.json`]);
  expect(logged("docker.log").filter((call) => call.startsWith("image ls"))).toHaveLength(1);
});

test("prune uses each stack's Docker context without its other Compose variables", async () => {
  for (const [name, context] of Object.entries({ one: "near", two: "near", three: "far" }))
    await orphan(name, { DOCKER_CONTEXT: context, PROBE_ONLY: name });
  await hookDocker(`echo "$DOCKER_CONTEXT$PROBE_ONLY $*" >> "$here/docker.contexts"\n`);
  await devenv(["prune", "--yes"]);
  const calls = readFileSync(join(base, "docker.contexts"), "utf8").trimEnd().split("\n");
  const contexts = (call: string) =>
    calls.filter((each) => each.includes(call)).map((each) => each.split(" ")[0]);
  expect(contexts("image ls").toSorted()).toEqual(["far", "near"]);
  expect(contexts(" down ").toSorted()).toEqual(["far", "near", "near"]);
  expect(calls.every((call) => /^(near|far) /.test(call))).toBe(true);
});

test("list shows the other stacks when a Docker does not answer", async () => {
  await orphan("near", { DOCKER_CONTEXT: "near" });
  const [near] = stateFiles().map((file) => file.replace(".json", ""));
  await orphan("far", { DOCKER_CONTEXT: "far" });
  const far = stateFiles()
    .map((file) => file.replace(".json", ""))
    .find((name) => name !== near);
  await configure("");
  await devenv(["up"]);
  await hookDocker(`[ "$DOCKER_CONTEXT" = far ] && exit 1
case "$*" in "ps --filter "*) echo ${near};; esac
`);
  const output = await devenv(["list"], 1);
  expect(output).toMatch(new RegExp(`Could not check ${far}: .*daemon is unavailable`));
  expect(output).toMatch(new RegExp(`${far} +orphaned, unknown`));
  expect(output).toMatch(new RegExp(`${near} +orphaned, running`));
  expect(output).toMatch(/probe-local-\w+ +ready +.*\/project\n/);
});

// Root can look anywhere.
test.skipIf(process.getuid?.() === 0)(
  "a checkout that cannot be looked at is not taken for gone",
  async () => {
    const checkout = join(root, "checkout");
    await mkdir(checkout);
    await writeFile(join(checkout, "devenv.config.js"), `export default { name: "probe" };`);
    const up = launchIn(checkout, "up");
    expect(await up.exited, up.output()).toBe(0);
    await chmod(root, 0);
    try {
      const prune = launchIn(base, "prune", "--yes");
      expect(await prune.exited).toBe(0);
      expect(prune.output()).toContain("Nothing to prune");
      expect(stateFiles()).toHaveLength(1);
    } finally {
      await chmod(root, 0o700);
    }
  },
);
