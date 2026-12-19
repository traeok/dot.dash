import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { parseConfig, readEnv } from "../src/server/config";
import { Hub } from "../src/server/hub";
import { RemoteSource, type SourceEvent } from "../src/server/sources";
import type { ContainerInfo, StreamEvent } from "../src/shared/types";

// The hub keeps each container's recent readings for the first snapshot a browser gets;
// the stream carries the latest reading only. Network traffic is kept as two arrays,
// download and upload, with one reading at the same index in both.

const CONTAINER: ContainerInfo = {
  id: "4f1d0c9a7b2e",
  name: "app",
  label: "App",
  image: "app:1.2",
  state: "running",
  health: null,
  exitCode: null,
  oomKilled: false,
  muted: false,
  startedAt: 1_750_000_000_000,
  finishedAt: null,
  createdAt: 1_749_000_000_000,
  restarts: 0,
  project: null,
  group: null,
  ports: [],
  url: null,
  icon: null,
  self: false,
  cpu: 5,
  mem: 64_000_000,
  memLimit: null,
  netRx: null,
  netTx: null,
  cpuHistory: [],
  memHistory: [],
  netRxHistory: [],
  netTxHistory: [],
};

const DOCKER = { available: true, error: null };
const env = readEnv({ DOTDASH_STATIC: "/nonexistent" });
// The source is replaced below, so nothing is ever asked of this address.
const config = parseConfig(
  "machines:\n  - id: atlas\n    url: http://127.0.0.1:1\n",
  "/nonexistent",
  {},
);

let stop: (() => void) | null = null;
afterEach(() => {
  stop?.();
  stop = null;
});

/** A hub whose one machine reports whatever the test hands `emit`. */
function feed() {
  let emit: (event: SourceEvent) => void = () => {};
  const start = spyOn(RemoteSource.prototype, "start").mockImplementation((given) => {
    emit = given;
  });
  const hub = new Hub(config, env, null);
  const events: StreamEvent[] = [];
  hub.subscribe((event) => events.push(structuredClone(event)));
  hub.start();
  stop = () => {
    hub.stop();
    start.mockRestore();
  };
  const containers = () => hub.snapshot({ user: null, canAct: false }).machines[0]?.containers;
  const send = (...list: Partial<ContainerInfo>[]) =>
    emit({ type: "ctr", docker: DOCKER, containers: list.map((c) => ({ ...CONTAINER, ...c })) });
  return { send, containers, events };
}

const rates = (rx: number | null, tx: number | null) => ({ netRx: rx, netTx: tx });

describe("a container's network history at the hub", () => {
  test("holds every reading, in order, in the first snapshot", () => {
    const { send, containers } = feed();
    send(rates(100, 10));
    send(rates(200, 20));
    send(rates(300, 30));

    const [app] = containers() ?? [];
    expect(app?.netRxHistory).toEqual([100, 200, 300]);
    expect(app?.netTxHistory).toEqual([10, 20, 30]);
    expect(app?.cpuHistory).toEqual([5, 5, 5]);
  });

  test("adds a reading to neither array when either rate is missing", () => {
    const { send, containers } = feed();
    send(rates(100, 10));
    send(rates(null, 20));
    send(rates(300, null));
    send(rates(null, null));
    send(rates(500, 50));

    const [app] = containers() ?? [];
    expect(app?.netRxHistory).toEqual([100, 500]);
    expect(app?.netTxHistory).toEqual([10, 50]);
    // The other readings go on regardless.
    expect(app?.cpuHistory).toHaveLength(5);
  });

  test("a container without networks has none", () => {
    const { send, containers } = feed();
    send(rates(null, null));
    send(rates(null, null));
    const [app] = containers() ?? [];
    expect(app?.netRxHistory).toEqual([]);
    expect(app?.netTxHistory).toEqual([]);
    expect(app?.cpuHistory).toHaveLength(2);
  });

  test("keeps as many readings as for CPU and memory, dropping the oldest", () => {
    const { send, containers } = feed();
    for (let i = 1; i <= 160; i++) send({ cpu: i, ...rates(i * 100, i) });

    const [app] = containers() ?? [];
    expect(app?.cpuHistory).toHaveLength(150);
    expect(app?.netRxHistory).toHaveLength(150);
    expect(app?.netTxHistory).toHaveLength(150);
    expect(app?.netRxHistory[0]).toBe(1100);
    expect(app?.netRxHistory.at(-1)).toBe(16_000);
    expect(app?.netTxHistory[0]).toBe(11);
    expect(app?.netTxHistory.at(-1)).toBe(160);
  });

  test("forgets a container that is gone", () => {
    const { send, containers } = feed();
    const other = { id: "9e8d7c6b5a41", name: "db", ...rates(7, 3) };
    send({ ...rates(100, 10) }, other);
    send({ ...rates(200, 20) }, other);
    send(other);
    expect(containers()?.map((c) => c.id)).toEqual([other.id]);

    // Back with a new reading, it starts over rather than carrying on.
    send({ ...rates(300, 30) }, other);
    const app = containers()?.find((c) => c.id === CONTAINER.id);
    expect(app?.netRxHistory).toEqual([300]);
    expect(app?.netTxHistory).toEqual([30]);
    const db = containers()?.find((c) => c.id === other.id);
    expect(db?.netRxHistory).toEqual([7, 7, 7, 7]);
  });

  test("the stream still carries the latest reading only", () => {
    const { send, events } = feed();
    send(rates(100, 10));
    send(rates(200, 20));
    const last = events.filter((event) => event.type === "ctr").at(-1);
    expect(last).toMatchObject({
      containers: [{ netRx: 200, netTx: 20, netRxHistory: [], netTxHistory: [], cpuHistory: [] }],
    });
  });
});
