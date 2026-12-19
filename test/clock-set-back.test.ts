import { expect, spyOn, test } from "bun:test";
import { type MachineConfig, parseConfig, readEnv } from "../src/server/config";
import { LocalSource, type SourceEvent } from "../src/server/sources";
import { every } from "../src/server/util";

// The wall clock can be set back while dot.dash runs (NTP, a person, a VM
// restored from a snapshot). Timers keep their pace, so what times itself with
// Date.now() must not wait for the clock to catch up.

const HOUR = 3_600_000;

/** Runs `body` with Date.now() moved by whatever it sets `clock.offset` to, and puts it back after. */
async function withClock(body: (clock: { offset: number }) => Promise<void>): Promise<void> {
  const real = Date.now;
  const clock = { offset: 0 };
  const now = spyOn(Date, "now").mockImplementation(() => real() + clock.offset);
  try {
    await body(clock);
  } finally {
    now.mockRestore();
  }
}

test("a loop keeps its interval when the clock is set back during a run", async () => {
  let runs = 0;
  await withClock(async (clock) => {
    const stop = every(20, async () => {
      runs++;
      if (runs === 1) {
        await Bun.sleep(5);
        clock.offset = -HOUR;
      }
    });
    try {
      await Bun.sleep(300);
    } finally {
      stop();
    }
  });
  // About 15 runs; one run and then none for an hour before.
  expect(runs).toBeGreaterThanOrEqual(5);
});

test("Docker is asked again at the next run when the clock was set back after a failed probe", async () => {
  const config = parseConfig("machines:\n  - id: atlas\n", "/nonexistent", {});
  const source = new LocalSource(
    config.machines[0] as MachineConfig,
    config,
    // Nothing listens here, so a poll of Docker fails at once.
    readEnv({ DOCKER_HOST: "unix:///nonexistent/docker.sock" }),
  );
  const probes: boolean[] = [];
  const poll = () => (source as unknown as { pollContainers(): Promise<void> }).pollContainers();
  const quiet = spyOn(console, "warn").mockImplementation(() => {});
  try {
    await withClock(async (clock) => {
      source.start((event: SourceEvent) => {
        if (event.type === "ctr") probes.push(event.docker.available);
      });
      for (let waited = 0; probes.length === 0 && waited < 2000; waited += 10) await Bun.sleep(10);
      expect(probes).toEqual([false]);
      // Within the 15 seconds after a failure Docker is left alone.
      await poll();
      expect(probes).toEqual([false]);
      clock.offset = -HOUR;
      await poll();
      expect(probes).toEqual([false, false]);
      // And the 15 seconds still hold from there.
      await poll();
      expect(probes).toEqual([false, false]);
      clock.offset += 15_000;
      await poll();
      expect(probes).toEqual([false, false, false]);
    });
  } finally {
    source.stop();
    quiet.mockRestore();
  }
});
