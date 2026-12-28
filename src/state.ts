import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, resolve } from "node:path";
import type { Services } from "./compose.ts";
import { checkoutIdentity } from "./names.ts";

/** What a worktree's stack is made of, kept between commands. */
export interface State {
  version: 1;
  /** The real path of the stack's checkout. A stack whose checkout is gone is an orphan. */
  root: string;
  project: string;
  /** No mode uses Docker. Absent in older states, which belong to Compose stacks. */
  hostOnly?: true;
  /** The dev stack has only host apps, but test runs may leave Docker resources. */
  devHostOnly?: true;
  /** `compose.env` as the stack's volumes were created with. */
  composeEnv: Record<string, string>;
  /** Other Docker connections where interrupted tests may have left resources. */
  testDockerConnections?: Record<string, string>[];
  services: Services;
  apps: Record<string, { ports: Record<string, number> }>;
  /** The tailnet name the stack's URLs are under, while served over Tailscale. */
  tailnet?: string;
  /** The stack is stopped; app ports and any volumes and `composeEnv` remain. */
  stopped?: true;
  /**
   * The `devenv start` running the apps, while it runs. One killed outright
   * leaves it behind, and its PID may since be another process's: it is
   * that launcher only while a process of that PID started at `started`.
   */
  launcher?: Launcher;
}

export interface Launcher {
  pid: number;
  /** When it started, as `processStart` tells it. */
  started: string;
  /** The `info` lines it prints, as its own environment made them. */
  info?: Record<string, string>;
  /** The service ports it serves to the tailnet, as it found them published. */
  served?: Services;
}

/**
 * Whether the stack has Compose services of its own, whose containers and
 * volumes may be in Docker.
 */
export function hasServices(state: State): boolean {
  return !state.hostOnly && !state.devHostOnly;
}

/**
 * Where every stack on this machine keeps its state: outside the checkouts,
 * so a stack can be found, and removed, after its checkout is gone, and its
 * credentials are in no workspace a dev server might hand out.
 */
export function stateHome(): string {
  return resolve(process.env.XDG_STATE_HOME || resolve(homedir(), ".local/state"), "devenv");
}

function stacksDirectory(): string {
  return resolve(stateHome(), "stacks");
}

/** The state file of a stack, by its Compose project, which no two checkouts share. */
export function statePath(project: string): string {
  return resolve(stacksDirectory(), `${project}.json`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStrings(value: unknown): value is Record<string, string> {
  return isRecord(value) && Object.values(value).every((item) => typeof item === "string");
}

/** The ports of a table in a state file; anything else in it is dropped. */
function portTable(value: unknown): Services {
  const table: Services = {};
  for (const [name, entry] of Object.entries(isRecord(value) ? value : {})) {
    const ports: Record<string, number> = {};
    const listed = isRecord(entry) && isRecord(entry.ports) ? entry.ports : {};
    for (const [key, port] of Object.entries(listed))
      if (typeof port === "number" && Number.isInteger(port) && port > 0 && port < 65536)
        ports[key] = port;
    table[name] = { ports };
  }
  return table;
}

// What the launcher names a checkout's Compose project. `prune` hands the
// name to Docker, so nothing else may pass for one.
const projectPattern = /^[a-z0-9][a-z0-9_-]*-local-[0-9a-f]{12}$/;

/**
 * A state file's content as the state of `project`, the stack the file is
 * named after. A file that speaks for another stack, or names no checkout,
 * is refused: it could have `prune` remove a stack that is in use.
 */
export function parseState(content: string, project: string): State {
  const value: unknown = JSON.parse(content);
  if (!isRecord(value) || value.version !== 1 || !isRecord(value.composeEnv))
    throw new Error("not a state this version writes");
  if (value.project !== project || !projectPattern.test(project))
    throw new Error("not the state of the stack it is filed under");
  if (typeof value.root !== "string" || !isAbsolute(value.root))
    throw new Error("it names no checkout");
  // A stack's name is made from its checkout's path, so a path that does
  // not make this name is not where the stack came from.
  if (!project.endsWith(`-local-${checkoutIdentity(value.root)}`))
    throw new Error("it names another checkout than its stack's");

  const { composeEnv, testDockerConnections } = value;
  if (!isStrings(composeEnv)) throw new Error("`composeEnv` is damaged");
  if (
    testDockerConnections !== undefined &&
    !(Array.isArray(testDockerConnections) && testDockerConnections.every(isStrings))
  )
    throw new Error("`testDockerConnections` is damaged");
  return {
    version: 1,
    root: value.root,
    project,
    ...(value.hostOnly === true ? { hostOnly: true as const } : {}),
    ...(value.devHostOnly === true ? { devHostOnly: true as const } : {}),
    composeEnv,
    ...(testDockerConnections ? { testDockerConnections } : {}),
    services: portTable(value.services),
    apps: portTable(value.apps),
    ...(typeof value.tailnet === "string" ? { tailnet: value.tailnet } : {}),
    ...(value.stopped === true ? { stopped: true as const } : {}),
    ...(isRecord(value.launcher) &&
    Number.isInteger(value.launcher.pid) &&
    (value.launcher.pid as number) > 0 &&
    typeof value.launcher.started === "string"
      ? {
          launcher: {
            pid: value.launcher.pid as number,
            started: value.launcher.started,
            ...(isStrings(value.launcher.info) ? { info: value.launcher.info } : {}),
            ...(isRecord(value.launcher.served)
              ? { served: portTable(value.launcher.served) }
              : {}),
          },
        }
      : {}),
  };
}

export async function readState(project: string): Promise<State | null> {
  const path = statePath(project);
  let content: string;
  try {
    content = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    return parseState(content, project);
  } catch (error) {
    // Guessing instead could start a database under another login than its
    // volume was initialized with.
    throw new Error(
      `Cannot read ${path} (${(error as Error).message}). Repair it, or start over with \`devenv reset\`.`,
      { cause: error },
    );
  }
}

/** Has `write` make or replace `path`, a file next to the states. */
async function writeBesideStates(path: string, write: () => Promise<void>): Promise<void> {
  try {
    // The states hold the services' credentials.
    await mkdir(stacksDirectory(), { recursive: true, mode: 0o700 });
    await write();
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code !== "EACCES" && code !== "EPERM" && code !== "EROFS") throw error;
    // A sandbox, most likely: the state is kept outside the checkout.
    throw new Error(
      `Cannot write ${path}. devenv keeps every stack's state under ${stateHome()}; allow writing there.`,
      { cause: error },
    );
  }
}

export async function writeState(state: State): Promise<void> {
  const path = statePath(state.project);
  const temporaryPath = `${path}.${process.pid}.tmp`;
  await writeBesideStates(path, async () => {
    await writeFile(temporaryPath, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    await rename(temporaryPath, path);
  });
}

/** That process `pid`, started at `started`, is recording itself as a launcher. */
interface StartClaim {
  pid: number;
  started: string;
  remove(): Promise<void>;
}

/**
 * Makes this process's claim on recording itself as the launcher of
 * `project`. All of it is in the file's name, so none is ever seen half
 * written; `others` are the claims other processes have there.
 */
export async function claimStart(
  project: string,
  { pid, started }: Pick<Launcher, "pid" | "started">,
): Promise<{ others(): Promise<StartClaim[]>; remove(): Promise<void> }> {
  const own = `${project}.${pid}.${encodeURIComponent(started)}.start`;
  const remove = (name: string) => rm(resolve(stacksDirectory(), name), { force: true });
  const path = resolve(stacksDirectory(), own);
  await writeBesideStates(path, () => writeFile(path, "", { mode: 0o600 }));
  return {
    async others() {
      return (await readdir(stacksDirectory())).flatMap((name) => {
        // No stack's name has a dot in it.
        const [stack, holder, since, kind] = name.split(".");
        return stack === project && kind === "start" && name !== own
          ? [
              {
                pid: Number(holder),
                started: decodeURIComponent(since!),
                remove: () => remove(name),
              },
            ]
          : [];
      });
    },
    remove: () => remove(own),
  };
}

/**
 * Preserve changes that `start` or `test` recorded while `up` or `down` waited
 * on Docker. Only those commands know when their launchers or connections change.
 */
export async function writeStateKeepingRun(state: State): Promise<void> {
  const {
    launcher: _launcher,
    tailnet: _tailnet,
    testDockerConnections: _testDockerConnections,
    ...rest
  } = state;
  const { launcher, tailnet, testDockerConnections } = (await readState(state.project)) ?? {};
  await writeState({
    ...rest,
    ...(tailnet ? { tailnet } : {}),
    ...(launcher ? { launcher } : {}),
    ...(testDockerConnections ? { testDockerConnections } : {}),
  });
}

export async function removeState(project: string): Promise<void> {
  await rm(statePath(project), { force: true });
}

/** The state of every stack on this machine that can be read. */
export async function listStates(): Promise<State[]> {
  let names: string[];
  try {
    names = await readdir(stacksDirectory());
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const states: State[] = [];
  for (const name of names.toSorted()) {
    if (!name.endsWith(".json")) continue;
    try {
      const content = await readFile(resolve(stacksDirectory(), name), "utf8");
      states.push(parseState(content, basename(name, ".json")));
    } catch {
      console.warn(`Skipping ${resolve(stacksDirectory(), name)}: it cannot be read`);
    }
  }
  return states;
}
