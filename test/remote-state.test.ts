import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import type { AlertSink } from "../src/server/alerts";
import { createApp } from "../src/server/app";
import { parseConfig, readEnv } from "../src/server/config";
import { Hub } from "../src/server/hub";
import type { AgentState } from "../src/server/sources";
import type {
  ContainerInfo,
  DashState,
  GpuReading,
  MachineState,
  StreamEvent,
  SystemSample,
} from "../src/shared/types";

// What a hub does with the answer of another dot.dash. The other machine may run an older
// or a newer dot.dash, a modified one, or sit behind a proxy that answers in its place, so
// nothing it sends is stored or passed on to a browser before it has been checked.

const CONTAINER: ContainerInfo = {
  id: "4f1d0c9a7b2e",
  name: "app",
  label: "App",
  image: "app:1.2",
  state: "running",
  health: "healthy",
  exitCode: null,
  oomKilled: false,
  muted: true,
  startedAt: 1_750_000_000_000,
  finishedAt: null,
  createdAt: 1_749_000_000_000,
  restarts: 2,
  project: "media",
  group: "Media",
  ports: [
    { host: 8080, container: 80, proto: "tcp" },
    { host: 5353, container: 53, proto: "udp" },
  ],
  url: "https://app.example",
  icon: "app.svg",
  self: false,
  cpu: 12.5,
  mem: 64_000_000,
  memLimit: 512_000_000,
  netRx: 1200,
  netTx: 340,
  cpuHistory: [],
  memHistory: [],
  netRxHistory: [],
  netTxHistory: [],
};

const STOPPED: ContainerInfo = {
  ...CONTAINER,
  id: "9e8d7c6b5a41",
  name: "backup",
  label: "backup",
  state: "exited",
  health: null,
  exitCode: 137,
  oomKilled: true,
  muted: false,
  finishedAt: 1_750_000_100_000,
  project: null,
  group: null,
  ports: [],
  url: null,
  icon: null,
  cpu: null,
  mem: null,
  memLimit: null,
  netRx: null,
  netTx: null,
};

const SAMPLE: SystemSample = {
  t: 1000,
  cpu: 12.5,
  cores: [10, 15],
  load: [0.1, 0.25, 0.3],
  memUsed: 4_000_000_000,
  memCache: 1_000_000_000,
  memTotal: 16_000_000_000,
  swapUsed: 0,
  swapTotal: 2_000_000_000,
  netRx: 1500,
  netTx: 700,
  diskRead: 4096,
  diskWrite: 8192,
  temp: 41.5,
  gpus: [],
};

const GOOD: AgentState = {
  info: {
    hostname: "nas",
    os: "Debian GNU/Linux 13 (trixie)",
    kernel: "6.12.0",
    arch: "x64",
    cpuModel: "Example 5600G",
    cores: 2,
    bootTime: 1_740_000_000_000,
    docker: "28.1.1",
  },
  sample: SAMPLE,
  fs: [{ mount: "/", device: "/dev/sda1", type: "ext4", total: 1000, used: 400, avail: 600 }],
  docker: { available: true, error: null },
  containers: [CONTAINER, STOPPED],
};

const GPU: GpuReading = {
  name: "NVIDIA GeForce RTX 3060",
  usage: 37,
  memUsed: 2_147_483_648,
  memTotal: 12_884_901_888,
  temp: 48,
};

/** A good answer with some of it replaced. The sample is new at every poll, as on a live machine. */
function answer(poll: number, changes: Record<string, unknown> = {}): Response {
  return Response.json({ ...GOOD, sample: { ...SAMPLE, t: 1000 + poll }, ...changes });
}

/** What the stand-in sends for the poll with this number, counted from 1. */
type Script = (poll: number) => Response;

let script: Script = () => new Response("no test is running", { status: 500 });
let arrived = 0;
let onArrival: () => void = () => {};

/** Stands in for the dot.dash on the other machine. */
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch() {
    arrived += 1;
    onArrival();
    return script(arrived);
  },
});
afterAll(() => server.stop(true));

const env = readEnv({ DOTDASH_STATIC: "/nonexistent" });
const parsed = parseConfig(
  `machines:\n  - id: nas\n    url: http://127.0.0.1:${server.port}\n`,
  "/nonexistent",
  {},
);
// Faster than a config file may ask for, so a test with several polls takes no time.
const config = { ...parsed, sample: { ...parsed.sample, interval: 15 } };

interface Watched {
  /** The remote machine as `/api/state` carries it once every scripted answer was handled. */
  machine: MachineState;
  /** What the hub told the alert engine about the machine being reachable, in order. */
  statuses: [online: boolean, error: string | null][];
  /** What the hub sent to browsers, in order. */
  events: StreamEvent[];
  /** Warnings in the log, without their timestamp. */
  warnings: string[];
}

let cleanup: (() => void) | null = null;
afterEach(() => {
  cleanup?.();
  cleanup = null;
});

/**
 * Runs a hub against the stand-in until `polls` answers have been sent and acted on.
 * A source asks again only after it is done with the last answer, so the arrival of
 * request `polls + 1` is the moment to stop and look: no sleeping, no guessing.
 */
async function watch(polls: number, given: Script, using = config): Promise<Watched> {
  const warnings: string[] = [];
  const warn = spyOn(console, "warn").mockImplementation(
    (line) => void warnings.push(String(line).replace(/^\S+ warn\s+/, "")),
  );
  const statuses: Watched["statuses"] = [];
  const sink: AlertSink = {
    machineStatus: (_id, online, error) => void statuses.push([online, error]),
    containers: () => {},
    service: () => {},
  };
  const events: StreamEvent[] = [];
  const hub = new Hub(using, env, sink);
  hub.subscribe((event) => events.push(structuredClone(event)));
  cleanup = () => {
    hub.stop();
    warn.mockRestore();
  };

  script = given;
  arrived = 0;
  const done = new Promise<void>((resolve) => {
    onArrival = () => {
      if (arrived > polls) resolve();
    };
  });
  hub.start();
  await done;
  const seen = [...events];
  hub.stop();

  const response = await createApp(hub, env).request("/api/state", {}, { peer: "127.0.0.1" });
  const state = (await response.json()) as DashState;
  return { machine: state.machines[0] as MachineState, statuses, events: seen, warnings };
}

const unreadable = (problem: string) => `nas sent an answer dot.dash could not read (${problem})`;

const text =
  (body: string, type = "application/json") =>
  () =>
    new Response(body, { headers: { "content-type": type } });

describe("an answer the hub cannot read", () => {
  const MALFORMED: [name: string, script: Script, problem: string][] = [
    ["is not JSON", text("<html>502 Bad Gateway</html>", "text/html"), "not JSON"],
    ["is empty", text(""), "not JSON"],
    ["is JSON null", text("null"), "expected object"],
    ["is a list", text("[]"), "expected object"],
    ["lacks its containers", (n) => answer(n, { containers: undefined }), "containers: missing"],
    [
      "has a container whose ports are a string",
      (n) => answer(n, { containers: [CONTAINER, STOPPED, { ...CONTAINER, ports: "8080" }] }),
      "containers[2].ports: expected array",
    ],
    [
      "has a container whose name is a number",
      (n) => answer(n, { containers: [{ ...CONTAINER, name: 42 }] }),
      "containers[0].name: expected string",
    ],
    [
      "has a sample whose numbers are strings",
      (n) => answer(n, { sample: { ...SAMPLE, t: n, cpu: "12.5", memUsed: "4000000000" } }),
      "sample.cpu: expected number",
    ],
    [
      "has a container in a state this dot.dash does not know",
      (n) => answer(n, { containers: [{ ...CONTAINER, state: "hibernating" }] }),
      "containers[0].state: expected one of running, exited, paused, restarting, created, dead, removing",
    ],
    [
      "has a port of a protocol this dot.dash does not know",
      (n) =>
        answer(n, {
          containers: [{ ...CONTAINER, ports: [{ host: 9899, container: 9899, proto: "sctp" }] }],
        }),
      "containers[0].ports[0].proto: expected one of tcp, udp",
    ],
    [
      "has a load that is not three numbers",
      (n) => answer(n, { sample: { ...SAMPLE, t: n, load: [0.1, 0.2] } }),
      "sample.load: expected 3 items",
    ],
    [
      "has null where a number belongs",
      (n) => answer(n, { containers: [{ ...CONTAINER, createdAt: null }] }),
      "containers[0].createdAt: expected number",
    ],
    [
      "has a container whose network history is not a list",
      (n) => answer(n, { containers: [{ ...CONTAINER, netRxHistory: "1200" }] }),
      "containers[0].netRxHistory: expected array",
    ],
    [
      "has a container whose network history holds text",
      (n) => answer(n, { containers: [{ ...CONTAINER, netTxHistory: [340, "340"] }] }),
      "containers[0].netTxHistory[1]: expected number",
    ],
    [
      "has a sample whose GPUs are not a list",
      (n) => answer(n, { sample: { ...SAMPLE, t: n, gpus: "none" } }),
      "sample.gpus: expected array",
    ],
    [
      "has a GPU whose usage is text",
      (n) => answer(n, { sample: { ...SAMPLE, t: n, gpus: [{ ...GPU, usage: "37" }] } }),
      "sample.gpus[0].usage: expected number",
    ],
  ];

  for (const [name, given, problem] of MALFORMED) {
    test(`one that ${name} counts as the machine being unreachable`, async () => {
      const { machine, statuses, events, warnings } = await watch(4, given);

      // Offline, said once, with the reason; never online in between.
      expect(statuses).toEqual([[false, unreadable(problem)]]);
      expect(events).toEqual([
        { type: "status", id: "nas", online: false, error: unreadable(problem) },
      ]);
      // Four polls, one line in the log.
      expect(warnings).toEqual([`Machine nas unreachable: ${unreadable(problem)}`]);
      // None of it is kept or shown.
      expect(machine).toMatchObject({
        online: false,
        error: unreadable(problem),
        info: null,
        sample: null,
        fs: [],
        containers: [],
      });
      expect(machine.history.t).toEqual([]);
    });
  }

  test("only the first problem is named", async () => {
    const { machine } = await watch(1, (n) =>
      answer(n, { fs: "none", containers: [{ ...CONTAINER, name: 42, ports: "8080" }] }),
    );
    expect(machine.error).toBe(unreadable("fs: expected array"));
  });

  test("the log says so again when the problem changes, and not otherwise", async () => {
    const { statuses, warnings } = await watch(6, (n) =>
      n <= 2 ? text("oops")() : n <= 4 ? text("null")() : text("oops")(),
    );
    const expected = ["not JSON", "expected object", "not JSON"].map(unreadable);
    expect(warnings).toEqual(expected.map((line) => `Machine nas unreachable: ${line}`));
    expect(statuses).toEqual(expected.map((line) => [false, line]));
  });

  test("it is logged when it follows a request that failed", async () => {
    const { warnings } = await watch(4, (n) =>
      n <= 2 ? Response.json({ error: "the agent fell over" }, { status: 500 }) : text("null")(),
    );
    expect(warnings).toEqual([
      "Machine nas unreachable: the agent fell over",
      `Machine nas unreachable: ${unreadable("expected object")}`,
    ]);
  });

  test("a good answer after it brings the machine back", async () => {
    const bad: Script = (n) => answer(n, { containers: [{ ...CONTAINER, ports: "8080" }] });
    const { machine, statuses, warnings } = await watch(4, (n) => (n <= 2 ? bad(n) : answer(n)));

    const problem = unreadable("containers[0].ports: expected array");
    expect(statuses).toEqual([
      [false, problem],
      [true, null],
    ]);
    expect(warnings).toEqual([`Machine nas unreachable: ${problem}`]);
    expect(machine).toMatchObject({ online: true, error: null, info: GOOD.info });
    expect(machine.containers.map((c) => c.name)).toEqual(["app", "backup"]);
    expect(machine.history.t).toHaveLength(2);
  });

  test("what was read before it stays on show, as when a request fails", async () => {
    const shown: unknown[] = [];
    for (const failure of [text("null"), () => new Response("gone", { status: 502 })]) {
      const { machine, statuses } = await watch(4, (n) => (n <= 2 ? answer(n) : failure()));
      cleanup?.();
      expect(statuses.map(([online]) => online)).toEqual([true, false]);
      expect(machine.online).toBe(false);
      expect(machine.info).toEqual(GOOD.info);
      expect(machine.containers.map((c) => c.name)).toEqual(["app", "backup"]);
      expect(machine.history.t).toHaveLength(2);
      // Apart from the reason and the hub's own timestamps, the two leave the same behind.
      const { error: _, history: __, sample, ...rest } = machine;
      shown.push({ ...rest, sample: { ...sample, t: 0 } });
    }
    expect(shown[0]).toEqual(shown[1]);
  });
});

describe("an answer from another version of dot.dash", () => {
  test("keys this dot.dash does not know are left out, not refused", async () => {
    const { machine, statuses, events, warnings } = await watch(2, (n) =>
      answer(n, {
        uptime: 12,
        info: { ...GOOD.info, gpu: "none" },
        sample: { ...SAMPLE, t: n, gpu: 3 },
        fs: [{ ...GOOD.fs[0], inodes: 9 }],
        docker: { ...GOOD.docker, rootless: true },
        containers: [
          { ...CONTAINER, pids: 4, ports: [{ host: 8080, container: 80, proto: "tcp", ip: "::" }] },
        ],
      }),
    );

    expect(statuses).toEqual([[true, null]]);
    expect(warnings).toEqual([]);
    expect(machine.info).toEqual(GOOD.info);
    expect(machine.sample).toEqual({ ...SAMPLE, t: expect.any(Number) });
    expect(machine.fs).toEqual(GOOD.fs);
    expect(machine.docker).toEqual(GOOD.docker);
    expect(machine.containers).toEqual([
      {
        ...CONTAINER,
        ports: [{ host: 8080, container: 80, proto: "tcp" }],
        cpuHistory: [12.5, 12.5],
        memHistory: [64_000_000, 64_000_000],
        netRxHistory: [1200, 1200],
        netTxHistory: [340, 340],
      },
    ]);
    const sent = events.find((event) => event.type === "ctr");
    expect(sent).toEqual({
      type: "ctr",
      id: "nas",
      docker: GOOD.docker,
      containers: [{ ...CONTAINER, ports: [{ host: 8080, container: 80, proto: "tcp" }] }],
    });
  });

  // The first commit's containers had no `oomKilled` and no `muted`: both came with alerts.
  test("a state as the first dot.dash sent it is read, with what it lacks filled in", async () => {
    const { oomKilled: _, muted: __, ...first } = CONTAINER;
    const { oomKilled: ___, muted: ____, ...firstStopped } = STOPPED;
    const { machine, statuses, warnings } = await watch(2, (n) =>
      answer(n, { containers: [first, firstStopped] }),
    );

    expect(statuses).toEqual([[true, null]]);
    expect(warnings).toEqual([]);
    expect(machine.online).toBe(true);
    expect(machine.containers).toEqual([
      {
        ...CONTAINER,
        oomKilled: false,
        muted: false,
        cpuHistory: [12.5, 12.5],
        memHistory: [64_000_000, 64_000_000],
        netRxHistory: [1200, 1200],
        netTxHistory: [340, 340],
      },
      { ...STOPPED, oomKilled: false, muted: false },
    ]);
  });

  // Containers had no network history before the detail view drew one.
  test("a state from before container network history is read, with none", async () => {
    const strip = ({ netRxHistory: _, netTxHistory: __, ...rest }: ContainerInfo) => rest;
    const { machine, statuses, events, warnings } = await watch(2, (n) =>
      answer(n, { containers: [strip(CONTAINER), strip(STOPPED)] }),
    );

    expect(statuses).toEqual([[true, null]]);
    expect(warnings).toEqual([]);
    expect(machine.online).toBe(true);
    // As read, before the hub adds its own history: both empty.
    const sent = events.filter((event) => event.type === "ctr");
    expect(sent).toHaveLength(2);
    for (const event of sent) {
      expect(event).toEqual({
        type: "ctr",
        id: "nas",
        docker: GOOD.docker,
        containers: [CONTAINER, STOPPED],
      });
    }
    // The hub keeps the readings that came with it.
    expect(machine.containers).toEqual([
      {
        ...CONTAINER,
        cpuHistory: [12.5, 12.5],
        memHistory: [64_000_000, 64_000_000],
        netRxHistory: [1200, 1200],
        netTxHistory: [340, 340],
      },
      STOPPED,
    ]);
  });

  // Samples had no GPUs before the GPU tile.
  test("a sample from before GPUs were read is read, with none", async () => {
    const { gpus: _, ...older } = SAMPLE;
    const { machine, statuses, events, warnings } = await watch(2, (n) =>
      answer(n, { sample: { ...older, t: n } }),
    );

    expect(statuses).toEqual([[true, null]]);
    expect(warnings).toEqual([]);
    expect(machine.sample).toEqual({ ...SAMPLE, t: expect.any(Number) });
    const sent = events.filter((event) => event.type === "sys");
    expect(sent.map((event) => event.sample.gpus)).toEqual([[], []]);
    expect(machine.history.gpu).toEqual([0, 0]);
  });

  test("a machine that has only just started is read", async () => {
    const { machine, statuses } = await watch(2, () =>
      Response.json({
        info: null,
        sample: null,
        fs: [],
        docker: { available: false, error: "Docker is not answering" },
        containers: [],
      }),
    );
    expect(statuses).toEqual([[true, null]]);
    expect(machine).toMatchObject({
      online: true,
      error: null,
      info: null,
      sample: null,
      docker: { available: false, error: "Docker is not answering" },
      containers: [],
    });
  });

  test("a health this dot.dash does not know counts as none", async () => {
    const { machine, statuses } = await watch(1, (n) =>
      answer(n, { containers: [{ ...CONTAINER, health: "degraded" }] }),
    );
    expect(statuses).toEqual([[true, null]]);
    expect(machine.containers[0]?.health).toBeNull();
  });

  test("a health that is not text is refused", async () => {
    const { machine } = await watch(1, (n) =>
      answer(n, { containers: [{ ...CONTAINER, health: true }] }),
    );
    expect(machine.error).toBe(unreadable("containers[0].health: expected string"));
  });
});

describe("a container link that would run script", () => {
  test("is dropped at the hub, with one warning however many polls carry it", async () => {
    const { machine, statuses, events, warnings } = await watch(5, (n) =>
      answer(n, { containers: [{ ...CONTAINER, url: "javascript:alert(1)" }, STOPPED] }),
    );

    // Not a reason to refuse the answer.
    expect(statuses).toEqual([[true, null]]);
    expect(machine.online).toBe(true);
    expect(warnings).toEqual([
      'Ignoring the link nas sent for "app": a link cannot be a javascript:, data: or vbscript: address',
    ]);
    // Neither `/api/state` nor the stream carries it.
    expect(machine.containers.map((c) => [c.name, c.url])).toEqual([
      ["app", null],
      ["backup", null],
    ]);
    expect(JSON.stringify(machine)).not.toContain("javascript:");
    expect(events.filter((event) => event.type === "ctr")).toHaveLength(5);
    expect(JSON.stringify(events)).not.toContain("javascript:");
    // The rest of the container is as it was sent.
    expect(machine.containers[0]).toEqual({
      ...CONTAINER,
      url: null,
      cpuHistory: expect.any(Array),
      memHistory: expect.any(Array),
      netRxHistory: expect.any(Array),
      netTxHistory: expect.any(Array),
    });
  });

  test("is dropped however it is spelled, once for each container", async () => {
    const urls = [
      " javascript:alert(1)",
      "java\tscript:alert(1)",
      "DATA:text/html,x",
      "vbscript:x",
    ];
    const { machine, warnings } = await watch(3, (n) =>
      answer(n, {
        containers: urls.map((url, i) => ({ ...CONTAINER, id: `c${i}`, name: `app-${i}`, url })),
      }),
    );
    expect(machine.containers.map((c) => c.url)).toEqual([null, null, null, null]);
    expect(warnings).toEqual(
      urls.map(
        (_, i) =>
          `Ignoring the link nas sent for "app-${i}": a link cannot be a javascript:, data: or vbscript: address`,
      ),
    );
  });

  test("warns again for a container that came back with such a link after losing it", async () => {
    const { warnings } = await watch(6, (n) =>
      answer(n, {
        containers: [{ ...CONTAINER, url: n <= 2 || n >= 5 ? "data:text/html,x" : null }],
      }),
    );
    expect(warnings).toHaveLength(2);
  });

  test("a name made to forge a log line stays on one line", async () => {
    const { warnings } = await watch(2, (n) =>
      answer(n, {
        containers: [{ ...CONTAINER, name: "app\n2026-01-01 error forged", url: "vbscript:x" }],
      }),
    );
    expect(warnings).toEqual([
      'Ignoring the link nas sent for "app\\n2026-01-01 error forged": a link cannot be a javascript:, data: or vbscript: address',
    ]);
  });

  test("other links are kept", async () => {
    const urls = ["https://app.example", "http://nas.example:8080/path", "obsidian://open", "/app"];
    const { machine, warnings } = await watch(2, (n) =>
      answer(n, {
        containers: urls.map((url, i) => ({ ...CONTAINER, id: `c${i}`, name: `app-${i}`, url })),
      }),
    );
    expect(machine.containers.map((c) => c.url)).toEqual(urls);
    expect(warnings).toEqual([]);
  });
});

describe("the GPU history", () => {
  // Four samples' worth: 60 ms of history at one sample every 15 ms.
  const short = { ...config, sample: { interval: 15, history: 60 } };
  const IDLE: GpuReading = { name: null, usage: 30, memUsed: null, memTotal: null, temp: null };
  const GPUS: GpuReading[][] = [
    [],
    [{ ...GPU, usage: 12.34 }],
    [IDLE, { ...GPU, usage: 71.25 }],
    [{ ...GPU, usage: 5 }, IDLE],
    [],
    [{ ...GPU, usage: 100 }],
  ];

  test("holds the busiest GPU of each sample, 0 without one, and is capped like the rest", async () => {
    const { machine, events } = await watch(
      6,
      (n) => answer(n, { sample: { ...SAMPLE, t: n, gpus: GPUS[n - 1] } }),
      short,
    );

    // Every sample went out to browsers with its GPUs as sent.
    const sent = events.filter((event) => event.type === "sys");
    expect(sent.map((event) => event.sample.gpus)).toEqual(GPUS);
    // The first two fell off; one value per sample, rounded like CPU.
    expect(machine.history.t).toHaveLength(4);
    expect(machine.history.gpu).toEqual([71.3, 30, 0, 100]);
    expect(machine.history.cpu).toHaveLength(4);
    expect(machine.sample?.gpus).toEqual(GPUS[5] as GpuReading[]);
  });
});

describe("a good answer", () => {
  test("reaches `/api/state` and the stream as it was sent", async () => {
    const { machine, statuses, events, warnings } = await watch(3, (n) => answer(n));

    expect(statuses).toEqual([[true, null]]);
    expect(warnings).toEqual([]);

    // The hub stamps samples with its own clock and keeps the history; the rest is the answer.
    const { history, ...rest } = machine;
    expect(rest).toEqual({
      id: "nas",
      name: "nas",
      host: "127.0.0.1",
      remote: true,
      online: true,
      error: null,
      info: GOOD.info,
      sample: { ...SAMPLE, t: history.t[2] as number },
      fs: GOOD.fs,
      docker: GOOD.docker,
      containers: [
        {
          ...CONTAINER,
          cpuHistory: [12.5, 12.5, 12.5],
          memHistory: [64_000_000, 64_000_000, 64_000_000],
          netRxHistory: [1200, 1200, 1200],
          netTxHistory: [340, 340, 340],
        },
        STOPPED,
      ],
    });
    expect(history.t).toHaveLength(3);
    expect(history.cpu).toEqual([12.5, 12.5, 12.5]);
    expect(history.mem).toEqual([25, 25, 25]);

    const sent = events.filter((event) => event.type === "ctr");
    expect(sent).toHaveLength(3);
    for (const event of sent) {
      expect(event).toEqual({
        type: "ctr",
        id: "nas",
        docker: GOOD.docker,
        containers: GOOD.containers,
      });
    }
    const sys = events.filter((event) => event.type === "sys");
    expect(sys).toHaveLength(3);
    expect(sys.map((event) => ({ ...event, sample: { ...event.sample, t: 0 } }))).toEqual(
      Array(3).fill({
        type: "sys",
        id: "nas",
        info: GOOD.info,
        sample: { ...SAMPLE, t: 0 },
        fs: GOOD.fs,
      }),
    );
  });
});
