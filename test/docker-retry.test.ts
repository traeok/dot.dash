import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type MachineConfig, parseConfig, readEnv } from "../src/server/config";
import { LocalSource, type SourceEvent } from "../src/server/sources";

// The alert engine judges Docker by what the machine's source last told it, so
// a Docker that is not answering has to be asked again within seconds, however
// long the sample interval is, or the engine would be judging old news.

/** At a 30 second sample interval the container loop runs once a minute. */
const SLOW = "sample:\n  interval: 30s\nmachines:\n  - id: atlas\n";
/** How often a Docker that is not answering is asked again. */
const RETRY = 5_000;
/** Long enough for a probe on a local socket to be answered and reported. */
const LANDED = 300;

const dir = mkdtempSync(join(tmpdir(), "dotdash-docker-retry-"));
let warnings: string[] = [];
let quiet: ReturnType<typeof spyOn>;
beforeAll(() => {
  quiet = spyOn(console, "warn").mockImplementation((line: unknown) => {
    warnings.push(String(line));
  });
});
afterAll(() => {
  quiet.mockRestore();
  warnings = [];
  rmSync(dir, { recursive: true, force: true });
});

/** One request to the stand-in Docker: the test may answer it later. */
interface Held {
  answer(response: Response): void;
}

/**
 * A stand-in Docker engine on a unix socket, and a source of the machine it runs on.
 * `answer` decides each listing of the containers, by its number from 0; null holds it.
 */
function dockerAt(name: string, answer: (probe: number) => "fail" | "answer" | null) {
  const probes: number[] = [];
  const events: boolean[] = [];
  const held: Held[] = [];
  const started = performance.now();
  const notAnswering = () =>
    Response.json({ message: `${name} is not answering` }, { status: 500 });
  const socket = join(dir, `${name}.sock`);
  const server = Bun.serve({
    unix: socket,
    fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/version") return Response.json({ Version: "27.0.0" });
      if (path !== "/containers/json")
        return Response.json({ message: "no such thing" }, { status: 404 });
      const probe = probes.length;
      probes.push(performance.now() - started);
      const outcome = answer(probe);
      if (outcome === "fail") return notAnswering();
      if (outcome === "answer") return Response.json([]);
      return new Promise<Response>((resolve) => held.push({ answer: resolve }));
    },
  });
  const config = parseConfig(SLOW, "/nonexistent", {});
  const source = new LocalSource(
    config.machines[0] as MachineConfig,
    config,
    readEnv({ DOCKER_HOST: `unix://${socket}` }),
  );
  source.start((event: SourceEvent) => {
    if (event.type === "ctr") events.push(event.docker.available);
  });
  return {
    probes,
    events,
    held,
    source,
    notAnswering,
    /** How often the log said this Docker was unavailable. */
    warned: () => warnings.filter((line) => line.includes(`${name} is not answering`)).length,
    /** Waits until `count` listings were asked for, or `ms` has passed. */
    async probed(count: number, ms: number): Promise<void> {
      for (let waited = 0; probes.length < count && waited < ms; waited += 20) await Bun.sleep(20);
    },
    close() {
      source.stop();
      for (const entry of held) entry.answer(notAnswering());
      server.stop(true);
    },
  };
}

/** The time between one probe and the next, in seconds, to a tenth. */
const gaps = (probes: number[]) =>
  probes.slice(1).map((at, i) => Math.round((at - (probes[i] as number)) / 100) / 10);

test.concurrent("a Docker that is not answering is asked again every 5 seconds, not at the loop's minute", async () => {
  const docker = dockerAt("never", () => "fail");
  try {
    await docker.probed(3, 2 * RETRY + 3000);
    await Bun.sleep(LANDED);
    expect(docker.probes.length).toBe(3);
    for (const gap of gaps(docker.probes)) {
      expect(gap).toBeGreaterThanOrEqual(RETRY / 1000);
      expect(gap).toBeLessThan(RETRY / 1000 + 1);
    }
    expect(docker.events).toEqual([false, false, false]);
    // Said once for the outage, not at every probe.
    expect(docker.warned()).toBe(1);
  } finally {
    docker.close();
  }
}, 20_000);

test.concurrent("once Docker answers again, it is asked only at the loop's interval", async () => {
  const docker = dockerAt("back", (probe) => (probe === 0 ? "fail" : "answer"));
  try {
    await docker.probed(2, RETRY + 3000);
    await Bun.sleep(LANDED);
    expect(docker.events).toEqual([false, true]);
    expect(gaps(docker.probes)[0]).toBeLessThan(RETRY / 1000 + 1);
    // The next run of the loop is a minute after the first probe.
    await Bun.sleep(RETRY + 1000);
    expect(docker.probes.length).toBe(2);
    expect(docker.events).toEqual([false, true]);
  } finally {
    docker.close();
  }
}, 20_000);

test.concurrent("a source stopped while Docker is not answering asks it nothing more", async () => {
  const docker = dockerAt("stopped", () => "fail");
  try {
    await docker.probed(1, 3000);
    await Bun.sleep(LANDED);
    expect(docker.events).toEqual([false]);
    docker.source.stop();
    await Bun.sleep(RETRY + 1000);
    expect(docker.probes.length).toBe(1);
    expect(docker.events).toEqual([false]);
  } finally {
    docker.close();
  }
}, 20_000);

test.concurrent("a source stopped while it asks a Docker that is not answering asks it nothing more", async () => {
  const docker = dockerAt("stopped-asking", (probe) => (probe === 0 ? "fail" : null));
  try {
    // The second probe is held unanswered, and the source stopped while it waits.
    await docker.probed(2, RETRY + 3000);
    expect(docker.probes.length).toBe(2);
    docker.source.stop();
    for (const entry of docker.held.splice(0)) entry.answer(docker.notAnswering());
    await Bun.sleep(RETRY + 1000);
    expect(docker.probes.length).toBe(2);
    // What came of the probe after stop() is not reported.
    expect(docker.events).toEqual([false]);
  } finally {
    docker.close();
  }
}, 20_000);
