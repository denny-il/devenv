import { statSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import {
  composeProjects,
  ensureDocker,
  oncePerConnection,
  recordedDockerClients,
  removeProject,
  runningProjects,
} from "./compose.ts";
import { runningLauncher, stopLauncher } from "./launcher.ts";
import { testProjectPrefixOf } from "./names.ts";
import { type State, hasServices, listStates, readState, removeState, stateHome } from "./state.ts";
import { removeAbandonedTestStacks } from "./testing.ts";

/**
 * Whether a checkout is there. One that cannot be looked at, for a directory
 * above it that is closed to this user say, counts as there: only one that
 * is surely gone gives up its data.
 */
function checkoutExists(root: string): boolean {
  try {
    return statSync(root, { throwIfNoEntry: false }) !== undefined;
  } catch {
    return true;
  }
}

/** The stacks whose checkout is gone: nothing can start, stop or reset them any more. */
export function orphans(states: State[], exists: (path: string) => boolean): State[] {
  return states.filter(({ root }) => !exists(root));
}

/** `devenv list`: every stack on this machine. */
export async function list(): Promise<void> {
  const states = await listStates();
  if (!states.length) {
    console.log(`No stacks: nothing under ${stateHome()}`);
    return;
  }
  const running = oncePerConnection(async (client) => {
    await ensureDocker(client);
    return runningProjects(client);
  });
  const gone = new Set(orphans(states, checkoutExists));
  const width = Math.max(...states.map(({ project }) => project.length));
  for (const state of states) {
    const orphaned = gone.has(state);
    // Without services of its own, nothing of a stack runs between its
    // `start`s: it is prepared for one, or not.
    const prepared = state.stopped ? "stopped" : "ready";
    let activity = !orphaned && prepared;
    if (hasServices(state))
      try {
        const projects = await running(recordedDockerClients(state)[0]);
        activity = projects.has(state.project) ? "running" : !orphaned && "stopped";
      } catch (error) {
        // The stacks that are on another Docker, or on none, are still shown.
        activity = "unknown";
        console.error(`Could not check ${state.project}: ${(error as Error).message}`);
        process.exitCode = 1;
      }
    const status = [orphaned && "orphaned", activity].filter(Boolean).join(", ");
    console.log(`${state.project.padEnd(width)}  ${status.padEnd(17)}  ${state.root}`);
  }
}

/**
 * `devenv prune`: removes the stacks whose checkout is gone, with their
 * data. A checkout that was moved, or is on a disk not mounted now, looks the
 * same, so nothing goes without a yes.
 */
export async function prune(options: { yes: boolean }): Promise<void> {
  const gone = orphans(await listStates(), checkoutExists);
  if (!gone.length) {
    console.log("Nothing to prune: every stack's checkout is still there.");
    return;
  }
  console.log("Stacks whose checkout is gone:");
  for (const { project, root } of gone) console.log(`  ${project}  ${root}`);

  if (!options.yes) {
    if (!process.stdin.isTTY)
      throw new Error("Run `devenv prune --yes` to remove them and their data without being asked");
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await prompt.question("Remove them and their data? [y/N] ");
    prompt.close();
    if (!/^y(es)?$/i.test(answer.trim())) return;
  }

  const projectsOn = oncePerConnection(async (client) => {
    await ensureDocker(client);
    return composeProjects(client);
  });
  for (const state of gone) {
    const { project, root, hostOnly } = state;
    // One that cannot be removed does not keep the others.
    try {
      // The answer may have taken a while: a disk mounted meanwhile brings a
      // checkout, and its right to its data, back.
      if (checkoutExists(root)) {
        console.log(`Kept ${project}: its checkout is there again`);
        continue;
      }
      // A `start` outlives its checkout; without the state nothing would find
      // it, its apps, or what it serves to the tailnet.
      const launcher = await runningLauncher(await readState(project));
      if (launcher) await stopLauncher(launcher);
      if (!hostOnly) {
        const clients = recordedDockerClients(state);
        await projectsOn(clients[0]);
        await removeProject({ ...clients[0], project });
        // What its killed test runs left, which only a `devenv test` in the
        // checkout would have found.
        const clean = oncePerConnection(async (client) =>
          removeAbandonedTestStacks(client, testProjectPrefixOf(project), {
            projects: await projectsOn(client),
          }),
        );
        for (const client of clients) await clean(client);
      }
      await removeState(project);
      console.log(`Removed ${project}`);
    } catch (error) {
      console.error(`Could not remove ${project}: ${(error as Error).message}`);
      process.exitCode = 1;
    }
  }
}
