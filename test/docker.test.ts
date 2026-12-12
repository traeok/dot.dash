import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DockerClient,
  DockerError,
  findDockerSocket,
  LogDemuxer,
  parseLogLine,
} from "../src/server/docker";
import type { LogLine } from "../src/shared/types";

/** One frame of Docker's multiplexed log stream. */
function frame(stream: 1 | 2, text: string): Uint8Array<ArrayBuffer> {
  const payload = new TextEncoder().encode(text);
  const out = new Uint8Array(8 + payload.length);
  out[0] = stream;
  new DataView(out.buffer).setUint32(4, payload.length);
  out.set(payload, 8);
  return out;
}

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

describe("parseLogLine", () => {
  test("splits the timestamp from the text", () => {
    const line = parseLogLine("2026-01-02T03:04:05.123456789Z listening on :8080", "stdout");
    expect(line).toEqual({
      t: Date.parse("2026-01-02T03:04:05.123Z"),
      stream: "stdout",
      text: "listening on :8080",
    });
  });

  test("understands offsets and whole seconds", () => {
    expect(parseLogLine("2026-01-02T03:04:05+02:00 hi", "stderr").t).toBe(
      Date.parse("2026-01-02T01:04:05Z"),
    );
  });

  test("keeps lines without a timestamp and strips terminal colours", () => {
    expect(parseLogLine("\x1b[32mok\x1b[0m done\r", "stdout")).toEqual({
      t: null,
      stream: "stdout",
      text: "ok done",
    });
  });
});

describe("LogDemuxer", () => {
  const texts = (lines: LogLine[]) => lines.map((l) => `${l.stream}:${l.text}`);

  test("separates stdout from stderr", () => {
    const demux = new LogDemuxer(false);
    const lines = demux.push(concat(frame(1, "one\ntwo\n"), frame(2, "oops\n")));
    expect(texts(lines)).toEqual(["stdout:one", "stdout:two", "stderr:oops"]);
  });

  test("copes with frames and lines cut anywhere", () => {
    const demux = new LogDemuxer(false);
    const data = concat(frame(1, "hel"), frame(1, "lo\nwor"), frame(1, "ld\n"));
    const lines: LogLine[] = [];
    for (let i = 0; i < data.length; i += 5) lines.push(...demux.push(data.subarray(i, i + 5)));
    expect(texts(lines)).toEqual(["stdout:hello", "stdout:world"]);
  });

  test("does not break a character split across chunks", () => {
    const demux = new LogDemuxer(true);
    const bytes = new TextEncoder().encode("naïve café\n");
    const lines = [...demux.push(bytes.subarray(0, 3)), ...demux.push(bytes.subarray(3))];
    expect(texts(lines)).toEqual(["stdout:naïve café"]);
  });

  test("flush hands over a last line that had no newline", () => {
    const demux = new LogDemuxer(false);
    expect(demux.push(frame(2, "dying words"))).toEqual([]);
    expect(texts(demux.flush())).toEqual(["stderr:dying words"]);
    expect(demux.flush()).toEqual([]);
  });
});

describe("DockerClient against a stand-in Engine API", () => {
  const dir = mkdtempSync(join(tmpdir(), "dotdash-"));
  const socket = join(dir, "docker.sock");
  const seen: string[] = [];

  const engine = Bun.serve({
    unix: socket,
    fetch(request) {
      const url = new URL(request.url);
      seen.push(`${request.method} ${url.pathname}${url.search}`);
      const path = url.pathname;
      if (path === "/version") return Response.json({ Version: "29.1.2" });
      if (path === "/containers/json") {
        return Response.json([{ Id: "abc123", Names: ["/web"], Image: "nginx", State: "running" }]);
      }
      if (path === "/containers/abc123/json") {
        return Response.json({ Id: "abc123", Config: { Tty: false }, RestartCount: 2 });
      }
      if (path === "/containers/abc123/stats") {
        return Response.json({ memory_stats: { usage: 4096 } });
      }
      if (path === "/containers/abc123/logs") {
        return new Response(
          concat(
            frame(1, "2026-01-02T03:04:05.000000000Z started\n"),
            frame(2, "2026-01-02T03:04:06.000000000Z warning: low disk\n"),
          ),
        );
      }
      if (path === "/containers/abc123/restart") return new Response(null, { status: 204 });
      if (path === "/containers/abc123/start") return new Response(null, { status: 304 });
      if (path === "/containers/abc123/pause") {
        return Response.json({ message: "container abc123 is not running" }, { status: 409 });
      }
      return Response.json(
        { message: `No such container: ${path.split("/")[2]}` },
        { status: 404 },
      );
    },
  });

  afterAll(() => {
    engine.stop(true);
    rmSync(dir, { recursive: true, force: true });
  });

  const docker = new DockerClient(`unix://${socket}`);

  test("reads the version, the list, a container and its stats", async () => {
    expect(await docker.version()).toBe("29.1.2");
    expect((await docker.list())[0]?.Names).toEqual(["/web"]);
    expect((await docker.inspect("abc123")).RestartCount).toBe(2);
    expect((await docker.stats("abc123")).memory_stats?.usage).toBe(4096);
    expect(seen).toContain("GET /containers/json?all=true");
    expect(seen).toContain("GET /containers/abc123/stats?stream=false&one-shot=true");
  });

  test("actions are POSTs, with a grace period where one applies", async () => {
    await docker.action("abc123", "restart");
    expect(seen).toContain("POST /containers/abc123/restart?t=10");
  });

  test("already being in the asked-for state counts as done", async () => {
    await docker.action("abc123", "start");
    expect(seen).toContain("POST /containers/abc123/start");
  });

  test("the engine's own words come back on failure", async () => {
    const conflict = await docker.action("abc123", "pause").catch((e) => e);
    expect(conflict).toBeInstanceOf(DockerError);
    expect(conflict).toMatchObject({ status: 409, message: "container abc123 is not running" });

    const missing = await docker.inspect("nope").catch((e) => e);
    expect(missing).toMatchObject({ status: 404, message: "No such container: nope" });
  });

  test("logs arrive as timed lines from both streams", async () => {
    const lines: LogLine[] = [];
    for await (const batch of docker.logs("abc123", { tail: 50, follow: false }))
      lines.push(...batch);
    expect(lines).toEqual([
      { t: Date.parse("2026-01-02T03:04:05Z"), stream: "stdout", text: "started" },
      { t: Date.parse("2026-01-02T03:04:06Z"), stream: "stderr", text: "warning: low disk" },
    ]);
    expect(seen.some((line) => line.includes("/logs?") && line.includes("tail=50"))).toBe(true);
  });

  test("an id that could reach another endpoint never leaves the client", async () => {
    const before = seen.length;
    const error = await docker.inspect("../version").catch((e) => e);
    expect(error).toMatchObject({ status: 400 });
    expect(seen).toHaveLength(before);
  });

  test("a missing socket is explained rather than dumped", async () => {
    const absent = new DockerClient(`unix://${join(dir, "absent.sock")}`);
    const error = await absent.version().catch((e) => e);
    expect(error).toBeInstanceOf(DockerError);
    expect(error.message).toMatch(/No Docker socket|not accepting|Could not reach/);
  });

  test("an address given as a function is looked up again for every request", async () => {
    let path = join(dir, "absent.sock");
    const late = new DockerClient(() => path);
    expect(await late.version().catch((e) => e)).toBeInstanceOf(DockerError);
    path = socket;
    expect(await late.version()).toBe("29.1.2");
  });

  test("an address it cannot use is refused up front", () => {
    expect(() => new DockerClient("ssh://host")).toThrow(DockerError);
    expect(() => new DockerClient("tcp://127.0.0.1:2375")).not.toThrow();
  });
});

describe("findDockerSocket", () => {
  const orbstack = "/Users/me/.orbstack/run/docker.sock";
  const find = (platform: NodeJS.Platform, ...present: string[]) =>
    findDockerSocket(platform, "/Users/me", (path) => present.includes(path));

  test("prefers the usual path wherever it exists", () => {
    expect(find("darwin", "/var/run/docker.sock", orbstack)).toBe("/var/run/docker.sock");
  });

  test("on a Mac, looks in the home folder next", () => {
    expect(find("darwin", orbstack)).toBe(orbstack);
    expect(find("linux", orbstack)).toBe("/var/run/docker.sock");
  });

  test("names the usual path when there is no socket at all", () => {
    expect(find("darwin")).toBe("/var/run/docker.sock");
  });
});
