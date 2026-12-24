import { createServer } from "node:net";
import { type AppConfig, defaultPorts } from "./config.ts";
import type { State } from "./state.ts";

export interface Reservation {
  port: number;
  release(): Promise<void>;
}

/**
 * Holds a free port until released: `preferred` when it can be had, else any.
 * `preferred` comes from the state file, so anything may be in it.
 */
export function reservePort(preferred?: unknown): Promise<Reservation> {
  const wanted =
    typeof preferred === "number" &&
    Number.isInteger(preferred) &&
    preferred > 0 &&
    preferred < 65536
      ? preferred
      : 0;
  return new Promise((resolveReservation, rejectReservation) => {
    const server = createServer();
    // A client that tries the port meanwhile would keep it from being
    // released: closing waits for every open connection.
    server.on("connection", (socket) => socket.destroy());
    server.once("error", (error) => {
      if (wanted) resolveReservation(reservePort());
      else rejectReservation(error);
    });
    server.listen(wanted, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        rejectReservation(new Error("Failed to reserve a local port"));
        return;
      }
      resolveReservation({
        port: address.port,
        release: () => new Promise((resolveRelease) => server.close(() => resolveRelease())),
      });
    });
  });
}

export interface AppReservations {
  apps: State["apps"];
  /** Frees an app's ports, for the app to take. */
  release(app: string): Promise<void>;
  releaseAll(): Promise<void>;
}

/**
 * Reserves the previous ports while they are free, so URLs survive a restart.
 * During a live `start`, `up` leaves assigned ports alone. Even probing one
 * could block an app that is still building from binding it.
 */
export async function reserveAppPorts(
  apps: Record<string, AppConfig>,
  earlier?: State["apps"],
  { running = false } = {},
): Promise<AppReservations> {
  const wanted = Object.entries(apps).flatMap(([app, { ports }]) =>
    Object.keys(ports ?? defaultPorts).map((name) => ({ app, name })),
  );
  const settled = await Promise.allSettled(
    wanted.map(({ app, name }) => {
      const port = earlier?.[app]?.ports[name];
      return running && port !== undefined ? port : reservePort(port);
    }),
  );
  const held = new Map<string, Reservation[]>();
  const reserved: State["apps"] = {};
  let failure: unknown;
  for (const [index, result] of settled.entries()) {
    const { app, name } = wanted[index]!;
    if (result.status === "rejected") {
      failure ??= result.reason;
      continue;
    }
    const { value } = result;
    const { ports } = (reserved[app] ??= { ports: {} });
    if (typeof value === "number") ports[name] = value;
    else {
      const reservations = held.get(app) ?? [];
      reservations.push(value);
      held.set(app, reservations);
      ports[name] = value.port;
    }
  }

  const release = async (app: string) => {
    const reservations = held.get(app) ?? [];
    held.delete(app);
    await Promise.all(reservations.map((reservation) => reservation.release()));
  };
  const releaseAll = async () => {
    await Promise.all([...held.keys()].map(release));
  };
  if (failure) {
    await releaseAll();
    throw failure;
  }
  return { apps: reserved, release, releaseAll };
}
