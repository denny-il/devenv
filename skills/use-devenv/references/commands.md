# Commands

All commands find `devenv.config.ts` (or `.js`) in the current directory or
any directory above it; that directory is the project root. The root `.env` is
loaded first, and variables already set in the environment win over it.

In a git worktree that has no `.env` at its root, the one at the same place in
the main checkout is loaded instead, and a line on stderr names it. A `.env`
in the worktree, even an empty one, is used alone: the two are never merged.
This needs git 2.36 or newer.

`list`, `prune`, `setup` and `tailnet` need no project.

The launcher uses `ps` to track running processes. It works with the `ps` of
macOS and of procps on Linux, but not with BusyBox's, and `start` refuses to
run without a working one. In Alpine images, install it with `apk add procps`.

A sandbox may forbid `ps`. When a `start` is recorded, `run`, `status` and `up`
then use its URLs and ports, and warn that it is unverified. `stop`, `down`,
`reset` and `prune` refuse to act on it, because they could signal the wrong
process. `start` always needs `ps`. `up` also fails if it would have to stop a
`start --tailscale`. Run these outside the sandbox.

| Command                             | What it does                                                                         |
| ----------------------------------- | ------------------------------------------------------------------------------------ |
| `devenv up`                         | Starts the services, runs `compose.init`, assigns the app ports, runs `setup`.       |
| `devenv start [--tailscale]`        | Runs every app of a stack that is up, until one stops.                               |
| `devenv stop`                       | Stops this worktree's running `start`, if any, and waits until it has ended.         |
| `devenv status`                     | Lists the containers, whether `start` runs, the URLs and the `info` lines.           |
| `devenv run -- <command>`           | Runs a command with the stack's environment.                                         |
| `devenv test [-- <args>]`           | Runs the tests on a fresh stack that is always removed.                              |
| `devenv down`                       | Stops `start`, then the services; keeps named volumes, credentials and app ports.    |
| `devenv reset`                      | Stops `start`; removes containers, volumes, built images, the state, killed tests.   |
| `devenv list`                       | Shows every stack on this machine.                                                   |
| `devenv prune [--yes]`              | Removes the stacks whose checkout is gone, with their data.                          |
| `devenv setup [docker] [tailscale]` | Installs and sets up Docker and Tailscale on this machine; both unless one is named. |
| `devenv tailnet info [--json]`      | Prints this machine's tailnet name and what keeps it from serving.                   |
| `devenv tailnet serve <port>…`      | Serves local ports to the tailnet over HTTPS until stopped.                          |

`devenv restart` no longer exists; it fails with a message naming
`devenv stop`, then `devenv start`.

## Host-only stacks

When `compose` is omitted, or all its file lists are empty, all stack commands
skip Docker and otherwise behave as usual. `status` prints assigned URLs, not
app liveness; `reset` removes state, not files the apps wrote on the host;
`test` runs its setup and command with fresh ports, without launching apps or
services.

`list` reports host-only stacks as `ready` (environment prepared) or
`stopped`. It and `prune` skip Docker when only host-only states are involved.
With only `compose.test` files, the dev stack is still host-only: `start`,
`up`, `status`, `list` and `down` skip Docker. `test`, `reset` and orphan
pruning need Docker for the test resources. Removing the test files keeps
host apps usable without Docker; saved cleanup metadata remains until
`reset` so abandoned test resources can still be found.

Older states still imply Compose and need Docker for cleanup even if the
config has since removed Compose. Run `reset` before switching such a stack
to host-only apps. Unreadable state has an unknown mode: `reset` attempts
Docker cleanup by name. If Docker is unavailable, it resets local state and
warns which project may still have containers or volumes to remove.

## How a stack is prepared

`up` does these in order, stops at the first that fails, and returns:

1. Starts any Compose services and waits until each is healthy. Containers of
   services that were deleted or renamed in the Compose files are removed
   first, with their anonymous volumes. Named volumes are kept.
2. Runs any `compose.init` services, each to its end.
3. Assigns a port to every app port. While `start` runs, its ports are kept.
   Otherwise the stack gets the ports it had before, except any that another
   process has taken since.
4. Runs the `setup` commands, with the local URLs: `url()` and
   `service(name).url(target)` return `http://localhost:<port>` even while a
   `start --tailscale` serves the stack.

It fails after step 3 when `compose.serve` names a service or port the stack
does not publish.

Run it in a new checkout, after changes to the services, their init jobs or
`setup` (pulled migrations, say), after `down`, and after a reboot, when
Docker may not have started the containers again. Running it while `start`
runs keeps the apps' ports and URLs. A failed setup step leaves the stack up,
so `run` can be used to look into it, and `up` runs every step again.

A failed service or init job does not take down a stack that was already up.
`run` and a running `start` keep working with the services that are left.
Ctrl-C or SIGTERM stops the current step, waits for it to end, and exits 1.

One case stops a running `start`: it was started with `--tailscale`, and
`up` recreated or removed a service whose port it serves. Docker then
publishes that service on another port, or not at all. `up` warns, stops that
`start` as `devenv stop` would, and goes on. Run `start --tailscale` again
afterwards. What counts is the `compose.serve` that `start` began with, and
this happens even when `up` itself fails later.

## How a stack starts

`start` needs a stack that is up: before `up`, and after `down`, it refuses
with "The stack is not up: run `devenv up` first". It neither starts nor
checks the services, and does not run `setup`. It prints
`Stack <name> (pid <pid>)`, then does these in order, and stops at the first
that fails:

1. Reserves a port for every app port, the same ones as last time while they
   are free.
2. With `--tailscale`, serves the app ports, and the service ports in
   `compose.serve`, to the tailnet.
3. Starts the apps in config order, each without waiting for the one
   before it.
4. Waits until every app with a `ready` check answers, then prints
   `Ready: <apps>`, `Started, without a readiness check: <apps>` for the
   others, and the URLs: the apps', then the origins of the service ports in
   `compose.serve`, then the `info` lines.

While it waits, it prints `Waiting for <apps> to be ready` and no URLs. An
app without a check is only known to have started: it may still be building
or compiling. Wait for its own "listening" line, or poll its URL.

In a stack without apps, `start --tailscale` serves the ports in
`compose.serve` until it is stopped. Without `--tailscale` it has nothing to
do and ends at once.

An app fails the start when its program is missing. An app with a check also
fails it by exiting before it is ready, or by not being ready within its
timeout. Each of these stops the stack with a message naming the app. The exit
status is the app's (1 if that was 0), or 1 after a timeout.

An app that builds and then serves, such as a production preview, stays one
command: it builds with the app's environment, so URLs baked into the build
are the stack's. Give it a `ready` check so the stack is reported ready only
once it serves.

## How a stack stops

- Ctrl-C, SIGTERM, a closed terminal or `devenv stop` sends one SIGINT to
  each app's process group, as Ctrl-C at a terminal would. Ten seconds later
  whatever is left in the group is killed, even after the app's command
  exited, so a server finishing its own cleanup is not cut short. A second
  signal kills at once.
- A process an app moved into a process group of its own is the app's to
  stop; the launcher reaches only the app's group.
- Any app exiting stops the whole stack, with a line naming it.
- Once every app has stopped, it prints `Stopped (<signal>): <apps>`, or
  `Stopped: <apps>` when an app stopped the stack, so the end of the output
  states the outcome. pnpm 11 prints `[ELIFECYCLE] Command failed` for an
  app it runs that is stopped, when its script shell is dash, as on most
  Linux machines; pnpm 12 does not. When `start` exits 0, it is not a
  failure.
- `start` exits 0 when it was stopped by a signal, including while waiting
  for readiness, and otherwise with the exit status of the app
  that stopped the stack, or 1 for a failed start.
- Any Compose services keep running after `start` ends. `down` stops them
  and removes their anonymous volumes, which no later container gets back.
  The prepared environment remains usable by `run`, and by the next
  `start`, until `down` or `reset`.

## `stop`, and restarting the apps

- `start` records its PID in the stack's state, and `status` shows it while
  it runs. A second `start` for the same worktree refuses to run while one
  is.
- `stop` sends that `start` SIGINT, as Ctrl-C would, and returns once it has
  ended, which takes until its apps have stopped, at most the ten-second
  grace period; it fails if `start` is still running 15 seconds later.
  It finds the right process in each worktree, as each has its own state.
  It ends with ``Stopped `devenv start` (pid <pid>)``. With no `start`
  running, it says so and exits 0. The services keep running.
- After a `kill -9` of `start`, its apps keep running and holding their
  ports, and `stop` finds nothing to stop. Stop them by hand before the next
  `start`, or it gets other ports.
- `status` prints `The stack is stopped.` after `down`, and
  ``No `devenv start` is running; the apps answer here while one runs them:``
  when the stack is up without its apps.
- `down` and `reset` stop a running `start` the same way before they touch
  the services.
- To restart the apps, run `devenv stop`, then `devenv start`; with
  `devenv up` in between when the services, their init jobs or `setup`
  changed. The new `start` gets the same ports, as `stop` waits until the
  old apps have released them.
- The stopped `start` prints its closing `Stopped (SIGINT): <apps>` line,
  and its apps' shutdown output, to its own output, not to `stop`'s.
- Once a running `start` is ready, `status` shows the `info` lines it
  printed, as its environment made them. Before that, and with no `start`
  running, `status` evaluates `info` itself.

## `run`

- Needs a stack that is up: run `up` first. After `down` it refuses. It
  does not need `start`.
- The command gets the environment from the project's `env` function, on top
  of the root `.env`, with `node_modules/.bin` of the root on `PATH`. Its
  URLs are the stack's at the time: tailnet origins while a
  `start --tailscale` runs, local ones otherwise.
- It does not get an app's own `env` (its port, say); that belongs to `start`.
- At a terminal, Ctrl-C reaches the command directly. When neither input,
  output nor errors are a terminal, a stop signal sent to `devenv run` goes to
  everything the command started, including its background jobs. Whatever is
  left 5 seconds after the command itself has ended is killed.
- Background jobs of a command that ends on its own are left running.
- The exit status is the command's.

## `test`

- Uses the base Compose files plus the `test` overlay, under a Compose project
  made for this run. `start` and `test` can run at the same time.
- Runs `test.setup`, then `test.command`. Arguments after `--` are added to a
  plain command; a function command receives them and decides. Their URLs
  are local ones; nothing of a test stack is served to the tailnet.
- The stack is removed on success, failure and Ctrl-C, with the images
  Compose built for it; the next run builds them again from the build cache.
  A run that was killed outright, with any `compose.init` job it left
  running, is cleaned up by the next `devenv test` in the same worktree, by
  `reset`, or, once the checkout is gone, by `prune` if the checkout had a
  dev stack.
- The exit status is the test command's, or 130 after Ctrl-C. Ctrl-C while the
  stack is being removed also gives 130, and the removal still finishes.
- A service's `pre_stop` hook runs before the stack is removed. If it fails,
  the stack is still removed and the run fails.

## `list` and `prune`

- `list` prints every stack on the machine: its Compose project, whether it
  is `running`, `ready`, `stopped` or `orphaned`, and its checkout.
- A stack is orphaned once its checkout no longer exists, typically a
  worktree deleted without `devenv reset`. Its containers, volumes and built
  images are still in Docker.
- When Docker does not answer for a stack, `list` shows it as `unknown`, says
  why, still shows the others and exits 1.
- `prune` lists the orphans and asks before removing their containers,
  volumes, network, built images and state. It stops any `start` that
  still runs for one of them first. Without a terminal it refuses unless given
  `--yes`.
- If an orphan cannot be removed, `prune` reports it, goes on with the rest and
  exits 1. Its state is kept, so `prune` can be run again.
- `list` and `prune` ask the Docker that a stack's own `compose.env` names, with
  `DOCKER_HOST` or `DOCKER_CONTEXT` for example.
- `reset` and `prune` look for killed test runs on every Docker that
  `compose.env` or `test.compose.env` named when `up` or `test` ran since the
  last `reset`. If one of them does not answer, they fail and keep the state,
  so they can be run again.
- Two cases are not recorded. A Docker chosen only by the shell or the root
  `.env` has to be chosen again for `reset` and `prune`. A checkout where `up`
  has never run has no state, so run `reset` before deleting it if a test run
  was killed there.
- A checkout that was moved, or is on a disk not mounted now, is reported as
  orphaned too. A checkout in a directory this user cannot read is not. Show
  the user the list; do not pass `--yes` on your own.

## State

- `~/.local/state/devenv/stacks/<project>.json` holds a stack's checkout
  path, published service ports, app ports, the Compose variables it was
  created with, and the PID of a running `start`. `$XDG_STATE_HOME` replaces `~/.local/state` when set. Nothing
  is written into the checkout.
- A command that cannot write there stops before it starts anything.
- Compose projects are named `<name>-local-<id>` and
  `<name>-test-<id>-<pid>-<run>`, where `<id>` is derived from the checkout's
  path. Moving or copying a checkout therefore starts a new, empty stack.
- Changing `name` in the config also starts a new, empty stack. Run `reset`
  first, because under the new name `reset` does not find the old stack. `list`
  still shows it, and `prune` can remove it once the checkout is gone.
- `down` and `reset` stop the services with the Compose files, so that
  `pre_stop` hooks run, and then remove the stack by its project name. If a hook
  fails, they stop there and keep everything. If the files are missing or
  broken, the stack is removed without the hooks.
