import { isatty } from "node:tty";
import { isDeepStrictEqual } from "node:util";
import { runApps } from "./apps.ts";
import {
  type ComposeTarget,
  type Services,
  compose,
  ensureDocker,
  findDeletedServices,
  oncePerConnection,
  publishedServices,
  recordedDockerClients,
  rememberTestConnection,
  removeDeletedServices,
  removeProject,
  startServices,
  stopServices,
} from "./compose.ts";
import { type Config, type Context, checkPortNames, usesCompose } from "./config.ts";
import {
  createContext,
  createEnvironment,
  listedPorts,
  servedPorts,
  servedServices,
  stringValues,
} from "./context.ts";
import { runningLauncher, stopLauncher, whileClaimingStart, withoutEndedRun } from "./launcher.ts";
import { testProjectPrefix } from "./names.ts";
import { reserveAppPorts } from "./ports.ts";
import {
  exitStatus,
  exited,
  onStopSignal,
  processStart,
  reapGroup,
  run,
  signalGroup,
  spawnCommand,
} from "./process.ts";
import type { Project } from "./project.ts";
import {
  type Launcher,
  type State,
  hasServices,
  readState,
  removeState,
  statePath,
  writeState,
  writeStateKeepingRun,
} from "./state.ts";
import { tailnetHost } from "./tailnet.ts";
import { removeAbandonedTestStacks, testDocker } from "./testing.ts";

function devTarget(
  { root, config, name }: Project,
  composeEnv: Record<string, string>,
): ComposeTarget {
  return {
    root,
    project: name,
    files: [...(config.compose?.files ?? []), ...(config.compose?.dev ?? [])],
    env: { ...process.env, ...composeEnv },
  };
}

/** The Compose variables of the worktree's stack: those it was created with. */
function composeEnvOf(project: Project, state: State | null): Record<string, string> {
  // Nothing was created with them while the stack has no services of its own.
  return state && hasServices(state) ? state.composeEnv : stringValues(project.config.compose?.env);
}

/** Starts the worktree's services, with the variables their volumes know. */
async function startStack(project: Project, signal: AbortSignal) {
  const earlier = await readState(project.name);
  const hostOnly = !usesCompose(project.config);
  const composeEnv = composeEnvOf(project, earlier);
  const target = { ...devTarget(project, composeEnv), signal };
  const devHostOnly = !target.files.length;
  if (earlier && hasServices(earlier) && devHostOnly)
    throw new Error(
      "Run `devenv reset` before switching an existing Compose stack to host-only apps",
    );
  // Once its tests may have left something in Docker, the stack stays one
  // that `reset` and `prune` look there for, whatever the config says since.
  const mode =
    hostOnly && !earlier?.devHostOnly
      ? { hostOnly: true as const }
      : devHostOnly
        ? { devHostOnly: true as const }
        : {};
  const deleted = target.files.length ? await findDeletedServices(target) : [];
  if (!isDeepStrictEqual(composeEnv, stringValues(project.config.compose?.env)))
    console.warn(
      "`compose.env` differs from what this stack was created with, which stays in use. Run `devenv reset` to start over with the new values.",
    );
  // Before anything creates a volume: a first start that fails halfway must
  // not forget what its volumes were created with. Written on later starts
  // too, so one that cannot save its state starts nothing: unchanged, as a
  // stack that was up still is, for `run` and a running `start`.
  // Read again: the checks before may have taken a while, and a `start` that
  // began meanwhile has recorded itself, and other ports for the apps if the
  // ones it found were taken.
  const current = await readState(project.name);
  const {
    hostOnly: _previousMode,
    devHostOnly: _previousDevMode,
    ...previous
  } = current ?? {
    version: 1 as const,
    root: project.root,
    project: project.name,
    services: {},
    apps: {},
    stopped: true as const,
  };
  const next: State = { ...previous, composeEnv, ...mode };
  // Without services the variables are read anew, and may name another Docker
  // than the one killed test runs have left their stacks on.
  await writeState(
    current && !current.hostOnly ? rememberTestConnection(next, current.composeEnv) : next,
  );
  if (!target.files.length) return { composeEnv, services: {}, ...mode };
  let services: Services;
  try {
    await removeDeletedServices(target, deleted);
    services = await startServices(target, project.config.compose?.init ?? []);
  } catch (error) {
    await recordServicesLeft(project, target);
    throw error;
  }
  await stopOutdatedServing(project, services);
  return { composeEnv, services, ...mode };
}

/**
 * Records what an `up` that failed left of the services of a stack that was
 * up, and still is: some may have been recreated, on other ports, before one
 * failed. Reports a failure of its own only as a warning, beside the one
 * that led here.
 */
async function recordServicesLeft(project: Project, target: ComposeTarget): Promise<void> {
  try {
    if ((await readState(project.name))?.stopped) return;
    // Asked even when the `up` was interrupted.
    const { signal: _signal, ...uninterrupted } = target;
    const services = await publishedServices(uninterrupted);
    await stopOutdatedServing(project, services);
    const state = await readState(project.name);
    if (state) await writeStateKeepingRun({ ...state, services });
  } catch (error) {
    console.warn(`The services' ports were not recorded: ${(error as Error).message}`);
  }
}

/**
 * The app URLs, the origins of the service ports in `compose.serve`, then
 * the `info` lines: `info` as given, or the config's for `context`.
 */
function printStack(config: Config, context: Context, info?: Record<string, string>): void {
  // The service ports too: nothing else shows that one is served, as
  // `tailscale serve status` does not list the entries of a `start`.
  for (const { label, url } of listedPorts(config, context)) console.log(`${label}: ${url}`);
  for (const [label, value] of Object.entries(info ?? config.info?.(context) ?? {}))
    console.log(`${label}: ${value}`);
}

/**
 * `devenv up`: the services, ports for the apps' URLs, and `setup`: all that
 * `start` needs before it runs the apps.
 */
export async function up(project: Project): Promise<void> {
  checkPortNames(project.config.apps);
  // A stop reaches the process group of each step, the services' and setup's,
  // and waits for it to end: a migration must not go on after `up` is gone.
  const controller = new AbortController();
  let interrupted: NodeJS.Signals | undefined;
  let stage = "Startup";
  const release = onStopSignal((signal) => {
    interrupted ??= signal;
    controller.abort();
  });
  try {
    const started = await startStack(project, controller.signal);
    // Read now: starting the services may have taken a while, and a `start`
    // may have begun meanwhile, on other ports if the ones it found were
    // taken.
    const current = await readState(project.name);
    const launcher = current && (await withoutEndedRun(current)).state.launcher;
    const reservations = await reserveAppPorts(project.config.apps ?? {}, current?.apps, {
      running: !!launcher,
    });
    await reservations.releaseAll();
    const state: State = {
      version: 1,
      root: project.root,
      project: project.name,
      ...started,
      apps: reservations.apps,
    };
    // Recorded as up before setup runs, so a failed step can be run again by
    // hand with `devenv run`.
    await writeStateKeepingRun(state);
    // Local URLs, whether or not a `start --tailscale` is serving the stack:
    // setup reaches the services and apps on this machine, and runs the same
    // either way.
    const context = createContext(state, project.config.compose?.serve);
    // Here, where the services are known, rather than at the next `start`.
    servedPorts(project.config, context);
    const environment = createEnvironment(project.config, context);
    stage = "Setup";
    for (const command of project.config.setup ?? [])
      await run(command, { cwd: project.root, env: environment, signal: controller.signal });
    controller.signal.throwIfAborted();
  } catch (error) {
    if (interrupted) throw new Error(`${stage} stopped (${interrupted})`, { cause: error });
    throw error;
  } finally {
    release();
  }
  console.log(`State: ${statePath(project.name)}`);
}

/**
 * Stops a `start --tailscale` that serves a service port which `up` has just
 * moved: Docker publishes a recreated container's ports anew. Its tailnet
 * entry would go on forwarding to the old port, which answers nothing, or is
 * whatever Docker publishes there next, and its apps were told the old
 * origin. Starting the apps again serves the new port.
 */
async function stopOutdatedServing(project: Project, services: Services): Promise<void> {
  const state = await readState(project.name);
  if (!state?.tailnet || !state.launcher) return;
  // What it serves, not what the config names since. One of an older version
  // has not recorded that, and began with the services still recorded.
  const moved = Object.entries(
    state.launcher.served ?? servedServices(project.config, state.services),
  ).flatMap(([name, { ports }]) =>
    Object.entries(ports).flatMap(([target, before]) => {
      const now = services[name]?.ports[target];
      return before === now
        ? []
        : [`${name} port ${target} (${before}, now ${now ?? "not published"})`];
    }),
  );
  if (!moved.length) return;
  // Only now, as most often nothing has moved and `ps` need not be asked.
  const launcher = await runningLauncher(state).catch((error: Error) => {
    throw new Error(
      `Docker no longer publishes ${moved.join(", ")} on the port that \`devenv start --tailscale\` (pid ${state.launcher?.pid}) was serving to the tailnet, and it could not be stopped. ${error.message}`,
      { cause: error },
    );
  });
  if (!launcher) return;
  console.warn(
    `Docker no longer publishes ${moved.join(", ")} on the port the running \`devenv start --tailscale\` serves to the tailnet, so that is stopped. Run it again once \`up\` is done.`,
  );
  await stopLauncher(launcher);
}

/**
 * Refuses a second `start` of a stack: it would run the apps again, on other
 * ports, and take the stack's URLs over.
 */
async function refuseSecondLauncher(state: State | null): Promise<void> {
  const running = await runningLauncher(state);
  if (running && running.pid !== process.pid)
    throw new Error(
      `\`devenv start\` is already running this stack (pid ${running.pid}). Stop it with \`devenv stop\` first.`,
    );
}

/** Refuses to run the apps of a stack that `up` has not prepared. */
function refuseNotUp(state: State | null): asserts state is State {
  if (!state || state.stopped) throw new Error("The stack is not up: run `devenv up` first");
}

/**
 * `devenv start`: every app, on the stack `up` prepared, until one stops.
 * The services are left as they are, before and after.
 */
export async function start(project: Project, options: { tailscale: boolean }): Promise<void> {
  const { config } = project;
  checkPortNames(config.apps);
  const earlier = await readState(project.name);
  // Before anything else, and again just before the launcher is recorded.
  await refuseSecondLauncher(earlier);
  refuseNotUp(earlier);
  console.log(`Stack ${project.name} (pid ${process.pid})`);
  // Over Tailscale the apps listen on this machine only, as ever: their
  // ports, and the service ports in `compose.serve`, are served to the
  // tailnet over HTTPS under this machine's name there, which then names
  // every one of their URLs.
  const tailnet = options.tailscale ? await tailnetHost() : undefined;
  // For `stop`, `status` and a second `start`, which could not find this one
  // without it.
  const started = await processStart(process.pid);
  if (!started) throw new Error("`ps` does not list this process, so nothing could stop it later");
  const launcher: Launcher = { pid: process.pid, started };
  let served = false;
  let recorded = false;
  try {
    // The ports are reserved under the claim too: a second `start` trying
    // them would send this one to others.
    const { state, reservations } = await whileClaimingStart(project.name, launcher, async () => {
      // The checks before may have taken a while: a `start`, `up` or `down`
      // may have run meanwhile.
      const current = await readState(project.name);
      await refuseSecondLauncher(current);
      refuseNotUp(current);
      const held = await reserveAppPorts(config.apps ?? {}, current.apps);
      try {
        const { tailnet: _tailnet, launcher: _launcher, ...rest } = current;
        const registered: State = {
          ...rest,
          apps: held.apps,
          ...(tailnet ? { tailnet } : {}),
          launcher: {
            ...launcher,
            ...(tailnet ? { served: servedServices(config, current.services) } : {}),
          },
        };
        await writeState(registered);
        recorded = true;
        served = !!tailnet;
        return { state: registered, reservations: held };
      } catch (error) {
        await held.releaseAll();
        throw error;
      }
    });
    try {
      const context = createContext(state, config.compose?.serve);
      await runApps(config, context, reservations, async () => {
        // Recorded for `status`, which shows what this run printed: `info`
        // may depend on this process's environment, which `status` lacks.
        const info = stringValues(config.info?.(context));
        printStack(config, context, info);
        await recordInfo(project.name, info);
      });
    } finally {
      await reservations.releaseAll();
    }
  } finally {
    // Keep what other commands recorded meanwhile, such as the mode changes
    // of a test run. Nothing to undo when nothing of this run was written.
    const current = recorded ? await readState(project.name) : null;
    const ours = current?.launcher?.pid === process.pid;
    if (current && (ours || served)) {
      const { tailnet: recordedTailnet, launcher: recordedLauncher, ...rest } = current;
      await writeState({
        ...rest,
        // Nothing is served any more: the URLs are local ones again.
        ...(recordedTailnet && !served ? { tailnet: recordedTailnet } : {}),
        ...(recordedLauncher && !ours ? { launcher: recordedLauncher } : {}),
      });
    }
  }
}

/**
 * `devenv stop`: stops the `devenv start` running this worktree's stack, if
 * one is. Nothing to stop is no failure: `stop; start` restarts the apps
 * whatever ran before.
 */
export async function stop(project: Project): Promise<void> {
  const launcher = await runningLauncher(await readState(project.name));
  if (launcher) await stopLauncher(launcher);
  else console.log("No `devenv start` is running for this worktree");
}

/** Adds `info` to this process's launcher record, if it is still the recorded one. */
async function recordInfo(project: string, info: Record<string, string>): Promise<void> {
  const current = await readState(project);
  if (current?.launcher?.pid !== process.pid) return;
  await writeState({ ...current, launcher: { ...current.launcher, info } });
}

/** `devenv status` */
export async function status(project: Project): Promise<void> {
  const recorded = await readState(project.name);
  const target = devTarget(project, composeEnvOf(project, recorded));
  if (target.files.length) {
    await ensureDocker(target);
    await compose(target, ["ps"]);
  }
  // After Compose has answered, which may take a while: a `start` may have
  // ended meanwhile.
  const { state = null, unverified = false } = recorded ? await withoutEndedRun(recorded) : {};
  if (state && hasServices(state) && !target.files.length)
    console.log(
      "This stack still has Compose state; run `devenv reset` to switch to host-only apps.",
    );
  if (!state) {
    console.log(`No stack yet: nothing at ${statePath(project.name)}`);
    return;
  }
  console.log(`State: ${statePath(project.name)}`);
  const { launcher } = state;
  const apps = Object.keys(project.config.apps ?? {}).length > 0;
  if (launcher) {
    const task = apps ? "running the apps" : "serving the stack to the tailnet";
    console.log(
      unverified
        ? `\`devenv start\` was recorded ${task} (pid ${launcher.pid}, unverified).`
        : `\`devenv start\` is ${task} (pid ${launcher.pid}).`,
    );
  }
  if (state.stopped) console.log("The stack is stopped.");
  else {
    if (!launcher && apps)
      console.log("No `devenv start` is running; the apps answer here while one runs them:");
    // What the running `start` printed, which `info` evaluated in this
    // environment may not match. One not ready yet, or of an older version,
    // has recorded none.
    printStack(project.config, createContext(state, project.config.compose?.serve), launcher?.info);
  }
}

/** `devenv down`, and `devenv reset` with `removeVolumes`. */
export async function down(project: Project, removeVolumes: boolean): Promise<void> {
  // `reset` must work on a state it cannot read.
  let damaged = false;
  const read = () =>
    readState(project.name).catch((error) => {
      if (!removeVolumes) throw error;
      damaged = true;
      return null;
    });
  // The apps first: they would lose their services, and after `reset`
  // nothing would find them any more.
  let state = await read();
  const launcher = await runningLauncher(state);
  if (launcher) {
    await stopLauncher(launcher);
    // Again: the stopped `start` has removed what it recorded, such as the
    // tailnet name of its URLs.
    state = await read();
  }
  const target = devTarget(project, composeEnvOf(project, state));
  // Legacy states imply Docker even if the config has since dropped Compose.
  let docker = removeVolumes
    ? usesCompose(project.config) || !!(state && !state.hostOnly)
    : !!target.files.length || !!(state && hasServices(state));
  if (damaged && !docker) {
    // Its mode is unknown: do not silently abandon an old Compose stack.
    try {
      await ensureDocker(target);
      docker = true;
    } catch (error) {
      console.warn(
        `The unreadable state cannot identify this stack's mode. Docker cleanup for project ${project.name} was skipped: ${(error as Error).message} Containers and volumes may remain; remove that project's Docker resources manually.`,
      );
    }
  } else if (docker) await ensureDocker(target);
  if (docker) {
    await stopServices(target);
    await removeProject(target, { keepVolumes: !removeVolumes });
  }
  if (removeVolumes) {
    if (docker) {
      // Killed test runs may have left theirs on any Docker recorded, and
      // before there was a state on the one `test` runs on now.
      const prefix = testProjectPrefix(project.config.name, project.root);
      const clean = oncePerConnection((client) => removeAbandonedTestStacks(client, prefix));
      for (const client of state ? recordedDockerClients(state, project.root) : [target])
        await clean(client);
      await clean(testDocker(project));
    }
    await removeState(project.name);
    return;
  }
  // The kept volumes keep what they were created with, and the apps their
  // ports. The services' published ports are anyone's again.
  if (state) await writeStateKeepingRun({ ...state, services: {}, stopped: true });
}

/** `devenv run -- <command>` */
export async function runCommand(project: Project, command: string[]): Promise<void> {
  const recorded = await readState(project.name);
  if (!recorded || recorded.stopped) throw new Error("Run `devenv up` first");
  const { state } = await withoutEndedRun(recorded);
  // At a terminal the command stays in this process's group, to read from it
  // and get what its keys send. Elsewhere it leads a group of its own, so a
  // signal to this process reaches all the command runs, once.
  const terminal = [0, 1, 2].some((descriptor) => isatty(descriptor));
  const child = spawnCommand(command, {
    cwd: project.root,
    env: createEnvironment(project.config, createContext(state, project.config.compose?.serve)),
    stdio: "inherit",
    detached: !terminal,
  });
  // The command decides how it stops. What a terminal's keys send, Ctrl-C
  // and Ctrl-\, has reached it already; any other signal came to this
  // process alone.
  let interrupted = false;
  const release = onStopSignal((signal) => {
    interrupted = true;
    if (!terminal) signalGroup(child.pid, signal);
    else if (signal !== "SIGINT" && signal !== "SIGQUIT") child.kill(signal);
  });
  try {
    process.exitCode = exitStatus(await exited(child));
    // What a shell runs in the background ignores SIGINT, and is part of what
    // was asked to stop. Without a stop it is the command's to leave running.
    if (interrupted && !terminal) await reapGroup(child.pid);
  } finally {
    release();
  }
}
