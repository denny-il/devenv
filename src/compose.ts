import { mkdtemp, rm } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { type RunOptions, type RunResult, lines, run } from "./process.ts";
import { type State, stateHome } from "./state.ts";

// `!reset` in an overlay, which a test overlay drops named volumes with.
export const composeVersionMinimum = [2, 24, 4];

// The label Compose puts on all that belongs to a project.
const projectLabel = "com.docker.compose.project";

/** Run checks and commands against the same daemon, even with a relative DOCKER_CONFIG. */
export interface DockerClient {
  root: string;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}

/** A Compose project, by its name alone. */
export interface ProjectTarget extends DockerClient {
  project: string;
}

/** A Compose project and what its files are read with. */
export interface ComposeTarget extends ProjectTarget {
  files: string[];
}

type DockerOptions = Omit<RunOptions, "cwd" | "env" | "signal">;

function docker(
  { root, env, signal }: DockerClient,
  args: string[],
  options: DockerOptions = {},
): Promise<RunResult> {
  return run(["docker", ...args], { ...options, cwd: root, env, ...(signal ? { signal } : {}) });
}

// What the Docker CLI finds its daemon by.
const connectionVariables = [
  "DOCKER_HOST",
  "DOCKER_CONTEXT",
  "DOCKER_CONFIG",
  "DOCKER_CERT_PATH",
  "DOCKER_TLS",
  "DOCKER_TLS_VERIFY",
  "DOCKER_API_VERSION",
];

/** Keep only Docker connection settings and resolve paths while the checkout is known. */
function dockerConnection(root: string, env: NodeJS.ProcessEnv): Record<string, string> {
  const connection: Record<string, string> = {};
  for (const name of connectionVariables) {
    const value = env[name];
    if (value === undefined) continue;
    const path = name === "DOCKER_CONFIG" || name === "DOCKER_CERT_PATH";
    connection[name] = path && value ? resolve(root, value) : value;
  }
  return connection;
}

/** Remember where to look for abandoned test stacks after a config change. */
export function rememberTestConnection(state: State, composeEnv: Record<string, string>): State {
  const { root, testDockerConnections = [] } = state;
  const connection = dockerConnection(root, composeEnv);
  const known = [dockerConnection(root, state.composeEnv), ...testDockerConnections];
  return known.some((each) => isDeepStrictEqual(each, connection))
    ? state
    : { ...state, testDockerConnections: [...testDockerConnections, connection] };
}

/** The dev connection first, followed by any other connections used for tests. */
export function recordedDockerClients(
  { root, composeEnv, testDockerConnections = [] }: State,
  cwd = workingDirectory(),
): [DockerClient, ...DockerClient[]] {
  const client = (variables: Record<string, string>) => ({
    root: cwd,
    env: { ...process.env, ...dockerConnection(root, variables) },
  });
  return [client(composeEnv), ...testDockerConnections.map(client)];
}

/** A shell can still be in a worktree that was deleted before `prune`. */
function workingDirectory(): string {
  try {
    return process.cwd();
  } catch {
    return stateHome();
  }
}

/** Share one inventory per Docker connection for the duration of a command. */
export function oncePerConnection<T>(
  ask: (client: DockerClient) => Promise<T>,
): (client: DockerClient) => Promise<T> {
  const answers = new Map<string, Promise<T>>();
  return (client) => {
    const key = JSON.stringify(dockerConnection(client.root, client.env));
    const answer = answers.get(key) ?? ask(client);
    answers.set(key, answer);
    return answer;
  };
}

/** The loopback ports Docker published each service's ports on, by target. */
export type Services = Record<string, { ports: Record<string, number> }>;

export function supportsComposeVersion(version: string): boolean {
  const match = version.trim().match(/v?(\d+)\.(\d+)\.(\d+)/);
  if (!match) return false;

  const current = match.slice(1).map(Number);
  for (const [index, minimum] of composeVersionMinimum.entries()) {
    const part = current[index] ?? 0;
    if (part > minimum) return true;
    if (part < minimum) return false;
  }
  return true;
}

/** Fails unless Docker can be used. */
export async function ensureDocker(client: DockerClient): Promise<void> {
  // At once, as each takes a moment; the daemon's failure is told first.
  const [daemon, version] = await Promise.allSettled([
    docker(client, ["info", "--format", "{{.ServerVersion}}"], { capture: true }),
    docker(client, ["compose", "version", "--short"], { capture: true }),
  ]);
  client.signal?.throwIfAborted();
  if (daemon.status === "rejected") {
    if ((daemon.reason as NodeJS.ErrnoException).code === "ENOENT")
      throw new Error(
        "Docker CLI was not found in PATH. Install Docker, or expose its `docker` command to this terminal, then retry.",
      );
    throw new Error(
      "Docker is installed, but its daemon is unavailable. Start Docker, wait until it reports that it is running, then retry.",
    );
  }
  if (version.status === "rejected") throw version.reason;
  const { stdout } = version.value;
  if (!supportsComposeVersion(stdout))
    throw new Error(
      `Docker Compose ${composeVersionMinimum.join(".")} or newer is required; found ${stdout.trim()}`,
    );
}

export function compose(
  target: ComposeTarget,
  args: string[],
  options: DockerOptions = {},
): Promise<RunResult> {
  const { root, project, files } = target;
  return docker(
    target,
    [
      "compose",
      ...files.flatMap((file) => ["-f", file]),
      "--project-directory",
      root,
      "--project-name",
      project,
      ...args,
    ],
    options,
  );
}

/** The containers of a project: those of its services, or its `run` ones. */
async function containersOf(
  target: ProjectTarget,
  oneOff: boolean,
  options: Pick<RunOptions, "detached"> = {},
): Promise<string[]> {
  const { stdout } = await docker(
    target,
    [
      "ps",
      "--all",
      "--quiet",
      "--no-trunc",
      "--filter",
      `label=${projectLabel}=${target.project}`,
      "--filter",
      `label=com.docker.compose.oneoff=${oneOff ? "True" : "False"}`,
    ],
    { ...options, capture: true },
  );
  return lines(stdout);
}

/**
 * Removes the `run` containers of a project. One whose client was killed,
 * the `compose.init` job of a launcher killed outright, runs on: `down`
 * passes over it, and over the network and images it holds, and still
 * succeeds.
 */
async function removeOneOffs(
  target: ProjectTarget,
  options: Pick<RunOptions, "detached">,
): Promise<void> {
  const found = await containersOf(target, true, options);
  if (!found.length) return;
  const { code, stderr } = await docker(target, ["rm", "--force", "--volumes", ...found], {
    ...options,
    capture: true,
    reject: false,
  });
  if (code === 0) return;
  // Harmless for one that its own `--rm` removes meanwhile, as it does once
  // this has killed it: gone in a moment, and then nothing has failed.
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (!(await containersOf(target, true, options)).length) return;
    await sleep(100);
  }
  throw new Error(`The \`run\` containers of ${target.project} remain\n${stderr.trim()}`);
}

// Every profile's services: one someone started by hand is still in the files.
const everyProfile = ["--profile", "*"];

/**
 * Stops the services as their Compose files say, `pre_stop` hooks included,
 * which only the files tell of. Throws when that fails: a hook may be there
 * to keep data that is removed next. Files that are gone or broken are passed
 * over, as removing a project by its name needs none.
 */
export async function stopServices(
  target: ComposeTarget,
  options: Pick<RunOptions, "detached"> = {},
): Promise<void> {
  if (!target.files.length) return;
  const { code } = await compose(target, [...everyProfile, "stop"], { ...options, reject: false });
  if (code === 0) return;
  const config = await compose(target, [...everyProfile, "config", "--quiet"], {
    ...options,
    capture: true,
    reject: false,
  });
  if (config.code === 0)
    throw new Error(`Compose could not stop the services of ${target.project}`);
  console.warn("The Compose files cannot be read. The project is removed by its name instead.");
}

/**
 * Stops and removes the containers and networks of a project and, unless
 * `keepVolumes`, its volumes and the images Compose built for it.
 *
 * By its name alone, which Compose finds all of these by. The Compose files
 * may be gone, broken, or no longer what the project was started from, and
 * with them `down` passes over the anonymous volumes of a service since
 * deleted from them: unlabelled, nothing could find those afterwards.
 */
export async function removeProject(
  target: ProjectTarget,
  options: Pick<RunOptions, "detached"> & { keepVolumes?: boolean } = {},
): Promise<void> {
  const { keepVolumes, ...runOptions } = options;
  await removeOneOffs(target, runOptions);

  // An empty project directory, and none of the variables that name files,
  // as a project's `.env` may: with no file named Compose reads one it finds
  // there, or is pointed at.
  const empty = await mkdtemp(resolve(tmpdir(), "devenv-"));
  const { COMPOSE_FILE: _files, COMPOSE_ENV_FILES: _envFiles, ...env } = target.env;
  const byName = (...args: string[]) =>
    docker(
      { ...target, env },
      ["compose", "--project-directory", empty, "--project-name", target.project, ...args],
      runOptions,
    );
  try {
    // Anonymous volumes go with their containers even when volumes are kept:
    // no later container gets them back.
    if (keepVolumes) await byName("rm", "--stop", "--force", "--volumes");
    await byName(
      "down",
      "--remove-orphans",
      ...(keepVolumes ? [] : ["--volumes", "--rmi", "local"]),
    );
  } finally {
    await rm(empty, { recursive: true, force: true });
  }
}

/**
 * Checks that Docker can be used, and finds the containers of services since
 * deleted from `target`'s files, or renamed there. Side by side, as each takes
 * a moment on every `up`. Without Docker both fail, and the check says why.
 */
export async function findDeletedServices(target: ComposeTarget): Promise<string[]> {
  const [docker, deleted] = await Promise.allSettled([
    ensureDocker(target),
    deletedServices(target),
  ]);
  if (docker.status === "rejected") throw docker.reason;
  if (deleted.status === "rejected") throw deleted.reason;
  return deleted.value;
}

async function deletedServices(target: ComposeTarget): Promise<string[]> {
  const containers = await containersOf(target, false);
  if (!containers.length) return [];
  // Listed after the others, so one that appears meanwhile is not taken for
  // a deleted one.
  const declared = await compose(
    target,
    [...everyProfile, "ps", "--all", "--quiet", "--no-trunc", "--orphans=false"],
    { capture: true },
  );
  const kept = new Set(lines(declared.stdout));
  return containers.filter((id) => !kept.has(id));
}

/**
 * Stops and removes the containers of deleted services: one left running
 * would share its named volumes with the service that replaced it. Not with
 * `up --remove-orphans`, which would leave their anonymous volumes behind with
 * nothing to find them by. Not cut short by a stop either, as Docker would go
 * on stopping them with nobody to see which ports that closes.
 */
export async function removeDeletedServices(
  { signal, ...client }: ComposeTarget,
  containers: string[],
): Promise<void> {
  if (!containers.length) return;
  console.log("Removing the containers of services no longer in the Compose files");
  const options = { capture: true, detached: true };
  await docker(client, ["stop", ...containers], options);
  await docker(client, ["rm", "--volumes", ...containers], options);
  signal?.throwIfAborted();
}

/** The published ports in the output of `compose ps --format json`. */
export function parsePublishedPorts(output: string): Services {
  const services: Services = {};
  for (const line of lines(output)) {
    const container = JSON.parse(line) as {
      Service: string;
      Publishers?: {
        TargetPort: number;
        PublishedPort: number;
        Protocol: string;
      }[];
    };
    const { ports } = (services[container.Service] ??= { ports: {} });
    for (const publisher of container.Publishers ?? [])
      if (publisher.Protocol === "tcp" && publisher.PublishedPort > 0)
        ports[publisher.TargetPort] = publisher.PublishedPort;
  }
  return services;
}

function reachable(port: number, signal: AbortSignal | undefined): Promise<boolean> {
  return new Promise((resolveReachable) => {
    const socket = connect({
      host: "127.0.0.1",
      port,
      timeout: 500,
      ...(signal ? { signal } : {}),
    });
    const settle = (answer: boolean) => {
      socket.destroy();
      resolveReachable(answer);
    };
    socket.once("connect", () => settle(true));
    socket.once("error", () => settle(false));
    socket.once("timeout", () => settle(false));
  });
}

async function waitForPublishedPort(
  service: string,
  port: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (await reachable(port, signal)) return;
    await sleep(250, undefined, signal ? { signal } : {});
  }
  throw new Error(
    `${service} is ready inside Docker but its published port ${port} is unreachable. Restart Docker and retry.`,
  );
}

/** The ports Docker publishes now for the project's running services. */
export async function publishedServices(target: ComposeTarget): Promise<Services> {
  const { stdout } = await compose(target, ["ps", "--format", "json"], { capture: true });
  return parsePublishedPorts(stdout);
}

/**
 * Starts the project's services, waits until each is healthy and answers on
 * its published ports, and runs the `init` services to their end.
 */
export async function startServices(target: ComposeTarget, init: string[]): Promise<Services> {
  // `up --wait` takes an init service for ready while it still runs, and for
  // failed once it has exited, so those are left out and run on their own.
  let services: string[] = [];
  if (init.length) {
    const { stdout } = await compose(target, ["config", "--services"], { capture: true });
    services = lines(stdout).filter((name) => !init.includes(name));
    if (!services.length) throw new Error("`compose.init` names every service; none would start");
  }
  await compose(target, ["up", "-d", "--wait", ...services]);
  for (const job of init) await compose(target, ["run", "--rm", "--no-deps", job]);

  const published = await publishedServices(target);
  await Promise.all(
    Object.entries(published).flatMap(([service, { ports }]) =>
      Object.values(ports).map((port) => waitForPublishedPort(service, port, target.signal)),
    ),
  );
  return published;
}

/** The projects of what `docker <listing>` lists, one for each thing listed. */
async function projectsOf(client: DockerClient, listing: string[]): Promise<string[]> {
  const format = `{{.Label "${projectLabel}"}}`;
  const { stdout } = await docker(
    client,
    [...listing, "--filter", `label=${projectLabel}`, "--format", format],
    { capture: true },
  );
  return lines(stdout);
}

/** The Compose projects that have a running container. */
export async function runningProjects(client: DockerClient): Promise<Set<string>> {
  return new Set(await projectsOf(client, ["ps"]));
}

async function imageProjects(client: DockerClient): Promise<string[]> {
  // An image is listed without its labels, so each is asked for its own. One
  // removed meanwhile, by a test run ending, fails that without mattering.
  const { stdout } = await docker(
    client,
    ["image", "ls", "--quiet", "--filter", `label=${projectLabel}`],
    { capture: true },
  );
  const images = new Set(lines(stdout));
  if (!images.size) return [];
  const format = `{{index .Config.Labels "${projectLabel}"}}`;
  const built = await docker(client, ["image", "inspect", "--format", format, ...images], {
    capture: true,
    reject: false,
  });
  return lines(built.stdout);
}

/** Every Compose project that has a container, network, volume or built image. */
export async function composeProjects(client: DockerClient): Promise<string[]> {
  const listed = await Promise.all([
    projectsOf(client, ["ps", "--all"]),
    projectsOf(client, ["network", "ls"]),
    projectsOf(client, ["volume", "ls"]),
    imageProjects(client),
  ]);
  return listed.flat();
}
