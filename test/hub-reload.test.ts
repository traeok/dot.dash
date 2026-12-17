import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import type { AlertSink } from "../src/server/alerts";
import { type Config, type MachineConfig, parseConfig, readEnv } from "../src/server/config";
import { Hub } from "../src/server/hub";
import { LocalSource, RemoteSource, type SourceEvent } from "../src/server/sources";
import type { StreamEvent } from "../src/shared/types";

// A config reload builds a new hub and stops the old one, while one alert engine
// serves both. Whatever the old hub was still waiting for when it was stopped
// must go nowhere: the new hub only forwards changes, so it would never correct
// a late "unreachable" from the old one.

/** A promise with its resolver on the outside. */
function gate<T = void>() {
  let open!: (value: T) => void;
  const opened = new Promise<T>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

/** Resolves to false when `promise` has not settled within `ms`. */
function settles(promise: Promise<unknown>, ms: number): Promise<boolean> {
  return Promise.race([promise.then(() => true), Bun.sleep(ms).then(() => false)]);
}

/** Long enough for an answer on the loopback to be read and acted on. */
const LANDED = 150;

const AGENT_STATE = {
  info: null,
  sample: null,
  fs: [],
  docker: { available: true, error: null },
  containers: [],
};

/** One request the stand-in is holding: the test decides when and how it is answered. */
interface Held {
  path: string;
  answer(response: Response): void;
  /** Settles when the caller hangs up before an answer was sent. */
  hungUp: Promise<void>;
}

let held: Held[] = [];
let arrival = gate<Held>();
/** What the stand-in does with a request it is not asked to hold. */
let reply: ((path: string) => Response) | null = null;

/** Stands in for a dot.dash agent and for a checked service. */
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    const path = new URL(request.url).pathname;
    if (reply) return reply(path);
    const answered = gate<Response>();
    const hungUp = gate();
    request.signal.addEventListener("abort", () => hungUp.open());
    const entry: Held = { path, answer: answered.open, hungUp: hungUp.opened };
    held.push(entry);
    arrival.open(entry);
    return answered.opened;
  },
});
afterAll(() => server.stop(true));

const origin = `http://127.0.0.1:${server.port}`;
const failure = () => Response.json({ error: "the agent fell over" }, { status: 500 });

/** Records everything a hub tells the alert engine. */
function recorder() {
  const calls: unknown[][] = [];
  const sink: AlertSink = {
    machineStatus: (...args) => void calls.push(["machineStatus", ...args]),
    containers: (id, docker) => void calls.push(["containers", id, docker]),
    service: (state) => void calls.push(["service", state.id, state.status]),
  };
  return { calls, sink };
}

const env = readEnv({ DOTDASH_STATIC: "/nonexistent" });
const remoteOnly = (extra = ""): Config =>
  parseConfig(`machines:\n  - id: atlas\n    url: ${origin}\n${extra}`, "/nonexistent", {});

const hubs: Hub[] = [];
function hub(config: Config, sink: AlertSink): Hub {
  const made = new Hub(config, env, sink);
  hubs.push(made);
  return made;
}

afterEach(() => {
  for (const made of hubs.splice(0)) made.stop();
  // Let go of anything still held, so no request outlives its test.
  for (const entry of held) entry.answer(failure());
  held = [];
  arrival = gate<Held>();
  reply = null;
});

describe("a hub that was stopped", () => {
  test("while running, it does report a machine that cannot be reached", async () => {
    const { calls, sink } = recorder();
    reply = failure;
    hub(remoteOnly(), sink).start();
    for (let waited = 0; calls.length === 0 && waited < 2000; waited += 10) await Bun.sleep(10);
    expect(calls).toEqual([["machineStatus", "atlas", false, "the agent fell over"]]);
  });

  test("tells the alert engine nothing when a poll in flight fails after stop()", async () => {
    const { calls, sink } = recorder();
    const old = hub(remoteOnly(), sink);
    const seen: StreamEvent[] = [];
    old.start();
    const poll = await arrival.opened;
    expect(poll.path).toBe("/api/agent/state");

    // The reload: the old hub is stopped with its poll still unanswered.
    old.stop();
    old.subscribe((event) => seen.push(event));
    poll.answer(failure());
    await Bun.sleep(LANDED);

    expect(calls).toEqual([]);
    expect(seen).toEqual([]);
    expect(old.snapshot({ user: null, canAct: false }).machines[0]).toMatchObject({
      online: false,
      error: null,
    });
  });

  test("ignores whatever a source still hands it", () => {
    // The hub's own guard, whatever the source does: catch what the hub gives the source.
    let emit: (event: SourceEvent) => void = () => {};
    const start = spyOn(RemoteSource.prototype, "start").mockImplementation((given) => {
      emit = given;
    });
    try {
      const { calls, sink } = recorder();
      const old = hub(remoteOnly(), sink);
      const seen: StreamEvent[] = [];
      old.start();
      emit({ type: "status", online: true, error: null });
      expect(calls).toEqual([["machineStatus", "atlas", true, null]]);

      old.stop();
      old.subscribe((event) => seen.push(event));
      emit({ type: "status", online: false, error: "Not answering" });
      emit({ type: "ctr", docker: { available: false, error: "gone" }, containers: [] });

      expect(calls).toEqual([["machineStatus", "atlas", true, null]]);
      expect(seen).toEqual([]);
      expect(old.snapshot({ user: null, canAct: false }).machines[0]).toMatchObject({
        online: true,
        docker: { available: false, error: null },
      });
    } finally {
      start.mockRestore();
    }
  });

  test("tells the alert engine nothing when a service check fails after stop()", async () => {
    const { calls, sink } = recorder();
    // Park the machine's poll so only the check is in play.
    const start = spyOn(RemoteSource.prototype, "start").mockImplementation(() => {});
    try {
      const old = hub(remoteOnly(`services:\n  - name: Wiki\n    url: ${origin}/wiki\n`), sink);
      old.start();
      const check = await arrival.opened;
      expect(check.path).toBe("/wiki");

      old.stop();
      check.answer(new Response("down", { status: 502 }));
      await Bun.sleep(LANDED);

      expect(calls).toEqual([]);
      expect(old.snapshot({ user: null, canAct: false }).services[0]?.status).toBe("pending");
    } finally {
      start.mockRestore();
    }
  });
});

describe("a remote source that was stopped", () => {
  const machine = { id: "atlas", url: origin } as MachineConfig;

  test("hangs up on the poll in flight and reports nothing", async () => {
    const events: SourceEvent[] = [];
    const source = new RemoteSource(machine, 1000);
    source.start((event) => events.push(event));
    const poll = await arrival.opened;

    source.stop();
    expect(await settles(poll.hungUp, 2000)).toBe(true);
    poll.answer(failure());
    await Bun.sleep(LANDED);

    expect(events).toEqual([]);
  });

  test("reports nothing when stop() lands while the answer is being read", async () => {
    const events: SourceEvent[] = [];
    const source = new RemoteSource(machine, 1000);
    source.start((event) => events.push(event));
    const poll = await arrival.opened;

    // Send the headers and half the body, then stop before the rest arrives.
    const body = JSON.stringify(AGENT_STATE);
    const rest = gate();
    const encoder = new TextEncoder();
    poll.answer(
      new Response(
        new ReadableStream({
          async start(controller) {
            controller.enqueue(encoder.encode(body.slice(0, 10)));
            await rest.opened;
            controller.enqueue(encoder.encode(body.slice(10)));
            controller.close();
          },
        }),
        { headers: { "content-type": "application/json" } },
      ),
    );
    await Bun.sleep(LANDED);
    source.stop();
    rest.open();
    await Bun.sleep(LANDED);

    expect(events).toEqual([]);
  });

  test("does not poll again", async () => {
    const source = new RemoteSource(machine, 1000);
    source.start(() => {});
    const poll = await arrival.opened;
    source.stop();
    poll.answer(failure());
    arrival = gate<Held>();
    expect(await settles(arrival.opened, 1300)).toBe(false);
  });
});

describe("a local source that was stopped", () => {
  test("reports nothing, even when stop() lands before it has finished starting", async () => {
    const events: SourceEvent[] = [];
    const config = parseConfig("", "/nonexistent", {});
    const source = new LocalSource(
      config.machines[0] as MachineConfig,
      config,
      // Nothing listens here, so a poll of Docker fails at once.
      readEnv({ DOCKER_HOST: "unix:///nonexistent/docker.sock" }),
    );
    source.start((event) => events.push(event));
    source.stop();
    await Bun.sleep(LANDED * 2);
    expect(events).toEqual([]);
  });
});
