import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Alerts, type Notice, type Notifier } from "../src/server/alerts";
import { parseConfig, readEnv } from "../src/server/config";
import { applyCheck, initialService } from "../src/server/services";

/**
 * The alerts state file: where it lives, what happens when it cannot be
 * written or cannot be used, and what is in it.
 */

const YAML =
  "alerts:\n  ntfy:\n    url: https://ntfy.example\n    topic: dotdash\n" +
  "services:\n  - name: App\n    url: https://app.example\n  - name: NAS\n    tcp: nas.example:445\n";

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

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "dotdash-alerts-state-"));
  dirs.push(dir);
  return dir;
}

/** Every warning logged during a test, without its timestamp. */
let warnings: string[] = [];
let warn: ReturnType<typeof spyOn>;
beforeEach(() => {
  warnings = [];
  warn = spyOn(console, "warn").mockImplementation((line: unknown) => {
    warnings.push(String(line).replace(/^\S+ warn\s+/, ""));
  });
});
afterEach(() => {
  warn.mockRestore();
});

/** One run of dot.dash over a state file, with the clock where the test puts it. */
function start(path: string, t = 1_000_000) {
  const config = parseConfig(YAML, "/config", {});
  const clock = { t };
  const inbox = new Inbox();
  const alerts = new Alerts(inbox, path, () => clock.t);
  alerts.configure(config);
  /** The named service after two failed checks, or after one that passed. */
  const service = (name: string, ok: boolean) => {
    const found = config.services.find((s) => s.name === name);
    let state = initialService(found as never);
    for (const at of ok ? [1] : [1, 2]) {
      state = applyCheck(state, { ok, ms: ok ? 12 : null, message: ok ? null : "Timed out" }, at);
    }
    alerts.service(state);
  };
  return { clock, inbox, service };
}

const saved = (path: string) => JSON.parse(readFileSync(path, "utf8"));

describe("DOTDASH_STATE", () => {
  test("unset, the state file is alerts-state.json next to the config file", () => {
    expect(readEnv({}).statePath).toBe(resolve("config/alerts-state.json"));
    expect(readEnv({ DOTDASH_CONFIG: "/srv/dotdash/dotdash.yaml" }).statePath).toBe(
      "/srv/dotdash/alerts-state.json",
    );
  });

  test("empty counts as unset", () => {
    for (const DOTDASH_STATE of ["", "   "]) {
      expect(readEnv({ DOTDASH_CONFIG: "/config/dotdash.yaml", DOTDASH_STATE }).statePath).toBe(
        "/config/alerts-state.json",
      );
    }
  });

  test("set, it is the path of the file, wherever the config file is", () => {
    const env = readEnv({
      DOTDASH_CONFIG: "/config/dotdash.yaml",
      DOTDASH_STATE: "/var/lib/dotdash/alerts-state.json",
    });
    expect(env.statePath).toBe("/var/lib/dotdash/alerts-state.json");
    expect(env.configPath).toBe("/config/dotdash.yaml");
    // Resolved like the config path, so a relative one is relative to where dot.dash runs.
    expect(readEnv({ DOTDASH_STATE: "state/alerts.json" }).statePath).toBe(
      resolve("state/alerts.json"),
    );
  });
});

describe("a state file that cannot be used", () => {
  test("no file yet is not worth a word", () => {
    const path = join(scratch(), "alerts-state.json");
    const { inbox, service } = start(path);
    expect(warnings).toEqual([]);
    service("App", false);
    expect(inbox.take()).toEqual(["down: App is down. Failed 2 checks in a row: Timed out"]);
    expect(Object.keys(saved(path).open)).toEqual(["service:app"]);
    expect(warnings).toEqual([]);
  });

  const unusable: [string, string][] = [
    ["is not JSON", '{"open": {"service:app": {"since": 400000}}, "outbox": ['],
    ["is empty", ""],
    ["holds a JSON array", '[{"since": 400000}]'],
    ["holds JSON null", "null"],
    ["holds a JSON string", '"service:app"'],
  ];
  for (const [what, content] of unusable) {
    test(`one that ${what} gets one warning, an empty start, and is replaced`, () => {
      const path = join(scratch(), "alerts-state.json");
      writeFileSync(path, content);
      const { inbox, service } = start(path);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toStartWith(`Ignoring ${path}, which cannot be used: `);
      expect(warnings[0]).toEndWith(
        "Starting with no open alerts; the next save replaces the file",
      );
      // Untouched until there is something to save.
      expect(readFileSync(path, "utf8")).toBe(content);

      // Nothing was open, so what is down is said, and saved over the file.
      service("App", false);
      expect(inbox.take()).toEqual(["down: App is down. Failed 2 checks in a row: Timed out"]);
      expect(saved(path)).toEqual({ open: { "service:app": { since: 1_000_000 } }, outbox: [] });
      service("NAS", false);
      expect(warnings).toHaveLength(1);

      // The file is good again: the next run reads it without a word.
      warnings = [];
      const next = start(path);
      next.service("App", false);
      next.service("NAS", false);
      expect(next.inbox.take()).toEqual([]);
      expect(warnings).toEqual([]);
    });
  }

  test("one that cannot be read gets one warning and an empty start", () => {
    // A directory in its place cannot be read as a file by anyone, root included.
    const path = join(scratch(), "alerts-state.json");
    mkdirSync(path);
    const { inbox, service } = start(path);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toStartWith(`Ignoring ${path}, which cannot be used: `);
    expect(warnings[0]).toContain("EISDIR");
    service("App", false);
    expect(inbox.take()).toHaveLength(1);
  });
});

describe("a state file that cannot be written", () => {
  /** A path under a regular file: nobody can write there, root included. */
  function blocked() {
    const blocker = join(scratch(), "state");
    writeFileSync(blocker, "");
    return { blocker, path: join(blocker, "alerts-state.json") };
  }
  const failures = () => warnings.filter((line) => line.startsWith("Could not save open alerts"));

  test("one warning over several saves, saying what it means and what to do", () => {
    const { path } = blocked();
    const { inbox, service } = start(path);
    // Nothing is there to read, which is not worth a warning of its own.
    expect(warnings).toEqual([]);
    service("App", false);
    service("NAS", false);
    service("App", true);
    expect(inbox.take()).toHaveLength(3);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toStartWith(`Could not save open alerts to ${path}: E`);
    expect(warnings[0]).toEndWith(
      ". They will be sent again after a restart; make the directory writable or set DOTDASH_STATE",
    );
    expect(warnings[0]).not.toContain("\n");
  });

  test("a save that works ends the streak, so the next failure is said again", () => {
    const { blocker, path } = blocked();
    const { service } = start(path);
    service("App", false);
    service("NAS", false);
    expect(failures()).toHaveLength(1);

    rmSync(blocker);
    service("App", true);
    expect(Object.keys(saved(path).open)).toEqual(["service:nas"]);
    expect(failures()).toHaveLength(1);

    rmSync(blocker, { recursive: true });
    writeFileSync(blocker, "");
    service("App", false);
    service("NAS", true);
    expect(failures()).toHaveLength(2);
  });
});

describe("what the state file holds", () => {
  test("an open alert is its key and when it started failing, nothing else", () => {
    const path = join(scratch(), "alerts-state.json");
    const { service } = start(path);
    service("App", false);
    expect(saved(path)).toEqual({ open: { "service:app": { since: 1_000_000 } }, outbox: [] });
  });

  test("a file that still has firedAt loads, and is written back without it", () => {
    const path = join(scratch(), "alerts-state.json");
    writeFileSync(
      path,
      JSON.stringify({
        open: { "service:app": { since: 400_000, firedAt: 400_500 } },
        outbox: [],
      }),
    );
    const { inbox, service, clock } = start(path);
    expect(warnings).toEqual([]);
    // Open from before, so not said again.
    service("App", false);
    expect(inbox.take()).toEqual([]);
    service("NAS", false);
    expect(inbox.take()).toHaveLength(1);
    expect(saved(path)).toEqual({
      open: { "service:app": { since: 400_000 }, "service:nas": { since: 1_000_000 } },
      outbox: [],
    });
    // What it was kept for still works: the recovery says how long it was down.
    clock.t += 60_000;
    service("App", true);
    expect(inbox.take()).toEqual([
      "up: App is back up. Answering again in 12 ms. Down for 11 minutes.",
    ]);
  });

  test("the older format, the open alerts alone, still loads", () => {
    const path = join(scratch(), "alerts-state.json");
    writeFileSync(
      path,
      `${JSON.stringify({ "service:app": { since: 400_000, firedAt: 400_000 } }, null, 2)}\n`,
    );
    const { inbox, service, clock } = start(path);
    expect(warnings).toEqual([]);
    service("App", false);
    expect(inbox.take()).toEqual([]);
    clock.t += 60_000;
    service("App", true);
    expect(inbox.take()).toEqual([
      "up: App is back up. Answering again in 12 ms. Down for 11 minutes.",
    ]);
    expect(saved(path)).toEqual({ open: {}, outbox: [] });
    expect(existsSync(`${path}.tmp`)).toBe(false);
  });
});
