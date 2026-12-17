import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Alerts, isCleanExit, type Notice, type Notifier, Ntfy, span } from "../src/server/alerts";
import { parseConfig } from "../src/server/config";
import { applyCheck, initialService } from "../src/server/services";
import type { ContainerInfo, ServiceState } from "../src/shared/types";

const NTFY = "alerts:\n  ntfy:\n    url: https://ntfy.example\n    topic: dotdash\n";
const MACHINES =
  "machines:\n  - id: trexbox\n  - id: studio\n    url: https://studio.example\n  - id: tnix\n    url: https://tnix.example\n    alerts: false\n";
const UP = { available: true, error: null };

class Inbox implements Notifier {
  notices: Notice[] = [];
  configure() {}
  send(notice: Notice) {
    this.notices.push(notice);
  }
  stop() {}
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
  const after = (ms: number) => {
    clock.t += ms;
    alerts.tick();
  };
  return { alerts, inbox, clock, after };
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
    alerts.machineStatus("studio", false, "Connection refused");
    after(30_000);
    expect(inbox.take()).toEqual([]);
    after(31_000);
    expect(inbox.take()).toEqual([
      "down: studio is unreachable. No answer for over 1 minute: Connection refused",
    ]);
    alerts.machineStatus("studio", false, "Not answering");
    after(600_000);
    expect(inbox.take()).toEqual([]);
    alerts.machineStatus("studio", true, null);
    expect(inbox.take()).toEqual(["up: studio is back. Answering again. Down for 11 minutes."]);
  });

  test("a machine is named as configured, not by its hostname", () => {
    const { alerts, inbox, after } = setup(
      `${NTFY}machines:\n  - id: studio\n    name: Mac Studio\n    url: https://s.example\n`,
    );
    alerts.machineStatus("studio", false, null);
    after(61_000);
    expect(inbox.take()).toEqual(["down: Mac Studio is unreachable. No answer for over 1 minute"]);
  });

  test("a blip shorter than the wait says nothing", () => {
    const { alerts, inbox, after } = setup();
    alerts.machineStatus("studio", false, "Unreachable");
    after(50_000);
    alerts.machineStatus("studio", true, null);
    after(120_000);
    expect(inbox.take()).toEqual([]);
  });

  test("the wait can be changed", () => {
    const { alerts, inbox, after } = setup(`${NTFY}  offlineAfter: 3m\n${MACHINES}`);
    alerts.machineStatus("studio", false, null);
    after(120_000);
    expect(inbox.take()).toEqual([]);
    after(61_000);
    expect(inbox.take()).toEqual(["down: studio is unreachable. No answer for over 3 minutes"]);
  });

  test("a machine with alerts off, and the local machine, never alert", () => {
    const { alerts, inbox, after } = setup();
    alerts.machineStatus("tnix", false, "Unreachable");
    alerts.containers("tnix", UP, [container("app", { state: "dead" })]);
    alerts.machineStatus("trexbox", false, "Unreachable");
    after(3_600_000);
    expect(inbox.take()).toEqual([]);
  });

  test("a machine can be watched for answering only", () => {
    const yaml = `${NTFY}machines:\n  - id: studio\n    alerts: false\n  - id: trexbox\n    url: https://trexbox.example\n    alerts: { containers: false }\n`;
    const { alerts, inbox, after } = setup(yaml);
    alerts.containers("trexbox", { available: false, error: "gone" }, []);
    alerts.containers("trexbox", UP, [container("app", { state: "dead" })]);
    alerts.containers("studio", UP, [container("app", { state: "dead" })]);
    after(60_000);
    expect(inbox.take()).toEqual([]);
    alerts.machineStatus("trexbox", false, "Unreachable");
    after(61_000);
    expect(inbox.take()).toEqual([
      "down: trexbox is unreachable. No answer for over 1 minute: Unreachable",
    ]);
  });

  test("nothing is sent until ntfy is set up", () => {
    const { alerts, inbox, after } = setup(MACHINES);
    alerts.machineStatus("studio", false, null);
    alerts.containers("studio", UP, [container("app", { state: "dead" })]);
    after(3_600_000);
    expect(inbox.take()).toEqual([]);
  });
});

describe("containers", () => {
  test("an error exit, a dead container, an unhealthy one and a crash loop alert at once", () => {
    const { alerts, inbox } = setup();
    alerts.containers("studio", UP, [
      container("a", { state: "exited", exitCode: 1 }),
      container("b", { state: "dead" }),
      container("c", { health: "unhealthy" }),
      container("d", { state: "restarting" }),
      container("e", { state: "exited", exitCode: 137, oomKilled: true }),
    ]);
    expect(inbox.take()).toEqual([
      "down: a on studio stopped with an error. Exited with code 1",
      "down: b on studio is dead. Docker could not stop or remove it cleanly",
      "down: c on studio is unhealthy. Its health check is failing",
      "down: d on studio keeps restarting. It exits and Docker starts it again",
      "down: e on studio ran out of memory. Killed by the kernel, exit code 137",
    ]);
  });

  test("clean stops, paused and starting containers stay quiet", () => {
    const { alerts, inbox } = setup();
    alerts.containers("studio", UP, [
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
      alerts.containers("studio", UP, [container("app", { state, exitCode: 1 })]);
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
    expect(inbox.take()).toEqual(["up: app on studio is back. Running again. Down for 2 minutes."]);
  });

  test("a failed container that is removed is reported gone", () => {
    const { alerts, inbox, after } = setup();
    alerts.containers("studio", UP, [container("app", { state: "exited", exitCode: 2 })]);
    inbox.take();
    alerts.containers("studio", UP, []);
    after(31_000);
    expect(inbox.take()).toEqual([
      "up: app on studio was removed. It is no longer on the machine. Down for 1 second.",
    ]);
  });

  test("while its machine is unreachable a container is neither down nor back", () => {
    const { alerts, inbox, after } = setup();
    alerts.containers("studio", UP, [container("app", { state: "exited", exitCode: 2 })]);
    inbox.take();
    alerts.containers("studio", UP, [container("app")]);
    alerts.machineStatus("studio", false, "Unreachable");
    after(45_000);
    expect(inbox.take()).toEqual([]);
  });

  test("muted containers, by label or by the machine's list, never alert", () => {
    const yaml = `${NTFY}machines:\n  - id: studio\n    alerts:\n      mute: ["job-*"]\n`;
    const { alerts, inbox } = setup(yaml);
    alerts.containers("studio", UP, [
      container("job-nightly", { state: "exited", exitCode: 1 }),
      container("noisy", { state: "dead", muted: true }),
    ]);
    expect(inbox.take()).toEqual([]);
  });

  test("muting a container that is down drops its alert without a word", () => {
    const { alerts, inbox } = setup();
    alerts.containers("studio", UP, [container("app", { state: "dead" })]);
    inbox.take();
    alerts.containers("studio", UP, [container("app", { state: "dead", muted: true })]);
    alerts.containers("studio", UP, [container("app", { state: "dead" })]);
    expect(inbox.take()).toEqual([
      "down: app on studio is dead. Docker could not stop or remove it cleanly",
    ]);
  });

  test("Docker not answering for half a minute is one alert, then one when it is back", () => {
    const { alerts, inbox, after } = setup();
    const down = { available: false, error: "Cannot connect to the Docker socket" };
    alerts.containers("studio", down, []);
    after(15_000);
    alerts.containers("studio", down, []);
    expect(inbox.take()).toEqual([]);
    after(16_000);
    expect(inbox.take()).toEqual([
      "down: Docker on studio is not answering. Cannot connect to the Docker socket",
    ]);
    after(15_000);
    alerts.containers("studio", UP, [container("app")]);
    expect(inbox.take()).toEqual([
      "up: Docker on studio is back. Answering again. Down for 46 seconds.",
    ]);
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
    first.alerts.containers("studio", UP, [container("app", { state: "dead" })]);
    expect(first.inbox.take()).toHaveLength(1);

    const second = setup(undefined, path);
    second.alerts.containers("studio", UP, [container("app", { state: "dead" })]);
    expect(second.inbox.take()).toEqual([]);
    second.alerts.containers("studio", UP, [container("app")]);
    second.after(31_000);
    expect(second.inbox.take()).toEqual([
      "up: app on studio is back. Running again. Down for 1 second.",
    ]);
  });

  test("are let go quietly when their machine's alerts are turned off", () => {
    const { alerts, inbox, after } = setup();
    alerts.machineStatus("studio", false, null);
    after(61_000);
    inbox.take();
    alerts.configure(
      parseConfig(
        `${NTFY}machines:\n  - id: studio\n    url: https://s.example\n    alerts: false\n`,
        "/c",
        {},
      ),
    );
    alerts.machineStatus("studio", true, null);
    after(1_000);
    expect(inbox.take()).toEqual([]);
  });
});

describe("Ntfy", () => {
  const settings = parseConfig(
    `alerts:\n  ntfy:\n    url: https://ntfy.example/\n    topic: dotdash\n    token: tk_secret\n  link: https://trexbox.example\n`,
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
    ntfy.send({ kind: "down", title: "studio is unreachable", message: "No answer" });
    await ntfy.flush();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://ntfy.example/");
    expect(new Headers(calls[0]?.init.headers).get("authorization")).toBe("Bearer tk_secret");
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({
      topic: "dotdash",
      title: "studio is unreachable",
      message: "No answer",
      priority: 4,
      tags: ["rotating_light"],
      click: "https://trexbox.example",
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
