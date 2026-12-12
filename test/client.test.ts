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
import type { ContainerInfo, FsUsage, MachineState } from "../src/shared/types";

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
    expect(resolveView(["studio", "tnix"], null)).toBe(ALL_MACHINES);
    expect(resolveView(["studio", "tnix"], ALL_MACHINES)).toBe(ALL_MACHINES);
    expect(resolveView(["studio", "tnix"], "tnix")).toBe("tnix");
    expect(resolveView(["studio", "tnix"], "gone")).toBe(ALL_MACHINES);
    expect(resolveView(["studio"], ALL_MACHINES)).toBe("studio");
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
