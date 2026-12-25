import { describe, expect, test } from "bun:test";
import {
  bytes,
  duration,
  percent,
  rangeLabel,
  rate,
  shortDuration,
  shortImage,
  splitBytes,
} from "../src/client/lib/format";
import { CONTAINER_HISTORY, withHistory, withSample } from "../src/client/lib/history";
import { defaultLayout, rowsFor, SMALL_SPANS } from "../src/client/lib/layout";
import {
  ALL_MACHINES,
  fullestDisk,
  resolveView,
  sharedPeaks,
  troubled,
} from "../src/client/lib/machines";
import {
  downsample,
  firstAtOrAfter,
  nearest,
  niceByteCeiling,
  percentCeiling,
  summarize,
} from "../src/client/lib/series";
import type {
  ContainerInfo,
  FsUsage,
  GpuReading,
  MachineState,
  SeriesHistory,
  SystemSample,
  TileSpec,
} from "../src/shared/types";

describe("format", () => {
  test("bytes pick a unit that keeps the number short", () => {
    expect(bytes(0)).toBe("0 B");
    expect(bytes(1536)).toBe("1.5 KB");
    expect(bytes(123.4 * 1024 ** 2)).toBe("123 MB");
    expect(bytes(1023.9 * 1024 ** 2)).toBe("1 GB");
    expect(splitBytes(64 * 1024 ** 3)).toEqual(["64", "GB"]);
    expect(rate(2.5 * 1024 ** 2)).toBe("2.5 MB/s");
  });

  test("small percentages keep a decimal", () => {
    expect(percent(0.34)).toBe("0.3%");
    expect(percent(9.96)).toBe("10%");
    expect(percent(41.6)).toBe("42%");
    expect(percent(Number.NaN)).toBe("0%");
  });

  test("durations show their largest units", () => {
    expect(duration(45_000)).toBe("45s");
    expect(duration(3 * 3_600_000 + 12 * 60_000)).toBe("3h 12m");
    expect(duration(41 * 86_400_000 + 7 * 3_600_000)).toBe("41d 7h");
    expect(shortDuration(41 * 86_400_000 + 7 * 3_600_000)).toBe("41d");
    expect(rangeLabel(900_000)).toBe("15m");
    expect(rangeLabel(3_600_000)).toBe("1h");
  });

  test("image names drop the registry and digest", () => {
    expect(shortImage("ghcr.io/immich-app/immich-server:v2.1")).toBe("immich-server:v2.1");
    expect(shortImage("postgres@sha256:abcdef")).toBe("postgres");
  });
});

describe("series", () => {
  const t = Array.from({ length: 1000 }, (_, i) => i * 1000);
  const v = t.map((_, i) => (i === 500 ? 100 : 10 + Math.sin(i / 20)));

  test("firstAtOrAfter finds where a window starts", () => {
    expect(firstAtOrAfter(t, 0)).toBe(0);
    expect(firstAtOrAfter(t, 2500)).toBe(3);
    expect(firstAtOrAfter(t, 1e9)).toBe(1000);
  });

  test("downsampling keeps the ends and the spike", () => {
    const points = downsample(t, v, 0, 120);
    expect(points).toHaveLength(120);
    expect(points[0]).toEqual({ t: 0, v: v[0] as number });
    expect(points.at(-1)).toEqual({ t: 999_000, v: v[999] as number });
    expect(points.some((p) => p.v === 100)).toBe(true);
    expect(points.every((p, i) => i === 0 || p.t > (points[i - 1]?.t ?? 0))).toBe(true);
  });

  test("short series pass through untouched", () => {
    expect(downsample(t, v, 990, 120)).toHaveLength(10);
    expect(downsample(t, v, 1000, 120)).toEqual([]);
  });

  test("summarize covers only the window", () => {
    expect(summarize([5, 1, 9, 3], 1)).toEqual({ min: 1, max: 9, avg: 13 / 3 });
    expect(summarize([], 0)).toEqual({ min: 0, max: 0, avg: 0 });
  });

  test("nearest picks the closer neighbour", () => {
    const points = [0, 10, 20, 30].map((time) => ({ t: time, v: 0 }));
    expect(nearest(points, 14)).toBe(1);
    expect(nearest(points, 16)).toBe(2);
    expect(nearest(points, -5)).toBe(0);
    expect(nearest(points, 99)).toBe(3);
    expect(nearest([], 1)).toBe(-1);
  });

  test("byte axes end on a clean number", () => {
    const MB = 1024 ** 2;
    expect(niceByteCeiling(1.2 * MB, MB)).toBe(2 * MB);
    expect(niceByteCeiling(7 * MB, MB)).toBe(10 * MB);
    expect(niceByteCeiling(100, MB)).toBe(MB);
    expect(niceByteCeiling(600 * MB, MB)).toBe(1024 * MB);
  });
});

describe("every machine", () => {
  test("opens on all of them, unless there is one or one was chosen", () => {
    expect(resolveView(["nas", "pi"], null)).toBe(ALL_MACHINES);
    expect(resolveView(["nas", "pi"], ALL_MACHINES)).toBe(ALL_MACHINES);
    expect(resolveView(["nas", "pi"], "pi")).toBe("pi");
    expect(resolveView(["nas", "pi"], "gone")).toBe(ALL_MACHINES);
    expect(resolveView(["nas"], ALL_MACHINES)).toBe("nas");
    expect(resolveView([], null)).toBeNull();
  });

  const machine = (t: number[], cpu: number[], netRx: number[]) =>
    ({ history: { t, cpu, netRx, netTx: netRx } }) as unknown as MachineState;

  test("charts share the highest peak inside the window", () => {
    const machines = [
      machine([0, 10, 20], [90, 5, 8], [1, 2, 3]),
      machine([10, 20], [30, 12], [700, 4]),
      machine([], [], []),
    ];
    expect(sharedPeaks(machines, 10)).toEqual({ cpu: 30, netRx: 700, netTx: 700 });
    expect(percentCeiling(30)).toBe(50);
    expect(percentCeiling(99)).toBe(100);
  });

  test("the fullest disk is by share, not by size", () => {
    const disk = (mount: string, used: number, total: number) =>
      ({ mount, used, total }) as unknown as FsUsage;
    expect(fullestDisk([disk("/", 90, 100), disk("/media", 500, 1000)])?.mount).toBe("/");
    expect(fullestDisk([])).toBeNull();
  });

  test("only containers needing attention are called out", () => {
    const container = (name: string, rest: object) =>
      ({ name, health: null, exitCode: null, ...rest }) as unknown as ContainerInfo;
    const list = [
      container("web", { state: "running" }),
      container("sick", { state: "running", health: "unhealthy" }),
      container("job", { state: "exited", exitCode: 0 }),
      container("crashed", { state: "exited", exitCode: 1 }),
    ];
    expect(troubled(list).map((c) => c.name)).toEqual(["sick", "crashed"]);
  });
});

describe("container history in the browser", () => {
  // As the first snapshot hands it over: the hub's history, the latest reading on top.
  const known = {
    id: "4f1d0c9a7b2e",
    cpu: 5,
    mem: 100,
    netRx: 300,
    netTx: 30,
    cpuHistory: [4, 5],
    memHistory: [90, 100],
    netRxHistory: [200, 300],
    netTxHistory: [20, 30],
  } as unknown as ContainerInfo;
  // A `ctr` event carries the latest reading only.
  const reading = (netRx: number | null, netTx: number | null) =>
    ({
      ...known,
      netRx,
      netTx,
      cpuHistory: [],
      memHistory: [],
      netRxHistory: [],
      netTxHistory: [],
    }) as ContainerInfo;

  test("an update adds its reading to both arrays the snapshot brought", () => {
    const [app] = withHistory([known], [reading(400, 40)]);
    expect(app?.netRxHistory).toEqual([200, 300, 400]);
    expect(app?.netTxHistory).toEqual([20, 30, 40]);
    expect(app?.cpuHistory).toEqual([4, 5, 5]);
    expect(app?.netRx).toBe(400);
    // The snapshot's own arrays are left as they were.
    expect(known.netRxHistory).toEqual([200, 300]);
  });

  test("an update missing either rate adds to neither array", () => {
    for (const [rx, tx] of [
      [null, 40],
      [400, null],
      [null, null],
    ] as const) {
      const [app] = withHistory([known], [reading(rx, tx)]);
      expect(app?.netRxHistory).toEqual([200, 300]);
      expect(app?.netTxHistory).toEqual([20, 30]);
      expect(app?.cpuHistory).toEqual([4, 5, 5]);
    }
  });

  test("a container first seen in an update starts its history there", () => {
    const [app] = withHistory([], [reading(400, 40)]);
    expect(app?.netRxHistory).toEqual([400]);
    expect(app?.netTxHistory).toEqual([40]);
  });

  test("the history is capped like CPU and memory", () => {
    let list = [known];
    for (let i = 0; i < CONTAINER_HISTORY + 5; i++) list = withHistory(list, [reading(i, i * 2)]);
    const [app] = list;
    expect(app?.netRxHistory).toHaveLength(CONTAINER_HISTORY);
    expect(app?.netTxHistory).toHaveLength(CONTAINER_HISTORY);
    expect(app?.cpuHistory).toHaveLength(CONTAINER_HISTORY);
    expect(app?.netRxHistory.at(-1)).toBe(CONTAINER_HISTORY + 4);
    expect(app?.netTxHistory[0]).toBe(10);
  });
});

describe("machine history in the browser", () => {
  const history: SeriesHistory = {
    t: [1000, 3000],
    cpu: [10, 12],
    mem: [40, 41],
    netRx: [100, 200],
    netTx: [10, 20],
    diskRead: [0, 4096],
    diskWrite: [0, 8192],
    gpu: [0, 35],
  };
  const gpu = (usage: number): GpuReading => ({
    name: null,
    usage,
    memUsed: null,
    memTotal: null,
    temp: null,
  });
  const sample = (t: number, gpus: GpuReading[]): SystemSample => ({
    t,
    cpu: 14,
    cores: [14],
    load: [0.1, 0.1, 0.1],
    memUsed: 42,
    memCache: 0,
    memTotal: 100,
    swapUsed: 0,
    swapTotal: 0,
    netRx: 300,
    netTx: 30,
    diskRead: 0,
    diskWrite: 0,
    temp: null,
    gpus,
  });

  test("a `sys` event adds the busiest GPU to the history like the other columns", () => {
    const next = withSample(history, sample(5000, [gpu(20.5), gpu(61.25)]), 10);
    expect(next).toEqual({
      t: [1000, 3000, 5000],
      cpu: [10, 12, 14],
      mem: [40, 41, 42],
      netRx: [100, 200, 300],
      netTx: [10, 20, 30],
      diskRead: [0, 4096, 0],
      diskWrite: [0, 8192, 0],
      gpu: [0, 35, 61.25],
    });
    // The history it was given is left as it was.
    expect(history.gpu).toEqual([0, 35]);
  });

  test("a sample without GPUs adds 0, and every column is capped alike", () => {
    let next = history;
    for (let i = 0; i < 4; i++) next = withSample(next, sample(5000 + i * 2000, []), 3);
    expect(next.t).toEqual([7000, 9000, 11000]);
    expect(next.gpu).toEqual([0, 0, 0]);
    for (const column of Object.values(next)) expect(column).toHaveLength(3);
  });
});

describe("the default layout", () => {
  // The designed arrangement as it was before there was a GPU tile, written out in full.
  const designed = (last: "services" | "busiest"): TileSpec[] => [
    { type: "cpu", col: 1, row: 1, w: 4, h: 3 },
    { type: "memory", col: 5, row: 1, w: 3, h: 3 },
    { type: "network", col: 8, row: 1, w: 3, h: 3 },
    { type: "host", col: 11, row: 1, w: 2, h: 1 },
    { type: "storage", col: 11, row: 2, w: 2, h: 2 },
    { type: "containers", col: 1, row: 4, w: 8, h: 5 },
    { type: last, col: 9, row: 4, w: 4, h: 5 },
  ];

  /** Every cell of the 12 by 8 grid each tile covers, refusing a cell covered twice. */
  function cells(layout: TileSpec[]): Set<string> {
    const taken = new Set<string>();
    for (const tile of layout) {
      for (let row = tile.row ?? 1; row < (tile.row ?? 1) + tile.h; row++) {
        for (let col = tile.col ?? 1; col < (tile.col ?? 1) + tile.w; col++) {
          const cell = `${col},${row}`;
          if (taken.has(cell)) throw new Error(`${tile.type} overlaps at ${cell}`);
          taken.add(cell);
        }
      }
    }
    return taken;
  }

  test("without a GPU is the designed one, unchanged", () => {
    expect(defaultLayout(true, false)).toEqual(designed("services"));
    expect(defaultLayout(false, false)).toEqual(designed("busiest"));
  });

  test("with a GPU, CPU and GPU share the CPU tile's place and the rest stays put", () => {
    for (const hasServices of [true, false]) {
      const layout = defaultLayout(hasServices, true);
      // No two tiles overlap, and the grid is still exactly full.
      expect(cells(layout).size).toBe(12 * 8);
      expect(rowsFor(layout)).toBe(8);
      const [, ...rest] = designed(hasServices ? "services" : "busiest");
      expect(layout).toEqual([
        { type: "cpu", col: 1, row: 1, w: 2, h: 3 },
        { type: "gpu", col: 3, row: 1, w: 2, h: 3 },
        ...rest,
      ]);
    }
  });

  test("the GPU tile folds down like the CPU tile", () => {
    expect(SMALL_SPANS.gpu).toEqual(SMALL_SPANS.cpu);
  });
});
