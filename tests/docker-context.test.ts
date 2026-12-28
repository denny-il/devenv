import { existsSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, expect, test } from "vitest";
import {
  base,
  configure,
  devenv,
  hookDocker,
  launch,
  pidIn,
  pids,
  root,
  state,
  stateFiles,
} from "./harness.ts";

// A Docker for each context, which has the projects brought up on it.
beforeEach(() =>
  hookDocker(`on=\${DOCKER_CONTEXT:-default}
echo "$on $*" >> "$here/asked"
store="$here/projects-$on"
touch "$store"
project=$(echo "$*" | sed -n 's/.*--project-name \\([^ ]*\\).*/\\1/p')
case "$*" in
  *" up -d "*) echo "$project" >> "$store";;
  *" down "*) grep -vx "$project" "$store" > "$store.left"; mv "$store.left" "$store";;
  "ps --all --filter "*) cat "$store";;
esac
`),
);

function projectsOn(context: string): string[] {
  const store = join(base, `projects-${context}`);
  return existsSync(store) ? readFileSync(store, "utf8").split("\n").filter(Boolean) : [];
}

/** The contexts asked for `call` while `devenv` ran with `args`. */
async function asked(args: string[], call = ""): Promise<string[]> {
  await rm(join(base, "asked"), { force: true });
  await devenv(args);
  if (!existsSync(join(base, "asked"))) return [];
  const calls = readFileSync(join(base, "asked"), "utf8").trimEnd().split("\n");
  return calls.filter((each) => each.includes(call)).map((each) => each.split(" ")[0]!);
}

const named = (context?: string) =>
  context ? `env: { DOCKER_CONTEXT: "${context}", SECRET: "of-${context}" }` : "";
const services = (dev?: string, tests?: string, command = "echo $$ > job; exec sleep 60") =>
  `compose: { files: ["compose.yml"], ${named(dev)} },
  test: { command: "${command}", compose: { ${named(tests)} } }`;
const testOnly = (dev?: string, tests?: string) =>
  `compose: { files: [], test: ["compose.yml"], ${named(dev)} },
  test: { command: "echo $$ > job; exec sleep 60", compose: { ${named(tests)} } }`;

test("every Docker call uses the stack's configured context", async () => {
  await configure(services("dev", "tests", "true"));
  for (const command of ["up", "status", "list", "down"])
    expect(new Set(await asked([command])), command).toEqual(new Set(["dev"]));
  expect(new Set(await asked(["test"]))).toEqual(new Set(["tests"]));
  expect(new Set(await asked(["reset"]))).toEqual(new Set(["dev", "tests"]));
});

test.each([
  ["test-only files, another context", testOnly("old"), testOnly("new"), "old", []],
  ["test-only files, then no Compose", testOnly("old"), "", "old", []],
  ["test-only context override", testOnly("old", "own"), testOnly(), "own", []],
  [
    "test context override with dev services",
    services("dev", "own"),
    services("dev"),
    "own",
    ["dev"],
  ],
  ["dev services, context removed", services("dev"), services(), "dev", ["dev"]],
] as const)(
  "a killed test run is found after the config changed: %s",
  async (_, before, after, on, dev) => {
    for (const command of ["reset", "prune"]) {
      await configure(before);
      await devenv(["up"]);
      const run = launch("test");
      const job = await pidIn(join(root, "job"));
      pids.push(job);
      run.child.kill("SIGKILL");
      // What it ran outlives it, and would hold its output open.
      process.kill(job, "SIGKILL");
      await run.exited;
      const left = projectsOn(on).filter((project) => project.includes("-test-"));
      expect(left).toHaveLength(1);
      await rm(join(root, "job"));

      await configure(after);
      expect(new Set(await asked(["up"]))).toEqual(new Set(dev));
      // Only what names the Docker is kept of a run's own variables.
      expect(JSON.stringify(state())).not.toContain("of-own");
      if (command === "prune") await rm(root, { recursive: true });
      await devenv(command === "prune" ? ["prune", "--yes"] : ["reset"]);
      for (const context of ["old", "new", "own", "dev", "default"])
        expect(projectsOn(context), context).toEqual([]);
      expect(stateFiles()).toEqual([]);
    }
  },
);

test("a Docker is searched once, however often it is recorded", async () => {
  await configure(testOnly("one"));
  await devenv(["up"]);
  await configure(testOnly("two"));
  await devenv(["up"]);
  await configure(testOnly("one"));
  await devenv(["up"]);
  expect((await asked(["reset"], "image ls ")).toSorted()).toEqual(["one", "two"]);
});
