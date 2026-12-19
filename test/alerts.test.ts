import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Alerts, isCleanExit, type Notice, type Notifier, Ntfy, span } from "../src/server/alerts";
import { parseConfig } from "../src/server/config";
import { applyCheck, initialService } from "../src/server/services";
import type { ContainerInfo, ServiceState } from "../src/shared/types";

const NTFY = "alerts:\n  ntfy:\n    url: https://ntfy.example\n    topic: dotdash\n";
const MACHINES =
  "machines:\n  - id: atlas\n  - id: nas\n    url: https://nas.example\n  - id: pi\n    url: https://pi.example\n    alerts: false\n";
const UP = { available: true, error: null };

class Inbox implements Notifier {
  notices: Notice[] = [];
  configure() {}
  send(notice: Notice) {
    this.notices.push(notice);
  }
  stop() {}
  outbox() {
    return [];
  }
  restore() {}
  onSettled() {}
  take(): string[] {
    return this.notices.splice(0).map((n) => `${n.kind}: ${n.title}. ${n.message}`);
  }
}

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function setup(yaml = `${NTFY}${MACHINES}`, statePath: string | null = null) {
  const clock = { t: 1_000_000 };
  const inbox = new Inbox();
  const alerts = new Alerts(inbox, statePath, () => clock.t);
  alerts.configure(parseConfig(yaml, "/config", {}));
  const after = (ms: number) => pass(clock, alerts, ms);
  return { alerts, inbox, clock, after };
}

/**
 * Moves the clock on by `ms` the way time passes for a running dot.dash, with a
 * tick at least every 5 seconds. Moving it further with no tick is a suspend.
 */
function pass(clock: { t: number }, alerts: Alerts, ms: number): void {
  let left = ms;
  do {
    const step = Math.min(5_000, left);
    clock.t += step;
    left -= step;
    alerts.tick();
  } while (left > 0);
}

function container(name: string, extra: Partial<ContainerInfo> = {}): ContainerInfo {
  return {
    id: name.padEnd(64, "0"),
    name,
    label: name,
    state: "running",
    health: null,
    exitCode: null,
    oomKilled: false,
    muted: false,
    ...extra,
  } as ContainerInfo;
}

test("isCleanExit lets stops through and catches crashes", () => {
  const exit = (exitCode: number | null, oomKilled = false) => isCleanExit({ exitCode, oomKilled });
  expect([0, 130, 137, 143, null].map((code) => exit(code))).toEqual([
    true,
    true,
    true,
    true,
    true,
  ]);
  expect(exit(1)).toBe(false);
  expect(exit(137, true)).toBe(false);
});

test("span reads the way a person would say it", () => {
  expect(span(400)).toBe("1 second");
  expect(span(45_000)).toBe("45 seconds");
  expect(span(12 * 60_000)).toBe("12 minutes");
  expect(span(185 * 60_000)).toBe("3 hours 5 minutes");
  expect(span(3 * 86_400_000)).toBe("3 days");
});

describe("machines", () => {
  test("one alert after a minute unreachable, one when it is back, none between", () => {
    const { alerts, inbox, after } = setup();
    alerts.machineStatus("nas", false, "Connection refused");
    after(30_000);
    expect(inbox.take()).toEqual([]);
    after(31_000);
    expect(inbox.take()).toEqual([
      "down: nas is unreachable. No answer for over 1 minute: Connection refused",
    ]);
    alerts.machineStatus("nas", false, "Not answering");
    after(600_000);
    expect(inbox.take()).toEqual([]);
    alerts.machineStatus("nas", true, null);
    expect(inbox.take()).toEqual(["up: nas is back. Answering again. Down for 11 minutes."]);
  });

  test("a machine is named as configured, not by its hostname", () => {
    const { alerts, inbox, after } = setup(
      `${NTFY}machines:\n  - id: nas\n    name: Mac NAS\n    url: https://s.example\n`,
    );
    alerts.machineStatus("nas", false, null);
    after(61_000);
    expect(inbox.take()).toEqual(["down: Mac NAS is unreachable. No answer for over 1 minute"]);
  });

  test("a blip shorter than the wait says nothing", () => {
    const { alerts, inbox, after } = setup();
    alerts.machineStatus("nas", false, "Unreachable");
    after(50_000);
    alerts.machineStatus("nas", true, null);
    after(120_000);
    expect(inbox.take()).toEqual([]);
  });

  test("the wait can be changed", () => {
    const { alerts, inbox, after } = setup(`${NTFY}  offlineAfter: 3m\n${MACHINES}`);
    alerts.machineStatus("nas", false, null);
    after(120_000);
    expect(inbox.take()).toEqual([]);
    after(61_000);
    expect(inbox.take()).toEqual(["down: nas is unreachable. No answer for over 3 minutes"]);
  });

  test("a machine with alerts off, and the local machine, never alert", () => {
    const { alerts, inbox, after } = setup();
    alerts.machineStatus("pi", false, "Unreachable");
    alerts.containers("pi", UP, [container("app", { state: "dead" })]);
    alerts.machineStatus("atlas", false, "Unreachable");
    after(3_600_000);
    expect(inbox.take()).toEqual([]);
  });

  test("a machine can be watched for answering only", () => {
    const yaml = `${NTFY}machines:\n  - id: nas\n    alerts: false\n  - id: atlas\n    url: https://atlas.example\n    alerts: { containers: false }\n`;
    const { alerts, inbox, after } = setup(yaml);
    alerts.containers("atlas", { available: false, error: "gone" }, []);
    alerts.containers("atlas", UP, [container("app", { state: "dead" })]);
    alerts.containers("nas", UP, [container("app", { state: "dead" })]);
    after(60_000);
    expect(inbox.take()).toEqual([]);
    alerts.machineStatus("atlas", false, "Unreachable");
    after(61_000);
    expect(inbox.take()).toEqual([
      "down: atlas is unreachable. No answer for over 1 minute: Unreachable",
    ]);
  });

  test("nothing is sent until ntfy is set up", () => {
    const { alerts, inbox, after } = setup(MACHINES);
    alerts.machineStatus("nas", false, null);
    alerts.containers("nas", UP, [container("app", { state: "dead" })]);
    after(3_600_000);
    expect(inbox.take()).toEqual([]);
  });

  test("what was heard before alerts were switched off says nothing once they are back", () => {
    const { alerts, inbox, after } = setup();
    const reload = (yaml: string) => alerts.configure(parseConfig(yaml, "/c", {}));
    alerts.machineStatus("nas", false, "Connection refused");
    after(30_000);
    reload(MACHINES);
    // Back at once, but with alerts off nobody is listening.
    alerts.machineStatus("nas", true, null);
    after(3 * 3_600_000);
    reload(`${NTFY}${MACHINES}`);
    after(5_000);
    expect(inbox.take()).toEqual([]);
    // What is heard from then on counts as usual.
    alerts.machineStatus("nas", false, "Connection refused");
    after(30_000);
    expect(inbox.take()).toEqual([]);
    after(31_000);
    expect(inbox.take()).toEqual([
      "down: nas is unreachable. No answer for over 1 minute: Connection refused",
    ]);
  });

  test("an alert open while alerts were off recovers once they are back and it answers", () => {
    const { alerts, inbox, after } = setup();
    const reload = (yaml: string) => alerts.configure(parseConfig(yaml, "/c", {}));
    alerts.machineStatus("nas", false, "Connection refused");
    after(61_000);
    expect(inbox.take()).toHaveLength(1);
    reload(MACHINES);
    after(3_600_000);
    reload(`${NTFY}${MACHINES}`);
    after(5_000);
    expect(inbox.take()).toEqual([]);
    alerts.machineStatus("nas", true, null);
    expect(inbox.take()).toEqual(["up: nas is back. Answering again. Down for 1 hour 1 minute."]);
  });

  test("an alert open while alerts were off is not sent again when it is still down", () => {
    const { alerts, inbox, after } = setup();
    const reload = (yaml: string) => alerts.configure(parseConfig(yaml, "/c", {}));
    alerts.machineStatus("nas", false, "Connection refused");
    after(61_000);
    expect(inbox.take()).toHaveLength(1);
    reload(MACHINES);
    after(3_600_000);
    reload(`${NTFY}${MACHINES}`);
    alerts.machineStatus("nas", false, "Connection refused");
    after(120_000);
    expect(inbox.take()).toEqual([]);
    alerts.machineStatus("nas", true, null);
    expect(inbox.take()).toEqual(["up: nas is back. Answering again. Down for 1 hour 3 minutes."]);
  });
});

describe("containers", () => {
  test("an error exit, a dead container, an unhealthy one and a crash loop alert at once", () => {
    const { alerts, inbox } = setup();
    // Seen running first: one already stopped when alerts start says nothing.
    alerts.containers(
      "nas",
      UP,
      ["a", "b", "c", "d", "e"].map((name) => container(name)),
    );
    alerts.containers("nas", UP, [
      container("a", { state: "exited", exitCode: 1 }),
      container("b", { state: "dead" }),
      container("c", { health: "unhealthy" }),
      container("d", { state: "restarting" }),
      container("e", { state: "exited", exitCode: 137, oomKilled: true }),
    ]);
    expect(inbox.take()).toEqual([
      "down: a on nas stopped with an error. Exited with code 1",
      "down: b on nas is dead. Docker could not stop or remove it cleanly",
      "down: c on nas is unhealthy. Its health check is failing",
      "down: d on nas keeps restarting. It exits and Docker starts it again",
      "down: e on nas ran out of memory. Killed by the kernel, exit code 137",
    ]);
  });

  test("clean stops, paused and starting containers stay quiet", () => {
    const { alerts, inbox } = setup();
    alerts.containers("nas", UP, [
      container("a", { state: "exited", exitCode: 0 }),
      container("b", { state: "exited", exitCode: 143 }),
      container("c", { state: "exited", exitCode: 137 }),
      container("d", { state: "paused" }),
      container("e", { health: "starting" }),
      container("f", { state: "created" }),
    ]);
    expect(inbox.take()).toEqual([]);
  });

  test("it is back once it has run for half a minute, so a crash loop is one alert", () => {
    const { alerts, inbox, after } = setup();
    const poll = (state: ContainerInfo["state"]) =>
      alerts.containers("nas", UP, [container("app", { state, exitCode: 1 })]);
    poll("restarting");
    for (let i = 0; i < 5; i++) {
      after(10_000);
      poll("running");
      after(10_000);
      poll("restarting");
    }
    expect(inbox.take()).toHaveLength(1);
    after(4_000);
    poll("running");
    after(29_000);
    expect(inbox.take()).toEqual([]);
    after(2_000);
    expect(inbox.take()).toEqual(["up: app on nas is back. Running again. Down for 2 minutes."]);
  });

  test("a container on its way back when alerts were switched off is not reported back", () => {
    const { alerts, inbox, after } = setup();
    const reload = (yaml: string) => alerts.configure(parseConfig(yaml, "/c", {}));
    alerts.containers("nas", UP, [container("app", { state: "dead" })]);
    expect(inbox.take()).toHaveLength(1);
    alerts.containers("nas", UP, [container("app")]);
    after(10_000);
    reload(MACHINES);
    // Dead again, but with alerts off nobody is listening.
    alerts.containers("nas", UP, [container("app", { state: "dead" })]);
    after(3_600_000);
    reload(`${NTFY}${MACHINES}`);
    after(5_000);
    expect(inbox.take()).toEqual([]);
    alerts.containers("nas", UP, [container("app", { state: "dead" })]);
    after(60_000);
    expect(inbox.take()).toEqual([]);
  });

  test("a failed container that is removed is reported gone", () => {
    const { alerts, inbox, after } = setup();
    alerts.containers("nas", UP, [container("app")]);
    alerts.containers("nas", UP, [container("app", { state: "exited", exitCode: 2 })]);
    inbox.take();
    alerts.containers("nas", UP, []);
    after(31_000);
    expect(inbox.take()).toEqual([
      "up: app on nas was removed. It is no longer on the machine. Down for 1 second.",
    ]);
  });

  test("while its machine is unreachable a container is neither down nor back", () => {
    const { alerts, inbox, after } = setup();
    alerts.containers("nas", UP, [container("app")]);
    alerts.containers("nas", UP, [container("app", { state: "exited", exitCode: 2 })]);
    inbox.take();
    alerts.containers("nas", UP, [container("app")]);
    alerts.machineStatus("nas", false, "Unreachable");
    after(45_000);
    expect(inbox.take()).toEqual([]);
  });

  test("muted containers, by label or by the machine's list, never alert", () => {
    const yaml = `${NTFY}machines:\n  - id: nas\n    alerts:\n      mute: ["job-*"]\n`;
    const { alerts, inbox } = setup(yaml);
    alerts.containers("nas", UP, [container("job-nightly"), container("noisy", { muted: true })]);
    alerts.containers("nas", UP, [
      container("job-nightly", { state: "exited", exitCode: 1 }),
      container("noisy", { state: "dead", muted: true }),
    ]);
    expect(inbox.take()).toEqual([]);
  });

  test("muting a container that is down drops its alert without a word", () => {
    const { alerts, inbox } = setup();
    alerts.containers("nas", UP, [container("app", { state: "dead" })]);
    inbox.take();
    alerts.containers("nas", UP, [container("app", { state: "dead", muted: true })]);
    alerts.containers("nas", UP, [container("app", { state: "dead" })]);
    expect(inbox.take()).toEqual([
      "down: app on nas is dead. Docker could not stop or remove it cleanly",
    ]);
  });

  test("Docker not answering for half a minute is one alert, then one when it is back", () => {
    const { alerts, inbox, after } = setup();
    const down = { available: false, error: "Cannot connect to the Docker socket" };
    alerts.containers("nas", UP, [container("app")]);
    alerts.containers("nas", down, []);
    after(15_000);
    alerts.containers("nas", down, []);
    expect(inbox.take()).toEqual([]);
    after(16_000);
    alerts.containers("nas", down, []);
    expect(inbox.take()).toEqual([
      "down: Docker on nas is not answering. Cannot connect to the Docker socket",
    ]);
    after(15_000);
    alerts.containers("nas", UP, [container("app")]);
    expect(inbox.take()).toEqual([
      "up: Docker on nas is back. Answering again. Down for 46 seconds.",
    ]);
  });

  test("a machine without Docker says nothing, however long it lasts", () => {
    const { alerts, inbox, after } = setup();
    const none = { available: false, error: "Cannot connect to the Docker socket" };
    for (const wait of [0, 31_000, 3_600_000, 86_400_000]) {
      after(wait);
      alerts.containers("nas", none, []);
      alerts.containers("atlas", none, []);
      expect(inbox.take()).toEqual([]);
    }
  });

  test("Docker counts as down only once it has answered since the start", () => {
    const { alerts, inbox, after } = setup();
    const down = { available: false, error: "Cannot connect to the Docker socket" };
    alerts.containers("nas", down, []);
    after(300_000);
    alerts.containers("nas", UP, []);
    expect(inbox.take()).toEqual([]);
    after(60_000);
    alerts.containers("nas", down, []);
    after(29_000);
    alerts.containers("nas", down, []);
    expect(inbox.take()).toEqual([]);
    after(2_000);
    alerts.containers("nas", down, []);
    expect(inbox.take()).toEqual([
      "down: Docker on nas is not answering. Cannot connect to the Docker socket",
    ]);
    after(600_000);
    alerts.containers("nas", down, []);
    expect(inbox.take()).toEqual([]);
    alerts.containers("nas", UP, []);
    expect(inbox.take()).toEqual([
      "up: Docker on nas is back. Answering again. Down for 11 minutes.",
    ]);
  });

  test("a Docker alert open before a restart is not sent again, and still recovers", () => {
    const dir = mkdtempSync(join(tmpdir(), "dotdash-alerts-"));
    dirs.push(dir);
    const path = join(dir, "alerts-state.json");
    const down = { available: false, error: "Cannot connect to the Docker socket" };
    const first = setup(undefined, path);
    first.alerts.containers("nas", UP, []);
    first.alerts.containers("nas", down, []);
    first.after(31_000);
    first.alerts.containers("nas", down, []);
    expect(first.inbox.take()).toHaveLength(1);

    // Restarted during the outage: Docker has not answered this process yet.
    const second = setup(undefined, path);
    second.alerts.containers("nas", down, []);
    second.after(600_000);
    second.alerts.containers("nas", down, []);
    expect(second.inbox.take()).toEqual([]);
    second.alerts.containers("nas", UP, []);
    expect(second.inbox.take()).toEqual([
      "up: Docker on nas is back. Answering again. Down for 10 minutes.",
    ]);
    second.alerts.containers("nas", down, []);
    second.after(31_000);
    second.alerts.containers("nas", down, []);
    expect(second.inbox.take()).toHaveLength(1);
  });

  test("while Docker is not answering a container is neither down nor back", () => {
    const { alerts, inbox, after } = setup();
    const down = { available: false, error: "Cannot connect to the Docker socket" };
    alerts.containers("nas", UP, [container("app")]);
    alerts.containers("nas", UP, [container("app", { state: "exited", exitCode: 2 })]);
    inbox.take();
    alerts.containers("nas", UP, [container("app")]);
    alerts.containers("nas", down, []);
    after(20_000);
    alerts.containers("nas", down, []);
    after(25_000);
    alerts.containers("nas", down, []);
    expect(inbox.take()).toEqual([
      "down: Docker on nas is not answering. Cannot connect to the Docker socket",
    ]);
  });
});

describe("Docker not answering is judged by its readings", () => {
  const DOWN = { available: false, error: "Cannot connect to the Docker socket" };
  const DOCKER_DOWN = "down: Docker on nas is not answering. Cannot connect to the Docker socket";

  /**
   * Plays a timeline: Docker on nas answers, then reads `down` at each second in `downAt`
   * and answers again at `upAt`, while the engine ticks every 5 seconds from `tickAt`.
   * The clock only moves forward. Returns every notice, with the second it went out.
   */
  function play(downAt: number[], upAt: number | null, tickAt: number, end: number) {
    const { alerts, inbox, clock } = setup();
    const start = clock.t;
    alerts.containers("nas", UP, []);
    const events: { at: number; run: () => void }[] = [];
    for (const at of downAt) events.push({ at, run: () => alerts.containers("nas", DOWN, []) });
    if (upAt !== null) events.push({ at: upAt, run: () => alerts.containers("nas", UP, []) });
    for (let at = tickAt; at <= end; at += 5) events.push({ at, run: () => alerts.tick() });
    // A reading and a tick at the same moment: the reading first.
    events.sort((a, b) => a.at - b.at);
    const sent: string[] = [];
    for (const event of events) {
      clock.t = start + event.at * 1000;
      event.run();
      for (const notice of inbox.take()) sent.push(`${event.at}s ${notice}`);
    }
    return sent;
  }

  test("ticks alone never send it, however long after the last reading", () => {
    const { alerts, inbox, after } = setup();
    alerts.containers("nas", UP, []);
    alerts.containers("nas", DOWN, []);
    after(35_000);
    expect(inbox.take()).toEqual([]);
    alerts.containers("nas", DOWN, []);
    expect(inbox.take()).toEqual([DOCKER_DOWN]);
    after(60_000);
    alerts.containers("nas", DOWN, []);
    expect(inbox.take()).toEqual([]);
  });

  test("not answering at 0 and 16 seconds and answering at 32 is no alert, at any tick timing", () => {
    // The timeline of issue #39, with the engine's ticks at every half second of the 5.
    for (let tickAt = 0; tickAt < 5; tickAt += 0.5) {
      expect(play([0, 16], 32, tickAt, 60)).toEqual([]);
    }
  });

  test("read every 5 seconds, it goes out with the reading at 30 seconds, and once", () => {
    const readings = Array.from({ length: 121 }, (_, i) => i * 5);
    for (let tickAt = 0; tickAt < 5; tickAt += 0.5) {
      expect(play(readings, 605, tickAt, 610)).toEqual([
        `30s ${DOCKER_DOWN}`,
        "605s up: Docker on nas is back. Answering again. Down for 10 minutes.",
      ]);
    }
  });

  test("a remote machine's status replayed every 2 seconds for 20 is no alert", () => {
    // The hub hands on the agent's last known status at every poll of the remote machine.
    const replayed = Array.from({ length: 11 }, (_, i) => i * 2);
    for (let tickAt = 0; tickAt < 5; tickAt += 0.5) {
      expect(play(replayed, 22, tickAt, 60)).toEqual([]);
    }
  });
});

describe("a container already stopped when alerts start", () => {
  const ERROR = { state: "exited", exitCode: 1 } as const;
  const DOWN = { available: false, error: "Cannot connect to the Docker socket" };

  test("one stopped with an error, or for memory, stays quiet while it stays stopped", () => {
    const { alerts, inbox, after } = setup();
    const crashed = container("crashed", ERROR);
    const oom = container("oom", { state: "exited", exitCode: 137, oomKilled: true });
    alerts.containers("nas", UP, [crashed, oom]);
    expect(inbox.take()).toEqual([]);
    for (let i = 0; i < 6; i++) {
      after(600_000);
      alerts.containers("nas", UP, [crashed, oom]);
    }
    // Docker going away and coming back does not make it news either.
    alerts.containers("nas", DOWN, []);
    after(10_000);
    alerts.containers("nas", UP, [crashed, oom]);
    after(60_000);
    expect(inbox.take()).toEqual([]);
  });

  test("once seen in another state it alerts as any other when it fails again", () => {
    const { alerts, inbox, after } = setup();
    alerts.containers("nas", UP, [container("app", ERROR), container("job", ERROR)]);
    after(60_000);
    alerts.containers("nas", UP, [container("app"), container("job", { state: "restarting" })]);
    expect(inbox.take()).toEqual([
      "down: job on nas keeps restarting. It exits and Docker starts it again",
    ]);
    after(60_000);
    // Running is not "back": nothing was said about it going down.
    expect(inbox.take()).toEqual([]);
    alerts.containers("nas", UP, [container("app", ERROR), container("job", ERROR)]);
    expect(inbox.take()).toEqual(["down: app on nas stopped with an error. Exited with code 1"]);
  });

  test("the same goes when alerts are first switched on after the start", () => {
    const { alerts, inbox, after } = setup(MACHINES);
    const reload = (yaml: string) => alerts.configure(parseConfig(yaml, "/c", {}));
    alerts.containers("nas", UP, [container("app")]);
    after(60_000);
    reload(`${NTFY}${MACHINES}`);
    alerts.containers("nas", UP, [container("app", ERROR)]);
    after(60_000);
    alerts.containers("nas", UP, [container("app", ERROR)]);
    expect(inbox.take()).toEqual([]);
    alerts.containers("nas", UP, [container("app")]);
    alerts.containers("nas", UP, [container("app", ERROR)]);
    expect(inbox.take()).toEqual(["down: app on nas stopped with an error. Exited with code 1"]);
  });

  test("dead, restarting and unhealthy ones alert at once: they are still going on", () => {
    const { alerts, inbox } = setup();
    alerts.containers("nas", UP, [
      container("b", { state: "dead" }),
      container("c", { health: "unhealthy" }),
      container("d", { state: "restarting" }),
    ]);
    expect(inbox.take()).toEqual([
      "down: b on nas is dead. Docker could not stop or remove it cleanly",
      "down: c on nas is unhealthy. Its health check is failing",
      "down: d on nas keeps restarting. It exits and Docker starts it again",
    ]);
  });

  test("one that first shows up in a later listing already stopped with an error alerts", () => {
    const { alerts, inbox, after } = setup();
    alerts.containers("nas", UP, [
      container("web"),
      container("backup", { state: "exited", exitCode: 0 }),
    ]);
    after(30_000);
    alerts.containers("nas", UP, [
      container("web"),
      container("backup", ERROR),
      container("job", { state: "exited", exitCode: 2 }),
    ]);
    expect(inbox.take()).toEqual([
      "down: backup on nas stopped with an error. Exited with code 1",
      "down: job on nas stopped with an error. Exited with code 2",
    ]);
  });

  test("one that was quiet and is removed is new when one of its name fails later", () => {
    const { alerts, inbox, after } = setup();
    alerts.containers("nas", UP, [container("job", ERROR)]);
    alerts.containers("nas", UP, []);
    after(60_000);
    expect(inbox.take()).toEqual([]);
    alerts.containers("nas", UP, [container("job", ERROR)]);
    expect(inbox.take()).toEqual(["down: job on nas stopped with an error. Exited with code 1"]);
  });

  test("an alert open before a restart is not sent again and still recovers; others stay quiet", () => {
    const dir = mkdtempSync(join(tmpdir(), "dotdash-alerts-"));
    dirs.push(dir);
    const path = join(dir, "alerts-state.json");
    const first = setup(undefined, path);
    first.alerts.containers("nas", UP, [container("app")]);
    first.alerts.containers("nas", UP, [container("app", ERROR)]);
    expect(first.inbox.take()).toEqual([
      "down: app on nas stopped with an error. Exited with code 1",
    ]);

    // Restarted: "old" stopped while dot.dash was not running, and nothing was open for it.
    const second = setup(undefined, path);
    const listing = [container("app", ERROR), container("old", ERROR)];
    second.alerts.containers("nas", UP, listing);
    second.after(600_000);
    second.alerts.containers("nas", UP, listing);
    expect(second.inbox.take()).toEqual([]);
    second.alerts.containers("nas", UP, [container("app"), container("old", ERROR)]);
    second.after(31_000);
    expect(second.inbox.take()).toEqual([
      "up: app on nas is back. Running again. Down for 10 minutes.",
    ]);
    expect(Object.keys(JSON.parse(readFileSync(path, "utf8")).open)).toEqual([]);
  });

  test("Docker answering again within one run is not a start", () => {
    const { alerts, inbox, after } = setup();
    alerts.containers("nas", UP, [container("app")]);
    alerts.containers("nas", DOWN, []);
    after(20_000);
    alerts.containers("nas", UP, [container("app", ERROR)]);
    expect(inbox.take()).toEqual(["down: app on nas stopped with an error. Exited with code 1"]);
  });

  test("alerts switched off and on again within one run is not a start", () => {
    const { alerts, inbox, after } = setup();
    const reload = (yaml: string) => alerts.configure(parseConfig(yaml, "/c", {}));
    alerts.containers("nas", UP, [container("app")]);
    reload(MACHINES);
    after(60_000);
    reload(`${NTFY}${MACHINES}`);
    alerts.containers("nas", UP, [container("app", ERROR)]);
    expect(inbox.take()).toEqual(["down: app on nas stopped with an error. Exited with code 1"]);
  });

  test("a muted one never alerts, wherever it was first seen", () => {
    const yaml = `${NTFY}machines:\n  - id: nas\n    alerts:\n      mute: ["job-*"]\n`;
    const { alerts, inbox, after } = setup(yaml);
    alerts.containers("nas", UP, [container("job-a", ERROR), container("noisy", { muted: true })]);
    after(30_000);
    alerts.containers("nas", UP, [container("job-a"), container("noisy", { muted: true })]);
    alerts.containers("nas", UP, [
      container("job-a", ERROR),
      container("job-b", ERROR),
      container("noisy", { ...ERROR, muted: true }),
    ]);
    after(60_000);
    expect(inbox.take()).toEqual([]);
  });
});

describe("a container no longer failing but not running either", () => {
  test("an unhealthy one that is paused was paused, not back", () => {
    const { alerts, inbox, after } = setup();
    alerts.containers("nas", UP, [container("app", { health: "unhealthy" })]);
    expect(inbox.take()).toEqual(["down: app on nas is unhealthy. Its health check is failing"]);
    after(10_000);
    alerts.containers("nas", UP, [container("app", { state: "paused" })]);
    after(29_000);
    expect(inbox.take()).toEqual([]);
    after(2_000);
    expect(inbox.take()).toEqual([
      "up: app on nas was paused. Paused, not running. Down for 10 seconds.",
    ]);
  });

  test("a failed one that is created again, or being removed, says so", () => {
    const { alerts, inbox, after } = setup();
    alerts.containers("nas", UP, [
      container("app", { state: "dead" }),
      container("old", { state: "restarting" }),
    ]);
    expect(inbox.take()).toHaveLength(2);
    after(20_000);
    alerts.containers("nas", UP, [
      container("app", { state: "created" }),
      container("old", { state: "removing" }),
    ]);
    after(31_000);
    expect(inbox.take()).toEqual([
      "up: app on nas was recreated. Created, not started yet. Down for 20 seconds.",
      "up: old on nas is being removed. Docker is removing it. Down for 20 seconds.",
    ]);
  });

  test("one that was never failing says nothing when it is paused", () => {
    const { alerts, inbox, after } = setup();
    alerts.containers("nas", UP, [container("app")]);
    after(10_000);
    alerts.containers("nas", UP, [container("app", { state: "paused" })]);
    after(3_600_000);
    alerts.containers("nas", UP, [container("app", { state: "paused" })]);
    expect(inbox.take()).toEqual([]);
  });
});

describe("services", () => {
  const base = initialService(
    parseConfig(`services:\n  - name: Router\n    url: https://router.example\n`, "/c", {})
      .services[0] as never,
  );
  const check = (state: ServiceState, ok: boolean, t: number) =>
    applyCheck(state, { ok, ms: ok ? 12 : null, message: ok ? null : "Timed out" }, t);
  const yaml = `${NTFY}services:\n  - name: Router\n    url: https://router.example\n`;

  test("two failed checks in a row are one alert, the next success one recovery", () => {
    const { alerts, inbox, clock } = setup(yaml);
    let state = check(base, true, 0);
    alerts.service(state);
    state = check(state, false, 30_000);
    alerts.service(state);
    expect(inbox.take()).toEqual([]);
    clock.t += 30_000;
    state = check(state, false, 60_000);
    alerts.service(state);
    clock.t += 30_000;
    state = check(state, false, 90_000);
    alerts.service(state);
    expect(inbox.take()).toEqual(["down: Router is down. Failed 2 checks in a row: Timed out"]);
    clock.t += 60_000;
    alerts.service(check(state, true, 150_000));
    expect(inbox.take()).toEqual([
      "up: Router is back up. Answering again in 12 ms. Down for 2 minutes.",
    ]);
  });

  test("a service still down after a restart is not reported back on its first miss", () => {
    const { alerts, inbox } = setup(yaml);
    alerts.service(check(check(base, false, 0), false, 1));
    expect(inbox.take()).toHaveLength(1);
    const restarted = check(base, false, 2);
    alerts.service(restarted);
    alerts.service(check(restarted, false, 3));
    expect(inbox.take()).toEqual([]);
  });

  test("a service can be left out", () => {
    const { alerts, inbox } = setup(`${yaml}    alerts: false\n`);
    alerts.service(check(check(base, false, 0), false, 1));
    expect(inbox.take()).toEqual([]);
  });
});

describe("open alerts", () => {
  test("survive a restart, so nothing is sent twice, and still recover", () => {
    const dir = mkdtempSync(join(tmpdir(), "dotdash-alerts-"));
    dirs.push(dir);
    const path = join(dir, "alerts-state.json");
    const first = setup(undefined, path);
    first.alerts.containers("nas", UP, [container("app", { state: "dead" })]);
    expect(first.inbox.take()).toHaveLength(1);

    const second = setup(undefined, path);
    second.alerts.containers("nas", UP, [container("app", { state: "dead" })]);
    expect(second.inbox.take()).toEqual([]);
    second.alerts.containers("nas", UP, [container("app")]);
    second.after(31_000);
    expect(second.inbox.take()).toEqual([
      "up: app on nas is back. Running again. Down for 1 second.",
    ]);
  });

  test("are let go quietly when their machine's alerts are turned off", () => {
    const { alerts, inbox, after } = setup();
    alerts.machineStatus("nas", false, null);
    after(61_000);
    inbox.take();
    alerts.configure(
      parseConfig(
        `${NTFY}machines:\n  - id: nas\n    url: https://s.example\n    alerts: false\n`,
        "/c",
        {},
      ),
    );
    alerts.machineStatus("nas", true, null);
    after(1_000);
    expect(inbox.take()).toEqual([]);
  });
});

describe("after a suspend, or the clock set forward", () => {
  const HOUR = 3_600_000;
  const DOWN = { available: false, error: "Cannot connect to the Docker socket" };
  const NAS_DOWN = "down: nas is unreachable. No answer for over 1 minute: Connection refused";

  test("a machine unreachable for less than the wait is not reported for the gap", () => {
    const { alerts, inbox, clock, after } = setup();
    alerts.machineStatus("nas", false, "Connection refused");
    after(20_000);
    clock.t += 3 * HOUR;
    alerts.tick();
    expect(inbox.take()).toEqual([]);
    // Still unreachable once awake: the wait counts from what is heard now.
    alerts.machineStatus("nas", false, "Connection refused");
    after(55_000);
    expect(inbox.take()).toEqual([]);
    after(5_000);
    expect(inbox.take()).toEqual([NAS_DOWN]);
    alerts.machineStatus("nas", false, "Connection refused");
    after(600_000);
    expect(inbox.take()).toEqual([]);
  });

  test("nor when it is heard still unreachable before the first tick", () => {
    const { alerts, inbox, clock, after } = setup();
    alerts.machineStatus("nas", false, "Connection refused");
    after(20_000);
    clock.t += 3 * HOUR;
    alerts.machineStatus("nas", false, "Connection refused");
    expect(inbox.take()).toEqual([]);
    after(55_000);
    expect(inbox.take()).toEqual([]);
    after(5_000);
    expect(inbox.take()).toEqual([NAS_DOWN]);
    after(600_000);
    expect(inbox.take()).toEqual([]);
  });

  test("Docker not answering for less than the wait is not reported on wake", () => {
    const { alerts, inbox, clock, after } = setup();
    alerts.containers("nas", UP, []);
    alerts.containers("nas", DOWN, []);
    after(20_000);
    clock.t += 3 * HOUR;
    alerts.tick();
    expect(inbox.take()).toEqual([]);
    alerts.containers("nas", UP, []);
    expect(inbox.take()).toEqual([]);
  });

  test("a container is back only once it has run for the whole wait after the gap", () => {
    const { alerts, inbox, clock, after } = setup();
    alerts.containers("nas", UP, [container("app", { state: "dead" })]);
    expect(inbox.take()).toHaveLength(1);
    alerts.containers("nas", UP, [container("app")]);
    after(10_000);
    clock.t += 3 * HOUR;
    alerts.tick();
    expect(inbox.take()).toEqual([]);
    alerts.containers("nas", UP, [container("app")]);
    after(25_000);
    alerts.containers("nas", UP, [container("app")]);
    expect(inbox.take()).toEqual([]);
    after(5_000);
    expect(inbox.take()).toEqual(["up: app on nas is back. Running again. Down for 3 hours."]);
  });

  test("an alert open before the gap recovers once when its machine answers", () => {
    const dir = mkdtempSync(join(tmpdir(), "dotdash-alerts-"));
    dirs.push(dir);
    const path = join(dir, "alerts-state.json");
    const { alerts, inbox, clock, after } = setup(undefined, path);
    alerts.machineStatus("nas", false, "Connection refused");
    after(61_000);
    expect(inbox.take()).toEqual([NAS_DOWN]);
    clock.t += 3 * HOUR;
    alerts.machineStatus("nas", true, null);
    expect(inbox.take()).toEqual(["up: nas is back. Answering again. Down for 3 hours 1 minute."]);
    after(600_000);
    expect(inbox.take()).toEqual([]);
  });

  test("an alert open before the gap stays open, and is not sent again while it lasts", () => {
    const dir = mkdtempSync(join(tmpdir(), "dotdash-alerts-"));
    dirs.push(dir);
    const path = join(dir, "alerts-state.json");
    const { alerts, inbox, clock, after } = setup(undefined, path);
    alerts.machineStatus("nas", false, "Connection refused");
    after(61_000);
    expect(inbox.take()).toEqual([NAS_DOWN]);
    clock.t += 3 * HOUR;
    alerts.tick();
    expect(Object.keys(JSON.parse(readFileSync(path, "utf8")).open)).toEqual(["machine:nas"]);
    alerts.machineStatus("nas", false, "Connection refused");
    after(120_000);
    expect(inbox.take()).toEqual([]);
    alerts.machineStatus("nas", true, null);
    expect(inbox.take()).toEqual(["up: nas is back. Answering again. Down for 3 hours 3 minutes."]);
  });

  test("with no gap, the same readings send what they always did", () => {
    const { alerts, inbox, clock, after } = setup();
    alerts.machineStatus("nas", false, "Connection refused");
    alerts.containers("atlas", UP, []);
    alerts.containers("atlas", DOWN, []);
    alerts.containers("nas", UP, [container("app", { state: "dead" })]);
    expect(inbox.take()).toEqual([
      "down: app on nas is dead. Docker could not stop or remove it cleanly",
    ]);
    alerts.containers("nas", UP, [container("app")]);
    after(25_000);
    expect(inbox.take()).toEqual([]);
    // The reading at 30 seconds comes in before that tick, as a source reports every 5 seconds.
    clock.t += 5_000;
    alerts.containers("atlas", DOWN, []);
    alerts.tick();
    expect(inbox.take()).toEqual([
      "down: Docker on atlas is not answering. Cannot connect to the Docker socket",
      "up: app on nas is back. Running again. Down for 1 second.",
    ]);
    after(25_000);
    expect(inbox.take()).toEqual([]);
    after(5_000);
    expect(inbox.take()).toEqual([NAS_DOWN]);
    after(3 * HOUR);
    expect(inbox.take()).toEqual([]);
    alerts.machineStatus("nas", true, null);
    alerts.containers("atlas", UP, []);
    expect(inbox.take()).toEqual([
      "up: nas is back. Answering again. Down for 3 hours 1 minute.",
      "up: Docker on atlas is back. Answering again. Down for 3 hours 1 minute.",
    ]);
  });
});

describe("after the clock is set back", () => {
  const HOUR = 3_600_000;
  const NAS_DOWN = "down: nas is unreachable. No answer for over 1 minute: Connection refused";

  test("a machine still unreachable is reported one wait after the step, not an hour later", () => {
    const { alerts, inbox, clock, after } = setup();
    alerts.machineStatus("nas", false, "Connection refused");
    after(10_000);
    clock.t -= HOUR;
    alerts.machineStatus("nas", false, "Connection refused");
    after(55_000);
    expect(inbox.take()).toEqual([]);
    after(5_000);
    expect(inbox.take()).toEqual([NAS_DOWN]);
  });

  test("a container running again is back one wait after the step, not an hour later", () => {
    const { alerts, inbox, clock, after } = setup();
    alerts.containers("nas", UP, [container("app", { state: "dead" })]);
    expect(inbox.take()).toHaveLength(1);
    alerts.containers("nas", UP, [container("app")]);
    after(10_000);
    clock.t -= HOUR;
    alerts.containers("nas", UP, [container("app")]);
    after(25_000);
    expect(inbox.take()).toEqual([]);
    after(5_000);
    const taken = inbox.take();
    expect(taken).toHaveLength(1);
    expect(taken[0]).toStartWith("up: app on nas is back. Running again.");
  });

  test("a suspend soon after the step is still a gap", () => {
    const { alerts, inbox, clock, after } = setup();
    alerts.machineStatus("nas", false, "Connection refused");
    after(20_000);
    clock.t -= HOUR;
    alerts.machineStatus("nas", false, "Connection refused");
    // Asleep for 20 minutes before the next tick: shorter than the step.
    clock.t += 20 * 60_000;
    alerts.tick();
    expect(inbox.take()).toEqual([]);
    alerts.machineStatus("nas", false, "Connection refused");
    after(55_000);
    expect(inbox.take()).toEqual([]);
    after(5_000);
    expect(inbox.take()).toEqual([NAS_DOWN]);
  });
});

describe("Ntfy", () => {
  const settings = parseConfig(
    `alerts:\n  ntfy:\n    url: https://ntfy.example/\n    topic: dotdash\n    token: tk_secret\n  link: https://atlas.example\n`,
    "/c",
    {},
  ).alerts;

  function server(statuses: number[]) {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetcher = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(null, { status: statuses.shift() ?? 200 });
    }) as unknown as typeof fetch;
    const ntfy = new Ntfy(fetcher);
    ntfy.configure(settings);
    return { ntfy, calls };
  }

  /** The title of every notice the server was sent, in order, retries included. */
  const titles = (calls: { init: RequestInit }[]) =>
    calls.map((call) => JSON.parse(String(call.init.body)).title as string);

  test("publishes JSON with the token, a priority, a tag and the link", async () => {
    const { ntfy, calls } = server([200]);
    ntfy.send({ kind: "down", title: "nas is unreachable", message: "No answer" });
    await ntfy.flush();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://ntfy.example/");
    expect(new Headers(calls[0]?.init.headers).get("authorization")).toBe("Bearer tk_secret");
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({
      topic: "dotdash",
      title: "nas is unreachable",
      message: "No answer",
      priority: 4,
      tags: ["rotating_light"],
      click: "https://atlas.example",
    });
  });

  test("keeps a notice while the server is unavailable, and drops one it refuses", async () => {
    const { ntfy, calls } = server([503, 200, 401]);
    ntfy.send({ kind: "up", title: "a", message: "" });
    await ntfy.flush();
    expect(calls).toHaveLength(1);
    await ntfy.flush();
    expect(calls).toHaveLength(2);
    ntfy.send({ kind: "up", title: "b", message: "" });
    await ntfy.flush();
    await ntfy.flush();
    expect(calls).toHaveLength(3);
    ntfy.stop();
  });

  test("a redirect is not a delivery: the notice waits until the address is right", async () => {
    const seen: string[] = [];
    // Answers the way a web server in front of ntfy does when the address is not quite right.
    const standIn = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname;
        seen.push(`${request.method} ${path}`);
        if (path === "/old/")
          return new Response(null, { status: 301, headers: { location: "/" } });
        return request.method === "POST"
          ? Response.json({ id: "abc", event: "message" })
          : new Response("<html>the ntfy web app</html>");
      },
    });
    const origin = `http://127.0.0.1:${standIn.port}`;
    const at = (url: string) =>
      parseConfig(`alerts:\n  ntfy:\n    url: ${url}\n    topic: dotdash\n`, "/c", {}).alerts;
    const warnings: string[] = [];
    const warn = spyOn(console, "warn").mockImplementation((line) => void warnings.push(line));
    const ntfy = new Ntfy();
    try {
      ntfy.configure(at(`${origin}/old`));
      ntfy.send({ kind: "down", title: "atlas is unreachable", message: "No answer" });
      await ntfy.flush();
      expect(seen).toEqual(["POST /old/"]);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(`ntfy answered 301, a redirect to ${origin}/`);
      expect(warnings[0]).toContain("set alerts.ntfy.url to the final address");

      ntfy.configure(at(origin));
      await ntfy.flush();
      expect(seen).toEqual(["POST /old/", "POST /"]);
    } finally {
      ntfy.stop();
      warn.mockRestore();
      await standIn.stop(true);
    }
  });

  test("retries a 404, a 408 and a 429 like a server error", async () => {
    const { ntfy, calls } = server([404, 408, 429, 500, 200]);
    ntfy.send({ kind: "down", title: "a", message: "" });
    for (let attempt = 1; attempt <= 5; attempt++) {
      await ntfy.flush();
      expect(calls).toHaveLength(attempt);
    }
    // Delivered on the fifth try, so there is nothing left to send.
    await ntfy.flush();
    expect(titles(calls)).toEqual(["a", "a", "a", "a", "a"]);
    ntfy.stop();
  });

  test("a request left unanswered is given up after the timeout, and the notice is kept", async () => {
    let answering = false;
    const calls: { init: RequestInit }[] = [];
    const fetcher = ((_url: string, init: RequestInit) => {
      calls.push({ init });
      if (answering) return Promise.resolve(new Response(null, { status: 200 }));
      // A server that took the connection and never answers: only the sender's own timeout ends it.
      return new Promise<Response>((_, reject) => {
        init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    }) as unknown as typeof fetch;
    const warnings: string[] = [];
    const warn = spyOn(console, "warn").mockImplementation((line) => void warnings.push(line));
    const ntfy = new Ntfy(fetcher, Date.now, 20);
    const notice: Notice = { kind: "down", title: "nas is unreachable", message: "No answer" };
    try {
      ntfy.configure(settings);
      ntfy.send(notice);
      await ntfy.flush();
      expect(titles(calls)).toEqual(["nas is unreachable"]);
      expect(ntfy.outbox().map((queued) => queued.notice)).toEqual([notice]);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("Could not deliver to ntfy, will keep trying:");
      expect(warnings[0]).toContain("timed out");

      answering = true;
      await ntfy.flush();
      expect(titles(calls)).toEqual(["nas is unreachable", "nas is unreachable"]);
      expect(ntfy.outbox()).toEqual([]);
      expect(warnings).toHaveLength(1);
    } finally {
      ntfy.stop();
      warn.mockRestore();
    }
  });

  test("a server that cannot be reached is tried again, and the log says so once each way", async () => {
    // What fetch does when nothing answers at the address, twice, and then the server is back.
    const answers: (number | "unreachable")[] = ["unreachable", "unreachable", 200];
    const calls: { init: RequestInit }[] = [];
    const fetcher = (async (_url: string, init: RequestInit) => {
      calls.push({ init });
      const answer = answers.shift() ?? 200;
      if (answer === "unreachable")
        throw new TypeError("Unable to connect. Is the computer able to access the url?");
      return new Response(null, { status: answer });
    }) as unknown as typeof fetch;
    const warnings: string[] = [];
    const infos: string[] = [];
    const warn = spyOn(console, "warn").mockImplementation((line) => void warnings.push(line));
    const info = spyOn(console, "log").mockImplementation((line) => void infos.push(line));
    const ntfy = new Ntfy(fetcher);
    const notice: Notice = { kind: "down", title: "nas is unreachable", message: "No answer" };
    const answeringAgain = () => infos.filter((line) => line.endsWith("ntfy is answering again"));
    try {
      ntfy.configure(settings);
      ntfy.send(notice);
      await ntfy.flush();
      await ntfy.flush();
      expect(calls).toHaveLength(2);
      expect(ntfy.outbox().map((queued) => queued.notice)).toEqual([notice]);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(
        "Could not deliver to ntfy, will keep trying: Unable to connect.",
      );
      expect(answeringAgain()).toEqual([]);

      await ntfy.flush();
      expect(ntfy.outbox()).toEqual([]);
      expect(answeringAgain()).toHaveLength(1);
      // Delivered once: there is nothing left to send.
      await ntfy.flush();
      expect(titles(calls)).toEqual([
        "nas is unreachable",
        "nas is unreachable",
        "nas is unreachable",
      ]);
      expect(warnings).toHaveLength(1);
      expect(answeringAgain()).toHaveLength(1);
    } finally {
      ntfy.stop();
      warn.mockRestore();
      info.mockRestore();
    }
  });

  describe("a notice delivered late", () => {
    const MINUTE = 60_000;
    const HOUR = 60 * MINUTE;
    const RAISED = 1_000_000;
    const down: Notice = {
      kind: "down",
      title: "Router is down",
      message: "Failed 2 checks in a row: Timed out",
    };
    const back: Notice = {
      kind: "up",
      title: "Router is back up",
      message: "Answering again in 12 ms. Down for 15 seconds.",
    };

    /** A sender on a clock that moves only when told to; `statuses` are ntfy's answers in turn. */
    function sender(statuses: number[], clock = { t: RAISED }) {
      const bodies: Record<string, unknown>[] = [];
      const fetcher = (async (_url: string, init: RequestInit) => {
        bodies.push(JSON.parse(String(init.body)));
        return new Response(null, { status: statuses.shift() ?? 200 });
      }) as unknown as typeof fetch;
      const ntfy = new Ntfy(fetcher, () => clock.t);
      ntfy.configure(settings);
      return { ntfy, bodies, clock };
    }

    /** The body ntfy accepts for `notice` when it could not be reached until `ms` after it was raised. */
    async function deliveredAfter(ms: number, notice = down) {
      const { ntfy, bodies, clock } = sender([503, 200]);
      ntfy.send(notice);
      await ntfy.flush();
      clock.t += ms;
      await ntfy.flush();
      ntfy.stop();
      expect(bodies).toHaveLength(2);
      expect(ntfy.outbox()).toEqual([]);
      return bodies[1];
    }

    const late = (ago: string, notice = down) =>
      `${notice.message}\nHappened ${ago} before this arrived.`;

    test("one delivered at once says nothing more", async () => {
      const { ntfy, bodies } = sender([200]);
      ntfy.send(down);
      await ntfy.flush();
      expect(bodies).toEqual([
        {
          topic: "dotdash",
          title: "Router is down",
          message: "Failed 2 checks in a row: Timed out",
          priority: 4,
          tags: ["rotating_light"],
          click: "https://atlas.example",
        },
      ]);
    });

    test("59 seconds late it still says nothing more", async () => {
      expect((await deliveredAfter(59_000))?.message).toBe(down.message);
      expect((await deliveredAfter(59_999))?.message).toBe(down.message);
    });

    test("60 seconds late it says 1 minute, and nothing else about it changes", async () => {
      expect(await deliveredAfter(60_000)).toEqual({
        topic: "dotdash",
        title: "Router is down",
        message: "Failed 2 checks in a row: Timed out\nHappened 1 minute before this arrived.",
        priority: 4,
        tags: ["rotating_light"],
        click: "https://atlas.example",
      });
    });

    test("12 minutes late it says 12 minutes", async () => {
      expect((await deliveredAfter(12 * MINUTE))?.message).toBe(late("12 minutes"));
    });

    test("exactly an hour late it says 1 hour, with no minutes", async () => {
      expect((await deliveredAfter(HOUR))?.message).toBe(late("1 hour"));
    });

    test("2 hours 5 minutes late it says both", async () => {
      expect((await deliveredAfter(2 * HOUR + 5 * MINUTE))?.message).toBe(
        late("2 hours 5 minutes"),
      );
    });

    test("minutes are whole and rounded down, and one of anything is singular", async () => {
      const said: Record<string, unknown> = {};
      for (const [name, ms] of [
        ["1 minute 59 seconds", 2 * MINUTE - 1_000],
        ["2 minutes", 2 * MINUTE],
        ["59 minutes 59 seconds", HOUR - 1_000],
        ["1 hour 59 seconds", HOUR + 59_000],
        ["1 hour 1 minute", HOUR + MINUTE],
        ["3 hours 1 minute 30 seconds", 3 * HOUR + 90_000],
        ["5 hours 59 minutes 59 seconds", 6 * HOUR - 1_000],
      ] as const) {
        said[name] = (await deliveredAfter(ms))?.message;
      }
      expect(said).toEqual({
        "1 minute 59 seconds": late("1 minute"),
        "2 minutes": late("2 minutes"),
        "59 minutes 59 seconds": late("59 minutes"),
        "1 hour 59 seconds": late("1 hour"),
        "1 hour 1 minute": late("1 hour 1 minute"),
        "3 hours 1 minute 30 seconds": late("3 hours 1 minute"),
        "5 hours 59 minutes 59 seconds": late("5 hours 59 minutes"),
      });
    });

    test("a recovery says it the same way, and keeps its own priority and tag", async () => {
      expect(await deliveredAfter(12 * MINUTE, back)).toEqual({
        topic: "dotdash",
        title: "Router is back up",
        message:
          "Answering again in 12 ms. Down for 15 seconds.\nHappened 12 minutes before this arrived.",
        priority: 3,
        tags: ["white_check_mark"],
        click: "https://atlas.example",
      });
    });

    test('from 48 hours on it says whole days, as a recovery\'s "Down for" does', async () => {
      expect((await deliveredAfter(48 * HOUR - MINUTE))?.message).toBe(late("47 hours 59 minutes"));
      expect((await deliveredAfter(48 * HOUR))?.message).toBe(late("2 days"));
      expect((await deliveredAfter(83 * HOUR))?.message).toBe(late("3 days"));
      expect((await deliveredAfter(499_319 * HOUR + 59 * MINUTE))?.message).toBe(
        late("20805 days"),
      );
    });

    test("one raised without a message is the line alone, with no empty line before it", async () => {
      const bare: Notice = { kind: "down", title: "Router is down", message: "" };
      expect((await deliveredAfter(12 * MINUTE, bare))?.message).toBe(
        "Happened 12 minutes before this arrived.",
      );
      expect((await deliveredAfter(59_000, bare))?.message).toBe("");
    });

    test("one that fails twice carries one line, with the delay of the try that arrives", async () => {
      const { ntfy, bodies, clock } = sender([503, 503, 200]);
      const waiting = [{ notice: down, at: RAISED }];
      ntfy.send(down);
      await ntfy.flush();
      expect(ntfy.outbox()).toEqual(waiting);
      clock.t += 5 * MINUTE;
      await ntfy.flush();
      // The try that failed said 5 minutes; none of it stayed with the notice.
      expect(ntfy.outbox()).toEqual(waiting);
      clock.t += 7 * MINUTE;
      await ntfy.flush();
      ntfy.stop();
      expect(bodies.map((body) => body.message)).toEqual([
        down.message,
        late("5 minutes"),
        late("12 minutes"),
      ]);
      expect(String(bodies[2]?.message).match(/Happened/g)).toHaveLength(1);
      expect(ntfy.outbox()).toEqual([]);
      // What was handed in is as it was, too.
      expect(down.message).toBe("Failed 2 checks in a row: Timed out");
    });

    /**
     * dot.dash over a state file, as index.ts puts it together, watching whether
     * nas answers. `statuses` are ntfy's answers in turn.
     */
    function watching(path: string, clock: { t: number }, statuses: number[]) {
      const run = sender(statuses, clock);
      const alerts = new Alerts(run.ntfy, path, () => clock.t);
      alerts.configure(parseConfig(`${NTFY}${MACHINES}`, "/config", {}));
      return { ...run, alerts };
    }
    function stateFile(): string {
      const dir = mkdtempSync(join(tmpdir(), "dotdash-alerts-"));
      dirs.push(dir);
      return join(dir, "alerts-state.json");
    }
    const NAS_DOWN = {
      notice: {
        kind: "down",
        title: "nas is unreachable",
        message: "No answer for over 1 minute: Connection refused",
      },
      at: RAISED + MINUTE,
    };
    const NAS_BACK = {
      notice: {
        kind: "up",
        title: "nas is back",
        message: "Answering again. Down for 6 minutes.",
      },
      at: RAISED + 6 * MINUTE,
    };

    /** nas stops answering and comes back while ntfy answers 503; both notices are left waiting. */
    async function outage(path: string, clock: { t: number }) {
      const first = watching(path, clock, [503, 503, 503]);
      first.alerts.machineStatus("nas", false, "Connection refused");
      pass(clock, first.alerts, MINUTE);
      await first.ntfy.flush();
      clock.t += 5 * MINUTE;
      await first.ntfy.flush();
      // Raised after a late try of the one before it, and written to the file with it.
      first.alerts.machineStatus("nas", true, null);
      await first.ntfy.flush();
      first.alerts.stop();
      return first;
    }

    test("the saved outbox holds each notice as it was raised", async () => {
      const path = stateFile();
      const first = await outage(path, { t: RAISED });
      expect(first.bodies).toHaveLength(3);
      expect(first.ntfy.outbox()).toEqual([NAS_DOWN, NAS_BACK] as never);
      expect(JSON.parse(readFileSync(path, "utf8")).outbox).toEqual([NAS_DOWN, NAS_BACK]);
      expect(readFileSync(path, "utf8")).not.toContain("Happened");
    });

    test("one restored from the saved outbox after a restart says how late it is", async () => {
      const path = stateFile();
      const clock = { t: RAISED };
      await outage(path, clock);

      clock.t = RAISED + 13 * MINUTE;
      const second = watching(path, clock, [200, 200]);
      await second.ntfy.flush();
      second.alerts.stop();
      expect(second.bodies.map((body) => [body.title, body.message])).toEqual([
        [
          "nas is unreachable",
          "No answer for over 1 minute: Connection refused\nHappened 12 minutes before this arrived.",
        ],
        [
          "nas is back",
          "Answering again. Down for 6 minutes.\nHappened 7 minutes before this arrived.",
        ],
      ]);
      expect(JSON.parse(readFileSync(path, "utf8")).outbox).toEqual([]);
    });

    /** A down and its back raised 15 seconds apart, delivered together `ms` after the down. */
    async function together(ms: number) {
      const { ntfy, bodies, clock } = sender([503, 503, 200, 200]);
      ntfy.send(down);
      await ntfy.flush();
      clock.t += 15_000;
      ntfy.send(back);
      await ntfy.flush();
      clock.t = RAISED + ms;
      await ntfy.flush();
      ntfy.stop();
      return bodies.slice(2).map((body) => [body.title, body.message]);
    }

    test("a down and its back 15 seconds apart arrive in order, each with its own delay", async () => {
      // 600 and 585 seconds late: whole minutes rounded down tell them apart here.
      expect(await together(10 * MINUTE)).toEqual([
        ["Router is down", late("10 minutes")],
        ["Router is back up", late("9 minutes", back)],
      ]);
    });

    test("15 seconds apart is the same minute count when both are past the same minute", async () => {
      // 615 and 600 seconds late.
      expect(await together(10 * MINUTE + 15_000)).toEqual([
        ["Router is down", late("10 minutes")],
        ["Router is back up", late("10 minutes", back)],
      ]);
    });

    test("only the one a minute old says so when the other is younger", async () => {
      // 70 and 55 seconds late.
      expect(await together(70_000)).toEqual([
        ["Router is down", late("1 minute")],
        ["Router is back up", back.message],
      ]);
    });
  });

  test("drops at once what asking again cannot fix, and sends what waits behind it", async () => {
    const errors: string[] = [];
    const error = spyOn(console, "error").mockImplementation((line) => void errors.push(line));
    try {
      for (const status of [400, 401, 403, 413]) {
        const { ntfy, calls } = server([status, 200]);
        ntfy.send({ kind: "down", title: "refused", message: "" });
        ntfy.send({ kind: "down", title: "next", message: "" });
        await ntfy.flush();
        await ntfy.flush();
        expect(titles(calls)).toEqual(["refused", "next"]);
        ntfy.stop();
      }
    } finally {
      error.mockRestore();
    }
    expect(errors.map((line) => line.slice(line.indexOf("Alert dropped")))).toEqual([
      'Alert dropped, "refused": ntfy answered 400',
      'Alert dropped, "refused": ntfy answered 401; check alerts.ntfy.token',
      'Alert dropped, "refused": ntfy answered 403; check alerts.ntfy.token',
      'Alert dropped, "refused": ntfy answered 413',
    ]);
  });

  describe("with more notices than the queue holds", () => {
    const numbered = (from: number, to: number) =>
      Array.from({ length: to - from + 1 }, (_, i) => String(from + i));

    /** Sends notices 1 to 201 while the first is still on its way, then answers that one. */
    async function overflow(firstAnswer: number) {
      const calls: string[] = [];
      let answer: (response: Response) => void = () => {};
      const fetcher = (async (_url: string, init: RequestInit) => {
        calls.push(JSON.parse(String(init.body)).title);
        if (calls.length > 1) return new Response(null, { status: 200 });
        return new Promise<Response>((resolve) => {
          answer = resolve;
        });
      }) as unknown as typeof fetch;
      const ntfy = new Ntfy(fetcher);
      ntfy.configure(settings);
      const quiet = spyOn(console, "log").mockImplementation(() => {});
      try {
        for (const title of numbered(1, 201)) ntfy.send({ kind: "down", title, message: "" });
        answer(new Response(null, { status: firstAnswer }));
        await ntfy.flush();
        await ntfy.flush();
      } finally {
        quiet.mockRestore();
        ntfy.stop();
      }
      return calls;
    }

    test("the notice being sent stays, and is tried again when it fails", async () => {
      // 2 is the oldest one still waiting, so 2 makes room; 1 is not lost half-sent.
      expect(await overflow(503)).toEqual(["1", "1", ...numbered(3, 201)]);
    });

    test("only the one that made room is lost when the notice being sent arrives", async () => {
      expect(await overflow(200)).toEqual(["1", ...numbered(3, 201)]);
    });

    test("a notice the server refuses takes no other with it", async () => {
      expect(await overflow(401)).toEqual(["1", ...numbered(3, 201)]);
    });
  });
});

describe("undelivered notices", () => {
  const ROUTER = "services:\n  - name: Router\n    url: https://router.example\n";
  const WATCHED = `machines:\n  - id: atlas\n  - id: nas\n    url: https://nas.example\n${ROUTER}`;
  const HOUR = 3_600_000;

  function statePath(): string {
    const dir = mkdtempSync(join(tmpdir(), "dotdash-alerts-"));
    dirs.push(dir);
    return join(dir, "alerts-state.json");
  }
  const saved = (path: string) => JSON.parse(readFileSync(path, "utf8"));
  const waiting = (path: string): string[] =>
    saved(path).outbox.map((queued: { notice: Notice }) => queued.notice.title);

  /**
   * One run of dot.dash over a state file: the alerts and the ntfy sender, as
   * index.ts puts them together. `answer` is the status ntfy gives, 0 for none.
   */
  function run(path: string, clock: { t: number }, answer: () => number, yaml = NTFY + WATCHED) {
    const config = parseConfig(yaml, "/config", {});
    const tried: string[] = [];
    const delivered: string[] = [];
    const fetcher = (async (_url: string, init: RequestInit) => {
      const { title } = JSON.parse(String(init.body));
      const status = answer();
      tried.push(title);
      if (status === 0) throw new Error("Unable to connect");
      if (status === 200) delivered.push(title);
      return new Response(null, { status });
    }) as unknown as typeof fetch;
    const ntfy = new Ntfy(fetcher, () => clock.t);
    const alerts = new Alerts(ntfy, path, () => clock.t);
    alerts.configure(config);
    /** The named service after two failed checks, or after one that passed. */
    const service = (name: string, ok: boolean) => {
      const found = config.services.find((s) => s.name === name);
      let state = initialService(found as never);
      for (const t of ok ? [1] : [1, 2]) {
        state = applyCheck(state, { ok, ms: ok ? 12 : null, message: ok ? null : "Timed out" }, t);
      }
      alerts.service(state);
    };
    return { alerts, ntfy, tried, delivered, service, stop: () => alerts.stop() };
  }
  /** Long enough for a publish that was started to be answered and the file written. */
  const settled = () => new Promise((resolve) => setTimeout(resolve, 5));

  test("one still waiting when dot.dash stops goes out after the restart, once", async () => {
    const path = statePath();
    const clock = { t: 1_000_000 };
    const first = run(path, clock, () => 0);
    first.service("Router", false);
    await first.ntfy.flush();
    expect(first.tried).toEqual(["Router is down"]);
    expect(first.delivered).toEqual([]);
    first.stop();

    clock.t += 60_000;
    const second = run(path, clock, () => 200);
    await settled();
    expect(second.delivered).toEqual(["Router is down"]);
    // Still down and already said: the alert itself is not raised again.
    second.service("Router", false);
    await settled();
    expect(second.delivered).toEqual(["Router is down"]);
    second.stop();

    const third = run(path, clock, () => 200);
    third.service("Router", false);
    await settled();
    expect(third.tried).toEqual([]);
    third.service("Router", true);
    await settled();
    expect(third.delivered).toEqual(["Router is back up"]);
    third.stop();
  });

  test("several go out in the order they were raised, a recovery among them", async () => {
    const path = statePath();
    const clock = { t: 1_000_000 };
    const first = run(path, clock, () => 0);
    first.service("Router", false);
    first.alerts.machineStatus("nas", false, "Connection refused");
    pass(clock, first.alerts, 61_000);
    clock.t += 60_000;
    first.service("Router", true);
    await first.ntfy.flush();
    expect(first.delivered).toEqual([]);
    expect(waiting(path)).toEqual(["Router is down", "nas is unreachable", "Router is back up"]);
    expect(Object.keys(saved(path).open)).toEqual(["machine:nas"]);
    first.stop();

    const second = run(path, clock, () => 200);
    await settled();
    expect(second.delivered).toEqual(["Router is down", "nas is unreachable", "Router is back up"]);
    expect(waiting(path)).toEqual([]);
    // The alert that was open is still known, so its recovery follows.
    second.alerts.machineStatus("nas", true, null);
    await settled();
    expect(second.delivered.slice(3)).toEqual(["nas is back"]);
    second.stop();
  });

  test("the state file holds the open alerts and the notices not delivered yet", async () => {
    const path = statePath();
    const clock = { t: 1_000_000 };
    const { ntfy, service, stop } = run(path, clock, () => 503);
    service("Router", false);
    await ntfy.flush();
    expect(saved(path)).toEqual({
      open: { "service:router": { since: 1_000_000 } },
      outbox: [
        {
          notice: {
            kind: "down",
            title: "Router is down",
            message: "Failed 2 checks in a row: Timed out",
          },
          at: 1_000_000,
        },
      ],
    });
    // Written beside it and renamed over it, with nothing left behind.
    expect(readdirSync(dirname(path))).toEqual(["alerts-state.json"]);
    stop();
  });

  test("the six hours count from when it was raised, not from the restart", async () => {
    const path = statePath();
    const clock = { t: 1_000_000 };
    const first = run(path, clock, () => 0);
    first.service("Router", false);
    await first.ntfy.flush();
    first.stop();

    clock.t += 5 * HOUR;
    const second = run(path, clock, () => 0);
    await settled();
    expect(second.tried).toEqual(["Router is down"]);
    expect(waiting(path)).toEqual(["Router is down"]);
    // An hour and a bit after the restart, but more than six since it happened.
    clock.t += HOUR + 1_000;
    await second.ntfy.flush();
    expect(second.tried).toEqual(["Router is down", "Router is down"]);
    expect(waiting(path)).toEqual([]);
    second.stop();

    const third = run(path, clock, () => 200);
    await settled();
    expect(third.tried).toEqual([]);
    third.stop();
  });

  test("no more are kept than the queue holds", async () => {
    const path = statePath();
    const clock = { t: 1_000_000 };
    const names = Array.from({ length: 205 }, (_, i) => `s${i + 1}`);
    const yaml = `${NTFY}services:\n${names.map((n) => `  - name: ${n}\n    url: https://${n}.example\n`).join("")}`;
    const quiet = spyOn(console, "log").mockImplementation(() => {});
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      const first = run(path, clock, () => 0, yaml);
      for (const name of names) first.service(name, false);
      await first.ntfy.flush();
      // s1 was on its way, so s2 to s6 made room for the last five.
      const kept = [names[0], ...names.slice(6)].map((name) => `${name} is down`);
      expect(kept).toHaveLength(200);
      expect(waiting(path)).toEqual(kept);
      first.stop();

      const second = run(path, clock, () => 200, yaml);
      await settled();
      expect(second.delivered).toEqual(kept);
      expect(waiting(path)).toEqual([]);
      second.stop();
    } finally {
      quiet.mockRestore();
      errors.mockRestore();
    }
  });

  test("a state file from before notices were kept in it still loads", async () => {
    const path = statePath();
    writeFileSync(
      path,
      `${JSON.stringify({ "service:router": { since: 400_000, firedAt: 400_000 } }, null, 2)}\n`,
    );
    const clock = { t: 1_000_000 };
    const { service, tried, delivered, stop } = run(path, clock, () => 200);
    service("Router", false);
    await settled();
    expect(tried).toEqual([]);
    service("Router", true);
    await settled();
    expect(delivered).toEqual(["Router is back up"]);
    expect(saved(path)).toEqual({ open: {}, outbox: [] });
    stop();
  });

  test("entries in the file that are not notices are left out", async () => {
    const path = statePath();
    const clock = { t: 1_000_000 };
    const notice = { kind: "down", title: "Router is down", message: "Timed out" };
    writeFileSync(
      path,
      JSON.stringify({
        open: { "service:router": { since: 900_000, firedAt: 900_000 }, "service:x": null },
        outbox: [null, "notice", { notice }, { at: 1 }, { notice, at: 900_000 }],
      }),
    );
    const { service, delivered, stop } = run(path, clock, () => 200);
    await settled();
    expect(delivered).toEqual(["Router is down"]);
    service("Router", false);
    await settled();
    expect(delivered).toEqual(["Router is down"]);
    stop();
  });

  test("without ntfy set up nothing is sent, and the file is left alone", async () => {
    const path = statePath();
    const clock = { t: 1_000_000 };
    const { alerts, service, tried, stop } = run(path, clock, () => 200, WATCHED);
    service("Router", false);
    alerts.machineStatus("nas", false, null);
    clock.t += HOUR;
    alerts.tick();
    await settled();
    expect(tried).toEqual([]);
    expect(existsSync(path)).toBe(false);
    stop();
  });

  test("what was waiting when ntfy is taken out of the config is dropped", async () => {
    const path = statePath();
    const clock = { t: 1_000_000 };
    const first = run(path, clock, () => 0);
    first.service("Router", false);
    await first.ntfy.flush();
    first.stop();

    const errors: string[] = [];
    const error = spyOn(console, "error").mockImplementation((line) => void errors.push(line));
    try {
      const second = run(path, clock, () => 200, WATCHED);
      await settled();
      expect(second.tried).toEqual([]);
      expect(waiting(path)).toEqual([]);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain('Alert dropped, "Router is down": Alerts are not set up');
      second.stop();
    } finally {
      error.mockRestore();
    }
  });
});
