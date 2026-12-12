import { afterAll, describe, expect, test } from "bun:test";
import { parseConfig, type ServiceConfig } from "../src/server/config";
import {
  applyCheck,
  checkHttp,
  checkTcp,
  initialService,
  statusMatcher,
} from "../src/server/services";

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/teapot") return new Response("no", { status: 418 });
    if (path === "/slow")
      return new Promise((resolve) => setTimeout(() => resolve(new Response("late")), 2000));
    return new Response(request.method === "HEAD" ? null : "ok");
  },
});
afterAll(() => server.stop(true));

const origin = `http://127.0.0.1:${server.port}`;
const service = (yaml: string): ServiceConfig =>
  parseConfig(`services:\n  - name: Test\n${yaml}`, "/config", {}).services[0] as ServiceConfig;

test("statusMatcher understands codes, ranges and lists", () => {
  expect(statusMatcher(undefined)(302)).toBe(true);
  expect(statusMatcher(undefined)(404)).toBe(false);
  expect(statusMatcher(200)(204)).toBe(false);
  expect(statusMatcher("200-299")(204)).toBe(true);
  const listed = statusMatcher("200, 204,301-302");
  expect([200, 204, 301, 302].every(listed)).toBe(true);
  expect(listed(303)).toBe(false);
});

describe("checkHttp", () => {
  test("an answer under 400 is up, with a latency", async () => {
    const result = await checkHttp(service(`    url: ${origin}/\n`));
    expect(result.ok).toBe(true);
    expect(result.ms).toBeGreaterThanOrEqual(0);
  });

  test("an unexpected status is down and says which", async () => {
    expect(await checkHttp(service(`    url: ${origin}/teapot\n`))).toEqual({
      ok: false,
      ms: null,
      message: "HTTP 418",
    });
    expect((await checkHttp(service(`    url: ${origin}/teapot\n    expect: 418\n`))).ok).toBe(
      true,
    );
  });

  test("check is used in place of url, and HEAD works", async () => {
    const result = await checkHttp(
      service(`    url: http://127.0.0.1:9/\n    check: ${origin}/\n    method: HEAD\n`),
    );
    expect(result.ok).toBe(true);
  });

  test("a slow answer times out", async () => {
    const result = await checkHttp(service(`    url: ${origin}/slow\n    timeout: 500ms\n`));
    expect(result).toEqual({ ok: false, ms: null, message: "Timed out" });
  });

  test("a closed port is reported plainly", async () => {
    const result = await checkHttp(service("    url: http://127.0.0.1:9/\n"));
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/refused|connect/i);
  });
});

describe("checkTcp", () => {
  test("an open port is up and a closed one is down", async () => {
    expect((await checkTcp(`127.0.0.1:${server.port}`, 1000)).ok).toBe(true);
    const closed = await checkTcp("127.0.0.1:9", 1000);
    expect(closed.ok).toBe(false);
    expect(closed.message).toBe("Connection refused");
  });
});

describe("applyCheck", () => {
  const start = initialService(service(`    url: ${origin}/path\n    group: Tools\n`));

  test("a new service is pending and shows what is checked", () => {
    expect(start).toMatchObject({ status: "pending", kind: "http", group: "Tools" });
    expect(start.target).toBe(`127.0.0.1:${server.port}/path`);
  });

  test("since only moves when the status flips", () => {
    const up = applyCheck(start, { ok: true, ms: 12, message: null }, 1000);
    const stillUp = applyCheck(up, { ok: true, ms: 15, message: null }, 2000);
    const down = applyCheck(stillUp, { ok: false, ms: null, message: "HTTP 502" }, 3000);
    expect(up).toMatchObject({ status: "up", since: 1000, latency: 12 });
    expect(stillUp).toMatchObject({ status: "up", since: 1000, latency: 15 });
    expect(down).toMatchObject({ status: "down", since: 3000, message: "HTTP 502" });
    expect(down.history.map((p) => p.ok)).toEqual([true, true, false]);
  });

  test("history is capped at sixty checks", () => {
    let state = start;
    for (let i = 0; i < 75; i++) state = applyCheck(state, { ok: true, ms: 1, message: null }, i);
    expect(state.history).toHaveLength(60);
    expect(state.history[0]?.t).toBe(15);
  });
});
