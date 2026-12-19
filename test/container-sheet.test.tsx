import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { ContainerInfo } from "../src/shared/types";

// The detail view reads the store, which reads the page's theme as it loads. A stand-in for
// that one property lets the module load here; nothing below touches the page.
const page = globalThis as unknown as { document?: unknown };
const stood = page.document === undefined;
if (stood) page.document = { documentElement: { dataset: {} } };
const { UsageCards, containerFacts, hasNetwork } = await import("../src/client/ContainerSheet");
if (stood) delete page.document;

const RUNNING: ContainerInfo = {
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
  mem: 64 * 1024 * 1024,
  memLimit: null,
  netRx: 1536,
  netTx: 340,
  cpuHistory: [4, 5],
  memHistory: [60 * 1024 * 1024, 64 * 1024 * 1024],
  netRxHistory: [2048, 1536],
  netTxHistory: [512, 340],
};

/** A container on host networking: Docker reports no networks, so no rates and no history. */
const HOST: ContainerInfo = {
  ...RUNNING,
  netRx: null,
  netTx: null,
  netRxHistory: [],
  netTxHistory: [],
};

const render = (container: ContainerInfo) =>
  renderToStaticMarkup(<UsageCards container={container} end={1_750_000_600_000} step={4000} />);

describe("the detail view's usage cards", () => {
  test("a container with network readings gets a Network card beside CPU and memory", () => {
    const html = render(RUNNING);
    expect(html).toContain(">CPU<");
    expect(html).toContain(">Memory<");
    expect(html).toContain(">Network<");
    expect(html).toContain(">1.5 KB/s down · 340 B/s up<");
    // The chart's text for screen readers.
    expect(html).toContain(
      'aria-label="Network over the last 10 minutes: down 1.5 KB/s now, peak 2 KB/s; up 340 B/s now, peak 512 B/s"',
    );
    // Spans both columns, otherwise built like the other two.
    expect(
      html.match(/class="flex h-28 flex-col overflow-hidden rounded-xl bg-raised"/g),
    ).toHaveLength(2);
    expect(html).toContain(
      'class="flex h-28 flex-col overflow-hidden rounded-xl bg-raised col-span-2"',
    );
  });

  test("a container without network readings shows CPU and memory only", () => {
    const html = render(HOST);
    expect(html).toContain(">CPU<");
    expect(html).toContain(">Memory<");
    expect(html).not.toContain("Network");
    expect(html).not.toContain("col-span-2");
  });

  test("history alone is enough for the card, with the rates now unknown", () => {
    const html = render({ ...RUNNING, netRx: null, netTx: null });
    expect(html).toContain(">Network<");
    expect(html).toContain("down unknown now, peak 2 KB/s; up unknown now, peak 512 B/s");
  });

  test("a reading alone is enough for the card", () => {
    expect(hasNetwork({ ...RUNNING, netRxHistory: [], netTxHistory: [] })).toBe(true);
    expect(hasNetwork({ ...RUNNING, netTx: null, netRxHistory: [], netTxHistory: [] })).toBe(false);
  });
});

describe("the detail view's facts", () => {
  const names = (facts: [string, string][]) => facts.map(([name]) => name);

  test("leave the network rates out when the card shows them", () => {
    expect(names(containerFacts(RUNNING, true))).not.toContain("Network");
  });

  test("keep them, worded as before, when there is no card", () => {
    expect(containerFacts(RUNNING, false)).toContainEqual([
      "Network",
      "1.5 KB/s down · 340 B/s up",
    ]);
  });

  test("of a container without network readings are as before", () => {
    expect(names(containerFacts(HOST, false))).toEqual(["Image", "Name", "ID", "Created"]);
  });
});
