# Tailscale and machine setup

## `devenv start --tailscale`

Serves every app port that is not `internal`, and every service port named
in `compose.serve`, as `https://<machine>.<tailnet>.ts.net:<port>`, with the
same port number as locally. The apps and Docker keep listening on
`127.0.0.1`; Tailscale forwards to them.

- Those are the URLs for the whole run, on this machine too. `url()` and
  `service(name).url(target)` in the config return them, so apps are
  configured with the tailnet origins. One run uses one host name: mixing
  `localhost` and the tailnet name breaks cookies and baked-in API URLs,
  and an `http://localhost` media URL on an HTTPS page is blocked as mixed
  content.
- Serving starts before the apps, so a missing permission or a port already
  served fails at once.
- A served port does not show in `tailscale serve status`, which lists only
  entries set in the background. `devenv status` lists the origins; to see
  that one answers, request it.
- `start --tailscale` also works for a stack without apps. It serves the
  service ports until it is stopped.
- When `up` recreates a served service while `start --tailscale` runs,
  Docker publishes it on another port. `up` then stops that `start` with a
  warning naming the port, since its tailnet entry forwards to the old one
  and its apps were told the old origin. Run `start --tailscale` again. A
  container that is recreated or restarted outside the launcher is not
  noticed: run `up`, as after a reboot.
- `setup` is run by `up`, not `start`, and gets the local URLs: it reaches
  the services and apps on this machine, whatever serves them.
- The entries exist only while `start` runs. Nothing is left to clean up,
  unless the launcher is killed outright (`kill -9`): then its apps and its
  `tailscale serve` processes keep running until they are stopped by hand.
- The first request to a name can take about half a minute, while its
  certificate is issued.
- Until an app listens, its URL answers 502. A `ready` check goes to the
  app's local port, not through Tailscale.

Everyone who can reach the machine on the tailnet, including users it is
shared with, reaches the stack. Turn it on when the user asks for access from
another device, not by default.

Never run `tailscale serve reset`: the serve configuration is shared by the
whole machine, and that command wipes every project's entries.

## `devenv setup`

Checks what a stack needs on this machine, installs what is missing, and
prints one line per requirement. `devenv setup docker` or
`devenv setup tailscale` does one of the two. It changes nothing that is already in place,
so run it again until every line is checked.

- **Linux:** installs Docker and Tailscale with their own install scripts,
  starts both services, adds the user to the `docker` group, signs in to
  Tailscale, and makes the user Tailscale's operator. It asks for the sudo
  password, so run it in a terminal the user can type in.
- **macOS:** installs Docker Desktop and Tailscale with Homebrew, and prints
  the rest (open both apps, sign in) as steps for the user.
- **Left to a person everywhere:** enabling HTTPS certificates for the
  tailnet, and logging out and back in after joining the `docker` group.

## Prerequisites, once per tailnet and machine

- HTTPS certificates enabled on the tailnet's DNS page:
  https://login.tailscale.com/admin/dns
- On Linux, the user allowed to serve:
  `sudo tailscale set --operator=$USER`

`devenv tailnet info` reports whether certificates are on. A missing operator
permission shows only when serving is tried, or in `devenv setup tailscale`.

## Failure messages

| Message                                       | Meaning and remedy                                                                          |
| --------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `Tailscale is not connected`                  | Run `tailscale up`, or `devenv setup`.                                                      |
| `HTTPS certificates are off for this tailnet` | Enable them in the admin console. Only a tailnet admin can.                                 |
| `Tailscale does not let this user serve`      | The operator is not set. Run the `sudo tailscale set --operator=$USER` it prints.           |
| `Port N is already served`                    | Another project, or a leftover `tailscale serve`, holds that port. Stop it and start again. |
| `Docker no longer publishes … on the port …`  | `up` moved a served service port and stopped `start --tailscale`. Run it again.             |
| `… has no origin: name it in compose.serve`   | `service(name).url(target)` on a port the config does not serve. Add it to `compose.serve`. |
| `Tailscale did not start serving port N`      | It did not answer in 15 seconds. Check `tailscale status`.                                  |

## `devenv tailnet serve <port>…`

Serves any local ports the same way without a project, until stopped. Useful
for a server that the launcher does not run. A Compose service of the stack
belongs in `compose.serve` instead.
