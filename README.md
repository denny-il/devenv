# devenv

One command for a project's local stack: Docker Compose services, the apps
that run on the host, and, when asked, HTTPS access from every device on a
Tailscale network.

Every checkout gets a stack of its own, so several worktrees of a project run
side by side. Nothing listens beyond this machine.

Linux and macOS, Node 22.18 or newer. Stacks with Compose services also need
Docker Compose 2.24.4 or newer. Minimal Linux images such as Alpine also need
the `procps` package, because the launcher cannot use BusyBox's `ps`.

## Install

```sh
pnpm add -D @denny-il/devenv
```

```jsonc
// package.json
{ "scripts": { "local": "devenv" } }
```

### Updating

```sh
pnpm update @denny-il/devenv
```

This moves to the newest version the range in `package.json` allows. Before
1.0 a range such as `^0.2.0` covers patch releases only; `--latest` goes past
it.

pnpm prefers versions that have been out for a day, so an update can keep the
older version until then. To get a release at once, exempt the package in the
project's `pnpm-workspace.yaml`:

```yaml
minimumReleaseAgeExclude:
  - "@denny-il/devenv"
```

## Agent skill

The package carries a skill for coding agents that work in a project using
the launcher: the commands and their rules, the config, and how to move a
project onto it. Install it from the installed package, and again after an
update:

```sh
npx skills add ./node_modules/@denny-il/devenv
```

## Commands

| Command                             | What it does                                                                    |
| ----------------------------------- | ------------------------------------------------------------------------------- |
| `devenv up`                         | Starts any services, runs `compose.init`, assigns app ports, and runs `setup`.  |
| `devenv start`                      | Runs every app of a stack that is up, until one stops.                          |
| `devenv start --tailscale`          | The same, with the apps served to this machine's tailnet over HTTPS.            |
| `devenv stop`                       | Stops this worktree's running `start`, if any, and waits until its apps stop.   |
| `devenv status`                     | Shows the services, the URLs, and whether `start` is running.                   |
| `devenv run -- <command>`           | Runs a command with the stack's environment.                                    |
| `devenv test [-- <args>]`           | Runs the tests on a fresh stack of their own, always removed afterwards.        |
| `devenv down`                       | Stops the apps and the services; keeps the services' named volumes.             |
| `devenv reset`                      | Stops the apps and deletes this worktree's containers, volumes, images, state.  |
| `devenv list`                       | Shows every stack on this machine.                                              |
| `devenv prune`                      | Removes the stacks whose checkout is gone, with their data.                     |
| `devenv setup [docker] [tailscale]` | Installs Docker and Tailscale on this machine, and sets them up.                |
| `devenv tailnet info`               | Shows this machine's tailnet name and what keeps it from serving, if anything.  |
| `devenv tailnet serve`              | Serves the given local ports to the tailnet until stopped, without any project. |

The stack has two parts with lifetimes of their own. `up` prepares it: the
services, which keep running under Docker until `down`, and `setup`. When a
service was deleted or renamed in the Compose files, `up` also removes its old
container and anonymous volumes. Named volumes are kept. `start`
runs the apps in the foreground, and they stop with it, by Ctrl-C, a signal,
or `devenv stop`. To restart the apps after a change they do not pick up on
their own, run `devenv stop`, then `devenv start`. Run `devenv up` again first
after changes to the services, `compose.init` or `setup`, such as pulled
migrations, and after a reboot.

`devenv restart` was removed in 0.7.0 and fails with a message naming its
replacement. Before then, `start` also started the services and ran `setup`.

## Setting up a machine

`devenv setup` checks what a stack needs on this machine and installs what is
missing. `devenv setup docker` and `devenv setup tailscale` do one of the two.
It installs Docker and Tailscale with their own installers on Linux, with
Homebrew on macOS. The installers ask for a password.

On Linux it also starts both, signs in to Tailscale, and lets your user run
Docker and serve over Tailscale. What only a person can do is printed: on
macOS opening the two apps and signing in, and on any machine enabling HTTPS
certificates for the tailnet.

Run it again until every line is checked; it changes nothing that is already
in place.

## What a project provides

A project adapts to the launcher, not the other way around.

- **Compose files (optional).** A base file and an overlay per mode. Services publish
  their ports on loopback ports that Docker assigns
  (`ports: [{ target: 5432, host_ip: 127.0.0.1 }]`), never on fixed ones.
  Readiness is a `healthcheck`; a service without one is ready once it runs.
  The launcher names the Compose project, and starts only the services
  outside of profiles.
- **Apps.** Each is a command that takes its ports from its environment and
  listens on `127.0.0.1`: a dev server, or a command that builds and then
  serves the build. Each app picks its own; one stack can mix both.
- **Environment.** One function from the stack to the variables every app and
  command gets, on top of the root `.env`. A git worktree without a `.env`
  gets the main checkout's.

## Host-only apps

A project with no container dependencies omits `compose` (or sets
`compose: { files: [] }` with no overlays). Normal commands never probe or start Docker
for these stacks, including `status`, `down`, `reset` and `test`.

```ts
import { defineConfig } from "@denny-il/devenv";

export default defineConfig({
  name: "app",
  apps: {
    server: {
      command: "pnpm server dev",
      ports: { http: {}, worker: { internal: true } },
      env: (ports) => ({
        HOST: "127.0.0.1",
        PORT: ports.http,
        WORKER_PORT: ports.worker,
      }),
    },
    web: {
      command: "pnpm web dev",
      env: (ports) => ({ HOST: "127.0.0.1", PORT: ports.http }),
    },
  },
  env: ({ root, port, url }) => ({
    APP_CONFIG: `${root}/config.ts`,
    API_ORIGIN: `http://127.0.0.1:${port("server.http")}`,
    WEB_URL: url("web"),
  }),
});
```

`up` runs setup and assigns and remembers ports, so `run` can use the
environment; `start` runs the apps as usual, and `start --tailscale` serves the
public app ports and keeps internal ones private. `status` reports those URLs
and whether `start` is running, not whether each app answers. `down` stops a
running `start`, marks the stack stopped and keeps its ports; `reset` stops a
running `start` and removes the state. App data in host files is left to the
project to manage.

`test` runs `test.setup` and `test.command` with fresh app ports and a
separate context, without starting the apps. `list` calls a prepared
host-only stack `ready`, and host-only orphans can be pruned without Docker.
`list` needs Docker only for dev stacks with containers; `prune` also needs
it for stacks whose tests may have left Docker resources.

Before converting an existing Compose stack, run `reset` to remove its
resources. Older state files remain Compose states; removing `compose` from
the config does not bypass their cleanup, and `reset` can clean them by name.
If the state is unreadable, its mode is unknown: `reset` attempts Docker
cleanup by name. When Docker is unavailable, it resets local state and warns
that the named project may still have containers or volumes to remove.

A config with only `compose.test` files keeps `start`, `up`, `status`, `list`
and `down` independent of Docker. `test`, `reset` and orphan pruning still
need Docker to manage its test stacks. Removing the test files does not
block host apps: saved cleanup metadata is kept until `reset`, so abandoned
test resources can still be removed later, even when the config has changed to
another Docker context. Compose variables are refreshed
on each host-only startup; they freeze when dev Compose services can create
volumes.

## Config

`devenv.config.ts` (or `.js`) in the project root, found from
any directory below it:

```ts
import { defineConfig } from "@denny-il/devenv";

export default defineConfig({
  // Names the Compose projects: `shop-local-<worktree>`, `shop-test-<worktree>-<run>`.
  // Run `reset` before changing it, because a new name starts an empty stack.
  name: "shop",

  compose: {
    files: [".infra/compose.yml"],
    dev: [".infra/compose.local.yml"],
    test: [".infra/compose.test.yml"],
    // Services that do a job and exit. Each runs once the others are ready.
    init: ["create-bucket"],
    // Variables for the Compose files. A stack keeps the values its volumes
    // were created with until `reset`.
    env: {
      POSTGRES_USER: process.env.POSTGRES_USER || "shop",
      POSTGRES_PASSWORD: process.env.POSTGRES_PASSWORD || "shop",
    },
    // Service ports that browsers reach themselves, by target port:
    // `start --tailscale` serves them with the app ports.
    serve: { storage: [9000] },
  },

  // Started by `start` in this order, without waiting for one another. App and
  // port names cannot contain a dot.
  apps: {
    api: {
      command: "pnpm --filter api dev",
      // `internal` ports are reserved, but neither listed nor served.
      ports: { proxy: {}, worker: { internal: true } },
      env: (ports) => ({
        API_HOST: "127.0.0.1",
        API_PORT: ports.proxy,
        WORKER_PORT: ports.worker,
      }),
    },
    // Without `ports`, an app has one port named `http`.
    web: {
      command: "pnpm --filter web dev",
      env: (ports) => ({ HOST: "127.0.0.1", PORT: ports.http }),
      // Optional: `start` reports the stack ready once this answers.
      ready: { path: "/" },
    },
  },

  env: ({ service, vars, url, project }) => ({
    DATABASE_URL: `postgresql://${vars.POSTGRES_USER}:${vars.POSTGRES_PASSWORD}@127.0.0.1:${service("postgres").port(5432)}/shop`,
    API_URL: `${url("api.proxy")}/api`,
    WEB_URL: url("web"),
    // The origin of a port in `compose.serve`, which signed URLs name.
    S3_ENDPOINT: service("storage").url(9000),
    // Browsers share cookies across ports: a name per worktree keeps their
    // sessions apart.
    COOKIE_PREFIX: project,
  }),

  // Run by `up` once the services are up.
  setup: ["pnpm database migrate", "pnpm database seed"],

  test: {
    setup: ["pnpm database migrate"],
    // Arguments after `devenv test --` are added; a function decides itself.
    command: "vitest --run",
    env: { DATABASE_TESTS: "true" },
    // Compose variables of the test stack alone, over `compose.env`.
    compose: { env: { POSTGRES_PASSWORD: "test" } },
  },

  // Printed under the URLs by `start` and `status`.
  info: () => ({ "Sign-in": "admin@shop.local / admin" }),
});
```

A command is a line for the shell, or a list of a program and its arguments.

The functions get the stack as a context:

| Member                       | What it is                                                         |
| ---------------------------- | ------------------------------------------------------------------ |
| `service(name).port(target)` | The loopback port Docker published a service's port on.            |
| `service(name).url(target)`  | The origin that port answers at, for one in `compose.serve`.       |
| `port(ref)`                  | An app's port: `'api.proxy'`, or `'web'` for an app with one port. |
| `url(ref)`                   | The origin that port answers at.                                   |
| `vars`                       | The Compose variables as the stack uses them.                      |
| `project`                    | The stack's Compose project name.                                  |
| `root`                       | The project root.                                                  |
| `tailnet`                    | This machine's tailnet name, under `start --tailscale`.            |

Both `url`s are `http://localhost:<port>`, or `https://<tailnet>:<port>` under
`start --tailscale`.

## How a stack behaves

- **Ports.** Docker assigns the services' ports; the launcher picks free
  ports for the apps and uses the same ones on the next run while they are
  free, so URLs open elsewhere keep working.
- **State.** Each stack's ports and Compose variables are kept in
  `~/.local/state/devenv/stacks/<project>.json` (under `$XDG_STATE_HOME` when
  that is set), not in the checkout. So the credentials are in no workspace,
  and a stack can still be found after its checkout is gone.
- **Readiness.** The apps start in order without waiting for one another.
  An app with `ready` counts as ready once its port accepts a connection,
  or, with a `path`, answers it over HTTP with a status below 400. `start`
  prints the URLs once every such app is ready, and before that only that
  it is waiting. An app without `ready` is reported as started, which
  says nothing about whether it answers yet. An app that exits before it
  is ready, or is not ready within its `timeout` (300 seconds unless
  given), fails the start and stops the stack.
- **Stopping.** Each app's process group gets one SIGINT, whatever stopped
  `start`, and `start` ends with
  `Stopped (<signal>): <apps>`. `devenv stop` stops the worktree's running
  `start` from anywhere, and `devenv start` runs the apps again; the
  services keep running throughout. Ten
  seconds later, what is still running in an app's process group is
  killed, even when the app's command itself has already exited: a server
  that is stopping a build it started gets the whole ten seconds. Any app
  stopping stops the stack.
- **Tests.** Each run has a Compose project of its own, removed when the run
  ends, on Ctrl-C too, with the images built for it. A run that was killed
  outright is cleaned up by the next one, or by `reset`, along with any
  `compose.init` job it left running.
- **`.env` in a worktree.** `.env` is not checked out, so a git worktree
  starts without one. Until it has its own, the main checkout's is loaded,
  and a line says so. An empty `.env` in the worktree turns that off.

## Tailscale

`devenv start --tailscale` serves every app port that is not `internal` as
`https://<machine>.<tailnet>.ts.net:<port>`. Those are the app URLs for the
run, on this machine too.

A Compose service that browsers reach themselves, such as object storage
whose signed URLs name its origin, is served the same way once its port is
named in `compose.serve`: under the number of the loopback port Docker
published it on, before any app starts, and until `start` stops.
`service(name).url(target)` is its origin, and `start` and `status` list it
under the app URLs. When `devenv up` recreates such a service while a
`start --tailscale` runs, Docker publishes it on another port: `up` then
stops that `start`, which would otherwise keep serving the old port, and it
has to be run again.

Once per tailnet and machine:

- Enable HTTPS certificates on the tailnet's
  [DNS page](https://login.tailscale.com/admin/dns).
- On Linux, allow your user to serve: `sudo tailscale set --operator=$USER`.

The first request to a new name can take half a minute while its certificate
is issued. The entries disappear when the launcher stops; nothing here ever runs
`tailscale serve reset`, which would wipe every project's entries.

Everyone who can reach this machine on the tailnet reaches the stack. For a
Vite dev server the launcher sets `__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS`, so
it accepts the tailnet name without a config change.

## Every stack on the machine

`devenv list` shows each stack with its checkout and whether it is running,
stopped or orphaned. A stack is orphaned once its checkout is gone, which
happens when a worktree is deleted without `devenv reset`: its containers and
volumes stay in Docker with nothing left to manage them.

`devenv prune` lists the orphans and, after a yes, removes them with their
data and built images. It stops any `start` that still runs for one of them.
If one cannot be removed, `prune` reports it and goes on with the rest. A
checkout that was moved, or sits on a disk that is not mounted, looks the same
as a deleted one, so read the list before agreeing. Without a terminal it
removes nothing unless given `--yes`.

## Under a sandbox

An agent that runs commands in a sandbox needs writing to
`~/.local/state/devenv`, plus the Docker socket for Compose stacks. Without
the second, a command stops before starting anything and names the directory.

It should also be allowed to run `ps`. Without it, `run`, `status` and `up` go
by what a `start` has recorded and warn that it is unverified. `start` refuses,
and so does any command that would have to stop a recorded `start`, because it
could signal the wrong process.

## Working on this package

```sh
pnpm check && pnpm test
```

`skills/use-devenv` describes the launcher to agents in the projects that use
it. Change it together with the behaviour it describes.

Releases are published by the `Publish` workflow, dispatched by hand on
`main`, with npm trusted publishing. A release PR bumps the version first;
the workflow checks that its input matches `package.json`, runs the checks
and tests, builds `dist/` (which is not committed), publishes, and then tags
the commit and creates its GitHub release. A rerun finishes a release that
failed partway, and never publishes over another one:

```sh
pnpm version patch --no-git-tag-version   # or minor; merged in a PR
gh workflow run publish.yml --ref main -f version=<version>
```

`.agents/skills/release` gives an agent the same steps, with what to check
first and what to do when one fails.
