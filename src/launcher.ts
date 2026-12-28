import { setTimeout as sleep } from "node:timers/promises";
import { processStart, stopGrace } from "./process.ts";
import { type Launcher, type State, claimStart } from "./state.ts";

/** The `devenv start` running the apps of the stack in `state`, if one is. */
export async function runningLauncher(state: State | null): Promise<Launcher | undefined> {
  const launcher = state?.launcher;
  if (!launcher) return undefined;
  return (await processStart(launcher.pid)) === launcher.started ? launcher : undefined;
}

/**
 * `state` without what a `start` that has ended left in it: one killed
 * outright could not remove its launcher and the tailnet name its URLs were
 * under, which nothing serves any more.
 *
 * For commands that leave the `start` alone. When `ps` cannot tell, in a
 * sandbox say, they go by what is recorded, `unverified`. Whatever signals or
 * replaces a `start` asks `runningLauncher`, which throws then.
 */
export async function withoutEndedRun(
  state: State,
): Promise<{ state: State; unverified?: boolean }> {
  if (!state.launcher) return { state };
  try {
    if (await runningLauncher(state)) return { state };
  } catch (error) {
    console.warn(`Going by what \`devenv start\` recorded: ${(error as Error).message}`);
    return { state, unverified: true };
  }
  const { launcher: _launcher, tailnet: _tailnet, ...rest } = state;
  return { state: rest };
}

/**
 * Stops the `devenv start` running the stack, as Ctrl-C at its terminal
 * would, and waits until it has ended, which it does once its apps have.
 */
export async function stopLauncher({ pid, started }: Launcher): Promise<void> {
  console.log(`Stopping \`devenv start\` (pid ${pid})`);
  try {
    process.kill(pid, "SIGINT");
  } catch (error) {
    // It ended since it was found.
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
    throw error;
  }
  // It kills what is left of its apps once the grace period is over.
  const patience = stopGrace + 5_000;
  const deadline = Date.now() + patience;
  while ((await processStart(pid)) === started) {
    if (Date.now() > deadline)
      throw new Error(
        `\`devenv start\` (pid ${pid}) is still running ${patience / 1000} seconds after it was asked to stop`,
      );
    await sleep(100);
  }
  console.log(`Stopped \`devenv start\` (pid ${pid})`);
}

/**
 * Runs `register` while no other `start` of the stack does, so that of two
 * begun at once the second finds the first's launcher recorded.
 *
 * Each names itself in a claim of its own and goes on only when it then sees
 * no other running process's: of two, whichever looks last sees the other.
 * Both may, and then both step back and try again. A claim is only ever its
 * own process's, so one left by a process that was killed can be removed
 * without a chance of removing a new one.
 */
export async function whileClaimingStart<T>(
  project: string,
  { pid, started }: Launcher,
  register: () => Promise<T>,
): Promise<T> {
  for (;;) {
    const claim = await claimStart(project, { pid, started });
    try {
      let contended = false;
      for (const other of await claim.others()) {
        if ((await processStart(other.pid)) === other.started) contended = true;
        else await other.remove();
      }
      if (!contended) return await register();
    } finally {
      await claim.remove();
    }
    await sleep(10 + Math.random() * 90);
  }
}
