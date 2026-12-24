import { delimiter, resolve } from "node:path";
import type { Services } from "./compose.ts";
import {
  type ComposeConfig,
  type Config,
  type Context,
  type EnvValues,
  defaultPorts,
} from "./config.ts";
import type { State } from "./state.ts";

/**
 * A stack's state as the functions of a config see it. `serve` is the
 * config's `compose.serve`: the service ports that have an origin.
 */
export function createContext(
  state: Pick<State, "root" | "project" | "composeEnv" | "services" | "apps" | "tailnet">,
  serve: ComposeConfig["serve"] = {},
): Context {
  const origin = (port: number) =>
    state.tailnet ? `https://${state.tailnet}:${port}` : `http://localhost:${port}`;
  const port = (ref: string) => {
    const [app = "", name, ...rest] = ref.split(".");
    const ports = state.apps[app]?.ports;
    if (!ports || rest.length)
      throw new Error(
        `No app port \`${ref}\`; the apps are: ${Object.keys(state.apps).join(", ") || "none"}`,
      );
    const names = Object.keys(ports);
    if (name === undefined && names.length !== 1)
      throw new Error(
        `\`${app}\` has several ports; name one: ${names.map((each) => `${app}.${each}`).join(", ")}`,
      );
    const found = ports[name ?? names[0]!];
    if (found === undefined)
      throw new Error(`\`${app}\` has no port \`${name}\`; it has: ${names.join(", ")}`);
    return found;
  };

  return {
    root: state.root,
    project: state.project,
    vars: state.composeEnv,
    tailnet: state.tailnet,
    service(name) {
      const service = state.services[name];
      if (!service)
        throw new Error(
          `No running service \`${name}\`; there are: ${Object.keys(state.services).join(", ") || "none"}`,
        );
      const published = (target: number) => {
        const found = service.ports[target];
        if (found === undefined)
          throw new Error(
            `Service \`${name}\` publishes no port ${target}. Publish it on a loopback port Docker assigns.`,
          );
        return found;
      };
      return {
        port: published,
        url(target) {
          // In every mode, not only over Tailscale, where the origin of a
          // port that is not served would answer nothing: a config that
          // works locally must not fail on the first `start --tailscale`.
          if (!serve[name]?.includes(target))
            throw new Error(
              `Service \`${name}\` port ${target} has no origin: name it in \`compose.serve\`, as \`${name}: [${target}]\`, so that \`start --tailscale\` serves it.`,
            );
          return origin(published(target));
        },
      };
    },
    port,
    url: (ref) => origin(port(ref)),
  };
}

/** A port of a stack that has a URL: listed, and served to the tailnet. */
export interface ListedPort {
  /** As `start` and `status` list it. */
  label: string;
  /** The loopback port it answers on. */
  port: number;
  url: string;
}

/** The apps' ports that are not `internal`, as `context`'s stack has them. */
function listedAppPorts(config: Config, context: Context): ListedPort[] {
  return Object.entries(config.apps ?? {}).flatMap(([app, { ports = defaultPorts }]) => {
    const listed = Object.keys(ports).filter((name) => !ports[name]?.internal);
    return listed.map((name) => {
      const ref = `${app}.${name}`;
      return {
        label: listed.length === 1 ? app : ref,
        port: context.port(ref),
        url: context.url(ref),
      };
    });
  });
}

/** The service ports `compose.serve` names, as `context`'s stack has them. */
export function servedPorts(config: Config, context: Context): ListedPort[] {
  return Object.entries(config.compose?.serve ?? {}).flatMap(([name, targets]) =>
    targets.map((target) => {
      try {
        const service = context.service(name);
        return {
          label: targets.length === 1 ? name : `${name}.${target}`,
          port: service.port(target),
          url: service.url(target),
        };
      } catch (error) {
        throw new Error(`\`compose.serve\`: ${(error as Error).message}`);
      }
    }),
  );
}

/** The published ports of `services` that `compose.serve` names. */
export function servedServices(config: Config, services: Services): Services {
  return Object.fromEntries(
    Object.entries(config.compose?.serve ?? {}).map(([name, targets]) => {
      const published = Object.entries(services[name]?.ports ?? {});
      return [
        name,
        { ports: Object.fromEntries(published.filter(([port]) => targets.includes(Number(port)))) },
      ];
    }),
  );
}

/** Every port of the stack that has a URL: the apps', then the services'. */
export function listedPorts(config: Config, context: Context): ListedPort[] {
  return [...listedAppPorts(config, context), ...servedPorts(config, context)];
}

/**
 * An app's ports for its `env`. A name the app does not have throws: read
 * from a plain object it would unset the variable without a word.
 */
export function appPorts(app: string, ports: Record<string, number>): Record<string, number> {
  return new Proxy(ports, {
    get(target, name, receiver) {
      // `JSON.stringify` asks everything it is given for a `toJSON`.
      if (typeof name === "string" && name !== "toJSON" && !(name in target))
        throw new Error(
          `\`${app}\` has no port \`${name}\`; it has: ${Object.keys(target).join(", ")}`,
        );
      return Reflect.get(target, name, receiver);
    },
  });
}

/** `values` as strings, without what is unset. */
export function stringValues(values: EnvValues | undefined): Record<string, string> {
  const strings: Record<string, string> = {};
  for (const [key, value] of Object.entries(values ?? {}))
    if (value !== undefined) strings[key] = String(value);
  return strings;
}

/**
 * The environment of a stack's commands: this process's, which holds the
 * root `.env`, under the project's `env` and then each of `layers`.
 */
export function createEnvironment(
  config: Config,
  context: Context,
  ...layers: (EnvValues | undefined)[]
): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {
    ...process.env,
    // The project's own tools, however this launcher was started.
    PATH: [resolve(context.root, "node_modules/.bin"), process.env.PATH]
      .filter(Boolean)
      .join(delimiter),
  };
  for (const layer of [config.env?.(context), ...layers])
    for (const [key, value] of Object.entries(layer ?? {}))
      environment[key] = value === undefined ? undefined : String(value);
  return environment;
}
